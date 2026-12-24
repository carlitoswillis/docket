// The panel's HTTP server: static page, a small JSON API over the store, and
// server-sent events fed by a watcher on the data folder.
// No writes happen here except through the store, always as actor "me".

import { createServer } from 'node:http';
import { createReadStream, watch } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const ACTOR = 'me';
const MAX_BODY = 8 * 1024;
const DEBOUNCE_MS = 40;

// A fixed list, so no request path ever reaches the file system.
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/panel.css': ['panel.css', 'text/css; charset=utf-8'],
  '/panel.js': ['panel.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon.png': ['icon.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
};

const STATUS = {
  not_found: 404,
  too_long: 422,
  topic_full: 409,
  too_many_topics: 409,
  nothing_to_undo: 409,
  changed_since: 409,
  bad_input: 400,
};

// Loopback, local network and tailnet only.
export function isPrivatePeer(address = '') {
  const a = address.replace(/^::ffff:/, '').toLowerCase();
  if (a === '::1') return true;
  if (a.includes(':')) return /^(f[cd]|fe[89ab])/.test(a);
  const [x, y] = a.split('.').map(Number);
  return x === 127 || x === 10 || (x === 192 && y === 168) || (x === 172 && y >= 16 && y <= 31)
    || (x === 169 && y === 254) || (x === 100 && y >= 64 && y <= 127);
}

// Refuses a public domain pointed at this machine (DNS rebinding).
export function isPrivateHost(header = '') {
  const host = header.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host) return false;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.ts.net')) return true;
  if (/^[\d.]+$/.test(host) || host.includes(':')) return isPrivatePeer(host);
  return !host.includes('.'); // a bare machine name
}

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function badInput(message) {
  return Object.assign(new Error(message), { code: 'bad_input' });
}

// Changes the store makes by itself; they never stand between a tap and its undo.
const UPKEEP = new Set(['adopt', 'archive', 'retire']);

// The store undoes the latest change by anyone. The page's Undo means "the thing
// I just did", so it is refused if a session has written something since.
async function checkStillLatest(store, key) {
  const text = await readFile(store.paths().log, 'utf8').catch(() => '');
  const lines = text.trimEnd().split('\n');
  while (lines.length) {
    let entry;
    try { entry = JSON.parse(lines.pop()); } catch { continue; }
    if (entry.key === key) return;
    if (!UPKEEP.has(entry.action)) break;
  }
  throw Object.assign(new Error('Something else changed after that, so it was not undone.'), { code: 'changed_since' });
}

async function readBody(req) {
  // A JSON content type forces a preflight, so other sites cannot post here.
  if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) throw badInput('Send JSON.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY) throw badInput('That is too much text.');
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    if (body && typeof body === 'object') return body;
  } catch { /* falls through */ }
  throw badInput('Send JSON.');
}

export function createPanel({ store, log = console }) {
  const as = { actor: ACTOR };
  const actions = {
    add: (b) => store.add(b.topic, b.text, { owner: b.owner, ask: Boolean(b.ask), ...as }),
    state: (b) => store.setState(b.id, b.state, as),
    give: (b) => store.give(b.id, b.owner, as),
    edit: (b) => store.edit(b.id, b.text, as),
    drop: (b) => store.drop(b.id, as),
    undo: async (b) => {
      if (b.key) await checkStillLatest(store, b.key);
      return store.undo(as);
    },
  };

  const clients = new Set();
  let last = '';
  let debounce;
  let watcher;
  let rewatch;
  let closed = false;

  async function publish() {
    if (closed) return;
    try {
      const next = JSON.stringify(await store.read());
      if (next === last || closed) return;
      last = next;
      for (const res of clients) res.write(`event: docket\ndata: ${next}\n\n`);
    } catch (err) {
      log.error('docket: could not read the list:', err.message);
    }
  }

  // The store replaces the file by rename, which would orphan a watch on the
  // file itself, so the folder is watched instead.
  async function startWatching() {
    const file = store.paths().docket;
    const dir = dirname(file);
    const again = () => {
      if (closed) return;
      watcher?.close();
      clearTimeout(rewatch);
      rewatch = setTimeout(() => startWatching().then(publish), 1000);
    };
    try {
      await mkdir(dir, { recursive: true });
      if (closed) return;
      watcher = watch(dir, (_event, name) => {
        if (name && name !== basename(file)) return;
        clearTimeout(debounce);
        debounce = setTimeout(publish, DEBOUNCE_MS);
      });
      watcher.on('error', again);
    } catch (err) {
      log.error('docket: could not watch the data folder:', err.message);
      again();
    }
  }

  async function events(req, res) {
    const now = JSON.stringify(await store.read());
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 1000\nevent: docket\ndata: ${now}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
  }

  async function handle(req, res) {
    if (!isPrivatePeer(req.socket.remoteAddress) || !isPrivateHost(req.headers.host)
      || req.headers['tailscale-funnel-request']) {
      return sendJson(res, 403, { code: 'private', message: 'Docket is private to this network.' });
    }
    const { pathname } = new URL(req.url, 'http://docket');

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/api/docket') return sendJson(res, 200, await store.read());
      if (pathname === '/api/events') return events(req, res);
      const file = FILES[pathname];
      if (file) {
        res.writeHead(200, {
          'content-type': file[1],
          'cache-control': 'no-cache',
          'content-security-policy': "default-src 'self'; frame-ancestors 'none'",
          'x-content-type-options': 'nosniff',
        });
        if (req.method === 'HEAD') return res.end();
        return createReadStream(join(PUBLIC, file[0])).on('error', () => res.destroy()).pipe(res);
      }
    } else if (req.method === 'POST') {
      const name = /^\/api\/([a-z]+)$/.exec(pathname)?.[1];
      if (name && Object.hasOwn(actions, name)) {
        const { topic, change } = await actions[name](await readBody(req));
        return sendJson(res, 200, { topic, change, docket: await store.read() });
      }
    }
    sendJson(res, 404, { code: 'not_found', message: 'Nothing here.' });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      const status = STATUS[err.code];
      if (!status) log.error('docket:', err);
      if (res.headersSent) return res.destroy();
      sendJson(res, status || 500, status
        ? { code: err.code, message: err.message }
        : { code: 'failed', message: 'Docket could not do that.' });
    });
  });

  // Reading is also what archives yesterday's done items, so a page left open
  // overnight needs a read now and then even when nobody touches the file.
  const sweep = setInterval(publish, 60_000);
  const heartbeat = setInterval(() => { for (const res of clients) res.write(': \n\n'); }, 25_000);

  return {
    server,
    async listen(port, host) {
      last = JSON.stringify(await store.read());
      await startWatching();
      await publish();
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, resolve);
      });
      return server.address().port;
    },
    async close() {
      closed = true;
      clearInterval(sweep);
      clearInterval(heartbeat);
      clearTimeout(debounce);
      clearTimeout(rewatch);
      watcher?.close();
      for (const res of clients) res.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
