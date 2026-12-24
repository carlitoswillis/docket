import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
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
beforeEach(async () => {
  for (const folder of ['sessions', 'logs']) await rm(join(dir, folder), { recursive: true, force: true });
  await mkdir(store.paths().sessions, { recursive: true });
});

async function post(action, body, headers = { 'content-type': 'application/json' }) {
  const res = await fetch(`${base}/api/${action}`, { method: 'POST', headers, body: JSON.stringify(body) });
  return { status: res.status, body: await res.json() };
}

// A write from another process, as the CLI would make it.
const elsewhere = (code) => promisify(execFile)(process.execPath,
  ['--input-type=module', '-e', `import * as store from ${JSON.stringify(STORE)}; await store.${code};`],
  { env: { ...process.env, DOCKET_DIR: dir } });

async function board(query = '') {
  const res = await fetch(`${base}/api/board?${query}`);
  assert.equal(res.status, 200);
  return res.json();
}

// Follows the event stream; `next(ms)` is the following change, or null if none comes.
async function listen() {
  const stop = new AbortController();
  const res = await fetch(`${base}/api/events`, { signal: stop.signal });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const seen = [];
  let wake = () => {};
  (async () => {
    let text = '';
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      const parts = text.split('\n\n');
      text = parts.pop();
      for (const part of parts) if (/^event: change$/m.test(part)) seen.push(/^data: (.*)$/m.exec(part)[1]);
      wake();
    }
  })().catch(() => {});
  const next = async (ms = 1000) => {
    const end = Date.now() + ms;
    while (!seen.length && Date.now() < end) {
      await new Promise((resolve) => { wake = resolve; setTimeout(resolve, end - Date.now()); });
    }
    return seen.shift() ?? null;
  };
  assert.notEqual(await next(), null, 'an open page is told the current version at once');
  return {
    next,
    // Asks again at each change until the board looks right; fails after a second.
    async until(match, query) {
      const end = Date.now() + 1000;
      while (Date.now() < end) {
        const now = await board(query);
        if (match(now)) return now;
        await next(end - Date.now());
      }
      assert.fail('the board did not get there within a second');
    },
    async quiet() { while (await next(300)); },
    close: () => stop.abort(),
  };
}

const texts = (docket) => docket.items.map((i) => i.text);
async function live(id, title, ...items) {
  await store.heartbeat(id, { cwd: `/home/sam/${id}`, title });
  for (const text of items) await store.add(id, text, { owner: 'me', actor: 'me' });
}
async function past(id, title, ...items) {
  await live(id, title, ...items);
  await store.end(id);
}

test('every action writes to its docket as "me", live or past', async () => {
  await live('garden', 'Garden plan');
  await past('trip', 'Trip to the coast');
  for (const session of ['garden', 'trip']) {
    const added = await post('add', { session, text: 'Which day?', owner: 'me', ask: true });
    assert.equal(added.status, 200);
    const [item] = added.body.docket.items;
    assert.deepEqual([item.text, item.owner, item.ask, item.state], ['Which day?', 'me', true, 'open']);

    const { id } = item;
    const now = async () => (await store.read(session)).items.find((i) => i.id === id);
    await post('state', { session, id, state: 'doing' });
    assert.equal((await now()).state, 'doing');
    await post('give', { session, id, owner: 'claude' });
    assert.equal((await now()).owner, 'claude');
    await post('edit', { session, id, text: 'Tuesday' });
    assert.equal((await now()).text, 'Tuesday');
    await post('goal', { session, text: 'One bag each' });
    assert.equal((await store.read(session)).goal, 'One bag each');
    await post('title', { session, title: 'Renamed' });
    assert.equal((await store.read(session)).session.title, 'Renamed');
    const dropped = await post('drop', { session, id });
    assert.equal(await now(), undefined);
    assert.equal((await post('undo', { session, key: dropped.body.undo })).status, 200);
    assert.equal((await now()).text, 'Tuesday');
  }
  assert.equal((await store.read('trip')).session.live, false, 'editing history does not revive it');
  const log = await readFile(join(dir, 'logs', 'trip.jsonl'), 'utf8');
  assert.ok(log.trim().split('\n').every((line) => JSON.parse(line).actor === 'me'));
});

test("a refusal carries the store's code and message", async () => {
  await live('garden', 'Garden plan', ...Array.from({ length: 7 }, (_, i) => `Row ${i}`));
  const long = await post('edit', { session: 'garden', id: 1, text: 'x'.repeat(61) });
  assert.deepEqual([long.status, long.body.code], [422, 'too_long']);
  assert.match(long.body.message, /60/);
  const full = await post('add', { session: 'garden', text: 'One more', owner: 'me' });
  assert.deepEqual([full.status, full.body.code], [409, 'docket_full']);
  assert.equal((await post('state', { session: 'garden', id: 99, state: 'done' })).status, 404);
});

test('a write never creates a docket, nor reaches outside the folder', async () => {
  for (const session of ['nobody', '../logs/garden', '', null, undefined, 7]) {
    assert.equal((await post('add', { session, text: 'Hello', owner: 'me' })).status, 404, String(session));
  }
  assert.deepEqual(await store.list(), []);
});

test('undo is for the change just made, and refuses once the docket has moved on', async () => {
  await live('garden', 'Garden plan');
  await live('kitchen', 'Kitchen refit');
  const mine = await post('add', { session: 'garden', text: 'Mine', owner: 'me' });
  await store.add('garden', 'Theirs', { actor: 'claude' });
  const late = await post('undo', { session: 'garden', key: mine.body.undo });
  assert.deepEqual([late.status, late.body.code], [409, 'changed_since']);
  assert.deepEqual(texts(await store.read('garden')).sort(), ['Mine', 'Theirs']);

  // Two changes made together come back in reverse; other dockets do not matter.
  const title = await post('title', { session: 'garden', title: 'Beds' });
  const goal = await post('goal', { session: 'garden', text: 'By spring' });
  await store.add('kitchen', 'Elsewhere', { actor: 'claude' });
  await post('undo', { session: 'garden', key: goal.body.undo });
  await post('undo', { session: 'garden', key: title.body.undo });
  const now = await store.read('garden');
  assert.deepEqual([now.session.title, now.goal], ['Garden plan', null]);

  const twice = await post('undo', { session: 'garden', key: title.body.undo });
  assert.deepEqual([twice.status, twice.body.code], [409, 'nothing_to_undo']);
  const same = await post('title', { session: 'garden', title: 'Garden plan' });
  assert.equal(same.body.undo, null, 'no change, nothing to undo');
});

test('the board: live dockets whole, history as lines, more on request', async () => {
  await live('garden', 'Garden plan', 'Dig');
  await live('empty', null);
  for (let i = 10; i < 25; i++) await past(`old-${i}`, `Old ${i}`, 'Left over');
  await past('silent', 'Never wrote anything');

  const first = await board();
  assert.deepEqual(first.now.map((d) => d.session.id).sort(), ['empty', 'garden']);
  assert.deepEqual([first.past.length, first.total], [12, 15]);
  assert.ok(first.past.every((p) => p.docket === null && p.title && p.open === 1));
  assert.deepEqual(first.counts, { all: 16, me: 16, claude: 0 });

  const more = await board('history=40&open=old-24,nobody');
  assert.equal(more.past.length, 15);
  assert.deepEqual(more.past.filter((p) => p.docket).map((p) => p.id), ['old-24']);
});

test('a filter finds every matching item in history, however old', async () => {
  for (let i = 10; i < 25; i++) await past(`old-${i}`, `Old ${i}`, 'Left over');
  await past('claudes', 'With Claude');
  await store.add('claudes', 'Compare', { owner: 'claude', actor: 'claude' });
  await past('asked', 'Asked');
  await store.add('asked', 'Which one?', { ask: true, actor: 'claude' });

  const mine = await board('view=me&history=1');
  assert.equal(mine.past.length, 16);
  assert.ok(mine.past.every((p) => p.docket.items.length === 1));
  assert.deepEqual((await board('view=claude')).past.map((p) => p.id), ['claudes']);
  assert.equal((await board('history=40')).past.find((p) => p.id === 'asked').ask, true);

  // One you just finished with stays until the page lets go of it.
  await post('state', { session: 'asked', id: 1, state: 'done' });
  assert.ok(!(await board('view=me')).past.some((p) => p.id === 'asked'));
  assert.ok((await board('view=me&open=asked')).past.some((p) => p.id === 'asked'));
});

test('a question can be answered, changed, cleared and undone, live or past', async () => {
  await live('garden', 'Garden plan');
  await past('trip', 'Trip to the coast');
  for (const session of ['garden', 'trip']) {
    const { id } = (await store.add(session, 'Which day?', { ask: true, actor: 'claude' })).docket.items[0];
    const now = async () => (await store.read(session)).items.find((i) => i.id === id);
    const given = await post('answer', { session, id, text: 'Tuesday' });
    assert.equal(given.status, 200);
    let item = await now();
    assert.deepEqual([item.answer, item.answeredBy, item.owner, item.ask, item.state], ['Tuesday', 'me', 'claude', true, 'open']);

    await post('answer', { session, id, text: 'Wednesday' });
    assert.equal((await now()).answer, 'Wednesday');
    const cleared = await post('answer', { session, id, text: '' });
    assert.equal((await now()).answer, null);
    assert.equal((await post('undo', { session, key: cleared.body.undo })).status, 200);
    item = await now();
    assert.deepEqual([item.answer, item.owner], ['Wednesday', 'claude']);
  }
  // The move is Claude's now, so neither the filter nor the mark says it waits for the owner.
  const b = await board();
  assert.deepEqual(b.counts, { all: 2, me: 0, claude: 2 });
  assert.deepEqual([b.past[0].ask, b.past[0].answered, b.past[0].forMe], [false, 1, 0]);
  assert.equal((await board('view=me')).past.length, 0);
  assert.deepEqual((await board('view=claude')).past.map((p) => p.id), ['trip']);
});

test('the answer route takes a comment on any item, live or past, and refuses a long one', async () => {
  await live('garden', 'Garden plan', 'Dig');
  const { id } = (await store.add('garden', 'Which day?', { ask: true, actor: 'claude' })).change.after;
  const long = await post('answer', { session: 'garden', id, text: 'x'.repeat(121) });
  assert.deepEqual([long.status, long.body.code], [422, 'too_long']);
  assert.match(long.body.message, /120/);
  assert.equal((await post('answer', { session: 'garden', id, text: 'x'.repeat(120) })).status, 200);
  await past('trip', 'Trip to the coast', 'Book a room');
  for (const session of ['garden', 'trip']) {
    const said = await post('answer', { session, id: 1, text: 'By the sea' });
    assert.equal(said.status, 200);
    const item = (await store.read(session)).items.find((i) => i.id === 1);
    assert.deepEqual([item.answer, item.owner, item.ask, item.state], ['By the sea', 'me', false, 'open']);
    assert.equal((await post('undo', { session, key: said.body.undo })).status, 200);
    assert.equal((await store.read(session)).items.find((i) => i.id === 1).answer, null);
  }
  assert.equal((await post('answer', { session: 'garden', id: 99, text: 'Yes' })).status, 404);
});

test('a write from another process reaches an open page within a second, repeatedly', async () => {
  await live('garden', 'Garden plan');
  await past('trip', 'Trip to the coast');
  const page = await listen();
  try {
    // More than one, because each write replaces the file by rename.
    for (const text of ['First', 'Second', 'Third']) {
      await elsewhere(`add('garden', '${text}', { owner: 'claude', actor: 'claude' })`);
      await page.until((b) => texts(b.now[0]).includes(text));
      await elsewhere(`add('trip', '${text}', { owner: 'claude', actor: 'claude' })`);
      await page.until((b) => b.past[0]?.docket && texts(b.past[0].docket).includes(text), 'open=trip');
    }
    await elsewhere("end('garden')");
    await page.until((b) => !b.now.length && b.past.some((p) => p.id === 'garden'));
    await elsewhere("heartbeat('garden', {})");
    await page.until((b) => b.now.length === 1);
  } finally { page.close(); }
});

test('a heartbeat that changes nothing visible sends nothing', async () => {
  await live('garden', 'Garden plan', 'Dig');
  const page = await listen();
  try {
    await page.quiet();
    for (let i = 0; i < 3; i++) await store.heartbeat('garden', { cwd: '/home/sam/garden', title: 'Garden plan' });
    assert.equal(await page.next(400), null);
    await store.heartbeat('garden', { title: 'Garden, revised' });
    await page.until((b) => b.now[0].session.title === 'Garden, revised');
  } finally { page.close(); }
});

test('a hand edit reaches an open page, with its unreadable line', async () => {
  await live('garden', 'Garden plan');
  const page = await listen();
  try {
    const file = join(store.paths().sessions, 'garden.md');
    await writeFile(join(dir, 'edit.tmp'), '# Garden plan\n- [ ] By hand @me\nnot an item\n');
    await rename(join(dir, 'edit.tmp'), file);
    const seen = await page.until((b) => texts(b.now[0]).includes('By hand'));
    assert.deepEqual(seen.now[0].unparsed.map((u) => u.text), ['not an item']);
    assert.match(await readFile(file, 'utf8'), /not an item/);
  } finally { page.close(); }
});

test('only JSON posts from a private name are accepted, and only listed files are served', async () => {
  assert.equal((await post('add', { session: 'a', text: 'b' }, { 'content-type': 'text/plain' })).status, 400);
  const status = (path, headers) => new Promise((resolve, reject) => {
    request(`${base}${path}`, { headers }, (res) => { res.resume(); resolve(res.statusCode); }).on('error', reject).end();
  });
  assert.equal(await status('/', {}), 200);
  assert.equal(await status('/live.js', {}), 200);
  assert.equal(await status('/', { host: 'docket.example.com' }), 403);
  assert.equal(await status('/', { 'tailscale-funnel-request': '?1' }), 403);
  assert.equal(await status('/../package.json', {}), 404);
  assert.equal(await status('/data/sessions/a.md', {}), 404);

  for (const a of ['127.0.0.1', '::1', '::ffff:192.168.1.4', '100.100.0.1', 'fd7a:115c::1', '172.20.0.1']) assert.ok(isPrivatePeer(a), a);
  for (const a of ['8.8.8.8', '100.128.0.1', '172.32.0.1', '2606:4700::1', '']) assert.ok(!isPrivatePeer(a), a);
  for (const h of ['localhost:7770', 'mymac', 'mymac.local:7770', 'mymac.example.ts.net', '192.168.1.4:7770', '[::1]:7770']) assert.ok(isPrivateHost(h), h);
  for (const h of ['evil.com', '8.8.8.8', '']) assert.ok(!isPrivateHost(h), h);
});

// Raw text of the event stream until it matches, or for a second.
async function raw(url, pattern) {
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), 1000);
  let text = '';
  try {
    const res = await fetch(`${url}/api/events`, { signal: stop.signal });
    for await (const chunk of res.body.pipeThrough(new TextDecoderStream())) {
      text += chunk;
      if (pattern.test(text)) break;
    }
  } catch { /* out of time */ }
  clearTimeout(timer);
  stop.abort();
  return text;
}

async function another(options) {
  const extra = createPanel({ store, ...options });
  const url = `http://127.0.0.1:${await extra.listen(0, '127.0.0.1')}`;
  return { url, close: () => extra.close() };
}

test('the stream pings with an event the page can hear', async () => {
  const quick = await another({ pingMs: 30 });
  try {
    assert.match(await raw(quick.url, /event: ping/), /event: ping\ndata:/);
  } finally { await quick.close(); }
});

test('a restarted server does not repeat a version an open page may hold', async () => {
  await past('trip', 'Trip to the coast', 'Book a room');
  const version = async () => {
    const one = await another();
    try { return (await (await fetch(`${one.url}/api/board`)).json()).version; } finally { await one.close(); }
  };
  assert.notEqual(await version(), await version());
});

test('a change the watcher misses is found by the sweep, in history too', async () => {
  await past('trip', 'Trip to the coast', 'Book a room');
  let watched = false; // the first ask for the paths is the watcher's: send it elsewhere
  const deaf = { ...store, paths: () => (watched ? store.paths() : (watched = true, { sessions: join(dir, 'nowhere') })) };
  const quiet = await another({ store: deaf, sweepMs: 50 });
  try {
    const version = async () => (await (await fetch(`${quiet.url}/api/board`)).json()).version;
    const stream = await fetch(`${quiet.url}/api/events`);
    const before = await version();
    await elsewhere("edit('trip', 1, 'Book two rooms', { actor: 'claude' })");
    const end = Date.now() + 1000;
    while (await version() === before) assert.ok(Date.now() < end, 'the sweep did not see it');
    await stream.body.cancel();
  } finally { await quiet.close(); }
});
