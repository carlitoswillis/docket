// The panel's HTTP server: static page, a small JSON API over the store, and
// server-sent events fed by a watcher on the sessions folder.
// No writes happen here except through the store, always as actor "me".
//
//   GET  /api/board?view=all|me|claude&history=12&open=<id>,<id>   what the page shows
//   GET  /api/events                                               "change" when that differs,
//                                                                  "ping" to show it is alive
//   POST /api/{add,state,give,edit,answer,drop,goal,title,undo}           { session, ... }

import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { createReadStream, statSync, watch } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PUBLIC = join(dirname(fileURLToPath(import.meta.url)), '..', 'public');
const ACTOR = 'me';
const MAX_BODY = 8 * 1024;
const DEBOUNCE_MS = 40;
const SWEEP_MS = 5000;
const PING_MS = 10_000;
const PAGE = 12;
const UNDO_KEPT = 50;

// A fixed list, so no request path ever reaches the file system.
const FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/panel.css': ['panel.css', 'text/css; charset=utf-8'],
  '/panel.js': ['panel.js', 'text/javascript; charset=utf-8'],
  '/live.js': ['live.js', 'text/javascript; charset=utf-8'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
  '/icon.png': ['icon.png', 'image/png'],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json'],
};

const STATUS = {
  not_found: 404,
  too_long: 422,
  docket_full: 409,
  nothing_to_undo: 409,
  changed_since: 409,
  bad_input: 400,
  busy: 503,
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

const refusal = (code, message) => Object.assign(new Error(message), { code });
const badInput = (message) => refusal('bad_input', message);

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

const list = (value) => (value || '').split(',').filter(Boolean);

// How many open items a filter would show in a docket.
const matching = (summary, view) =>
  ({ all: summary.open, me: summary.forMe, claude: summary.open - summary.forMe })[view];

// Everything in a docket that the page draws. A heartbeat moves only lastSeenAt.
const visible = ({ session: { lastSeenAt, ...session }, ...docket }) => JSON.stringify([session, docket]);
const contents = ({ session, goal, items }) => JSON.stringify([session.title, goal, items]);

export function createPanel({ store, log = console, sweepMs = SWEEP_MS, pingMs = PING_MS }) {
  const as = { actor: ACTOR };
  const actions = {
    add: (b) => store.add(b.session, b.text, { owner: b.owner, ask: Boolean(b.ask), ...as }),
    state: (b) => store.setState(b.session, b.id, b.state, as),
    give: (b) => store.give(b.session, b.id, b.owner, as),
    edit: (b) => store.edit(b.session, b.id, b.text, as),
    answer: (b) => store.answer(b.session, b.id, b.text, as),
    drop: (b) => store.drop(b.session, b.id, as),
    goal: (b) => store.setGoal(b.session, b.text, as),
    title: (b) => store.setTitle(b.session, b.title, as),
  };

  const clients = new Set();
  const seen = new Map(); // session id -> its files' stamp, what was drawn from it, how often that changed
  const boot = randomUUID(); // a restarted server never repeats a version an old page holds
  let version = '';
  let debounce;
  let watcher;
  let rewatch;
  let closed = false;

  // --- undo ---------------------------------------------------------------------
  // The store undoes the latest change to a docket by anyone. The page's Undo means
  // "the thing I just did", so it is refused if the docket has moved on since.
  const undos = new Map(); // change key -> the docket as that change left it
  async function undo({ session, key }) {
    if (!undos.has(key)) throw refusal('nothing_to_undo', 'That can no longer be undone here.');
    if (contents(await store.read(session)) !== undos.get(key)) {
      throw refusal('changed_since', 'Something else changed after that, so it was not undone.');
    }
    undos.delete(key);
    return store.undo(session, as);
  }

  async function act(name, body) {
    const { session } = body;
    if (typeof session !== 'string' || !(await store.list()).some((s) => s.id === session)) {
      throw refusal('not_found', 'That conversation is not here any more.');
    }
    if (name === 'undo') return { docket: (await undo(body)).docket, undo: null };
    const { docket, change } = await actions[name](body);
    if (change.noop) return { docket, undo: null };
    undos.set(change.key, contents(docket));
    if (undos.size > UNDO_KEPT) undos.delete(undos.keys().next().value);
    return { docket, undo: change.key };
  }

  // --- the board ------------------------------------------------------------------

  async function board(params) {
    const view = ['me', 'claude'].includes(params.get('view')) ? params.get('view') : 'all';
    const limit = Math.max(1, Math.min(Number.parseInt(params.get('history'), 10) || PAGE, 1000));
    const open = new Set(list(params.get('open')));
    const at = version;
    const all = await store.list();
    const live = all.filter((s) => s.live);
    // A conversation that never wrote anything down leaves no history.
    const ended = all.filter((s) => !s.live && (s.open || s.done || open.has(s.id)));
    // A filter is a question about every docket, so its answer is never cut short.
    const past = view === 'all' ? ended.slice(0, limit)
      : ended.filter((s) => matching(s, view) || open.has(s.id));
    const count = (who) => all.reduce((n, s) => n + matching(s, who), 0);
    const full = (s) => store.read(s.id);
    return {
      version: at,
      counts: { all: count('all'), me: count('me'), claude: count('claude') },
      now: await Promise.all(live.map(full)),
      past: await Promise.all(past.map(async (s) => {
        const wanted = view !== 'all' || open.has(s.id);
        const docket = wanted || s.forMe ? await full(s) : null;
        const ask = Boolean(docket?.items.some((i) => i.ask && !i.answer && i.state !== 'done'));
        return { ...s, ask, docket: wanted ? docket : null };
      })),
      total: view === 'all' ? ended.length : past.length,
    };
  }

  // --- live updates ------------------------------------------------------------------

  // Whether a docket's files changed since the last look, watcher or no watcher.
  const stampOf = (id) => ['md', 'json'].map((ext) => {
    try {
      const { ino, size, mtimeMs } = statSync(join(store.paths().sessions, `${id}.${ext}`));
      return `${ino}:${size}:${mtimeMs}`;
    } catch { return ''; }
  }).join();

  async function look() {
    const all = await store.list();
    for (const { id, live } of all) {
      const stamp = stampOf(id); // taken before the read, so nothing slips between
      const was = seen.get(id);
      if (!live && (!was || was.stamp === stamp)) {
        if (!was) seen.set(id, { stamp, rev: 0 });
        continue;
      }
      const now = await store.read(id).then(visible, () => '');
      seen.set(id, { stamp, now, rev: (was?.rev ?? 0) + (was?.now === now ? 0 : 1) });
    }
    const parts = all.map(({ lastSeenAt, ...s }) => [s, seen.get(s.id)?.rev ?? 0]);
    return createHash('sha1').update(JSON.stringify([boot, parts])).digest('hex').slice(0, 12);
  }

  // One look at a time; a touch during a look asks for another.
  let looking = null;
  let again = false;
  function publish() {
    if (closed) return Promise.resolve();
    if (looking) { again = true; return looking; }
    looking = (async () => {
      do {
        again = false;
        try {
          const next = await look();
          if (next === version || closed) continue;
          version = next;
          for (const res of clients) res.write(`event: change\ndata: ${version}\n\n`);
        } catch (err) {
          log.error('docket: could not read the dockets:', err.message);
        }
      } while (again && !closed);
    })().finally(() => { looking = null; });
    return looking;
  }

  // The store replaces files by rename, which would orphan a watch on a file
  // itself, so the folder is watched instead.
  async function startWatching() {
    const dir = store.paths().sessions;
    const retry = () => {
      if (closed) return;
      watcher?.close();
      clearTimeout(rewatch);
      rewatch = setTimeout(() => startWatching().then(publish), 1000);
    };
    try {
      await mkdir(dir, { recursive: true });
      if (closed) return;
      // The watcher makes it quick; the sweep below makes up for anything it misses.
      watcher = watch(dir, { recursive: true }, () => {
        clearTimeout(debounce);
        debounce = setTimeout(publish, DEBOUNCE_MS);
      });
      watcher.on('error', retry);
    } catch (err) {
      log.error('docket: could not watch the data folder:', err.message);
      retry();
    }
  }

  function events(req, res) {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    });
    res.write(`retry: 1000\nevent: change\ndata: ${version}\n\n`);
    clients.add(res);
    req.on('close', () => clients.delete(res));
    publish(); // nothing sweeps while no page is open, so catch up now
  }

  async function handle(req, res) {
    if (!isPrivatePeer(req.socket.remoteAddress) || !isPrivateHost(req.headers.host)
      || req.headers['tailscale-funnel-request']) {
      return sendJson(res, 403, { code: 'private', message: 'Docket is private to this network.' });
    }
    const { pathname, searchParams } = new URL(req.url, 'http://docket');

    if (req.method === 'GET' || req.method === 'HEAD') {
      if (pathname === '/api/board') return sendJson(res, 200, await board(searchParams));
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
      if (name && (name === 'undo' || Object.hasOwn(actions, name))) {
        return sendJson(res, 200, await act(name, await readBody(req)));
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

  // A conversation that dies quietly turns into history by the clock alone, with no
  // file touched, so an open page needs a look now and then.
  const sweep = setInterval(() => { if (clients.size) publish(); }, sweepMs);
  // An event, not a comment: the page must hear it to know the stream still works.
  const ping = setInterval(() => { for (const res of clients) res.write('event: ping\ndata:\n\n'); }, pingMs);

  return {
    server,
    async listen(port, host) {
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
      clearInterval(ping);
      clearTimeout(debounce);
      clearTimeout(rewatch);
      watcher?.close();
      for (const res of clients) res.end();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
