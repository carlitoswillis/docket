import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rename, rm, writeFile, readFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, beforeEach, test } from 'node:test';
import { promisify } from 'node:util';

const dir = await mkdtemp(join(tmpdir(), 'docket-panel-'));
process.env.DOCKET_DIR = dir;
const store = await import('../lib/store.mjs');
const { createPanel, isPrivateHost, isPrivatePeer } = await import('../server/panel.mjs');

const STORE = new URL('../lib/store.mjs', import.meta.url).href;
let panel;
let base;

before(async () => {
  panel = createPanel({ store });
  base = `http://127.0.0.1:${await panel.listen(0, '127.0.0.1')}`;
});
after(async () => {
  await panel.close();
  await rm(dir, { recursive: true, force: true });
});
beforeEach(() => writeFile(join(dir, 'docket.md'), ''));

async function post(action, body, headers = { 'content-type': 'application/json' }) {
  const res = await fetch(`${base}/api/${action}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

// A write from another process, as the CLI would make it.
const elsewhere = (code) => promisify(execFile)(process.execPath,
  ['--input-type=module', '-e', `import * as store from ${JSON.stringify(STORE)}; await store.${code};`],
  { env: { ...process.env, DOCKET_DIR: dir } });

async function listen() {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: stop.signal });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const seen = [];
  const waiting = new Set();
  (async () => {
    let text = '';
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const parts = text.split('\n\n');
      text = parts.pop();
      for (const part of parts) {
        const data = part.split('\n').find((l) => l.startsWith('data: '));
        if (data) seen.push(JSON.parse(data.slice(6)));
      }
      for (const check of waiting) check();
    }
  })().catch(() => {});
  return {
    until: (match, ms = 1000) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => { waiting.delete(check); reject(new Error(`no matching event within ${ms} ms`)); }, ms);
      const check = () => {
        const hit = seen.find(match);
        if (hit) { clearTimeout(timer); waiting.delete(check); resolve(hit); }
      };
      waiting.add(check);
      check();
    }),
    close: () => stop.abort(),
  };
}
const has = (text) => (d) => d.topics.some((t) => t.items.some((i) => i.text === text));

test('every action writes through the store as "me" and is readable at once', async () => {
  const added = await post('add', { topic: 'Garden', text: 'Raised beds?', owner: 'me', ask: true });
  assert.equal(added.status, 200);
  const [item] = (await store.read()).topics[0].items;
  assert.deepEqual([item.text, item.owner, item.ask, item.state], ['Raised beds?', 'me', true, 'open']);
  assert.equal(added.body.change.actor, 'me');

  const { id } = item;
  const now = async () => (await store.read()).topics[0].items.find((i) => i.id === id);
  await post('state', { id, state: 'doing' });
  assert.equal((await now()).state, 'doing');
  await post('give', { id, owner: 'claude' });
  assert.equal((await now()).owner, 'claude');
  await post('edit', { id, text: 'Raised beds' });
  assert.equal((await now()).text, 'Raised beds');
  await post('drop', { id });
  assert.equal(await now(), undefined);
  await post('undo', {});
  assert.equal((await now()).text, 'Raised beds');
});

test("a refusal carries the store's code and message", async () => {
  const long = await post('add', { topic: 'Garden', text: 'x'.repeat(61), owner: 'me' });
  assert.equal(long.status, 422);
  assert.equal(long.body.code, 'too_long');
  assert.match(long.body.message, /60/);
  assert.equal((await post('state', { id: 'z99', state: 'done' })).status, 404);

  for (let i = 0; i < 7; i++) await post('add', { topic: 'Garden', text: `Row ${i}`, owner: 'me' });
  const full = await post('add', { topic: 'Garden', text: 'One more', owner: 'me' });
  assert.deepEqual([full.status, full.body.code], [409, 'topic_full']);
});

test('the undo button refuses when someone else has written since', async () => {
  const mine = await post('add', { topic: 'Garden', text: 'Mine', owner: 'me' });
  await store.add('Garden', 'Theirs', { owner: 'claude', actor: 'claude' });
  const late = await post('undo', { key: mine.body.change.key });
  assert.deepEqual([late.status, late.body.code], [409, 'changed_since']);
  assert.ok(has('Theirs')(await store.read()));

  const latest = await post('add', { topic: 'Garden', text: 'Latest', owner: 'me' });
  assert.equal((await post('undo', { key: latest.body.change.key })).status, 200);
  assert.ok(!has('Latest')(await store.read()));
});

test('a write from another process reaches an open page within a second, repeatedly', async () => {
  const page = await listen();
  try {
    // More than one, because each write replaces the file by rename.
    for (const text of ['First', 'Second', 'Third']) {
      await elsewhere(`add('Garden', '${text}', { owner: 'claude', actor: 'claude' })`);
      await page.until(has(text));
    }
  } finally { page.close(); }
});

test('a hand edit reaches an open page, with its unreadable line', async () => {
  const page = await listen();
  try {
    await writeFile(join(dir, 'edit.tmp'), '# Garden\n- [ ] By hand @me\nnot an item\n');
    await rename(join(dir, 'edit.tmp'), join(dir, 'docket.md'));
    const seen = await page.until(has('By hand'));
    assert.deepEqual(seen.unparsed.map((u) => u.text), ['not an item']);
    assert.match(await readFile(join(dir, 'docket.md'), 'utf8'), /not an item/);
  } finally { page.close(); }
});

test('only JSON posts from a private name are accepted, and only listed files are served', async () => {
  assert.equal((await post('add', { topic: 'A', text: 'b' }, { 'content-type': 'text/plain' })).status, 400);
  const status = (path, headers) => new Promise((resolve, reject) => {
    request(`${base}${path}`, { headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(await status('/', {}), 200);
  assert.equal(await status('/', { host: 'docket.example.com' }), 403);
  assert.equal(await status('/', { 'tailscale-funnel-request': '?1' }), 403);
  assert.equal(await status('/../package.json', {}), 404);
  assert.equal(await status('/data/docket.md', {}), 404);

  for (const a of ['127.0.0.1', '::1', '::ffff:192.168.1.4', '100.100.0.1', 'fd7a:115c::1', '172.20.0.1']) assert.ok(isPrivatePeer(a), a);
  for (const a of ['8.8.8.8', '100.128.0.1', '172.32.0.1', '2606:4700::1', '']) assert.ok(!isPrivatePeer(a), a);
  for (const h of ['localhost:7770', 'mymac', 'mymac.local:7770', 'mymac.example.ts.net', '192.168.1.4:7770', '[::1]:7770']) assert.ok(isPrivateHost(h), h);
  for (const h of ['evil.com', '8.8.8.8', '']) assert.ok(!isPrivateHost(h), h);
});
