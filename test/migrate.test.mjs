import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as store from '../lib/store.mjs';

const SCRIPT = fileURLToPath(new URL('../scripts/migrate-topics.mjs', import.meta.url));
const NO_ANSWER = { answer: null, answeredAt: null, answeredBy: null };
const LIST = `stray note
# Garden
goal: Ready for planting
- [ ] Raised beds or pots? @me ? ^g3
- [~] Draft a planting calendar @claude ^g5
- [x] Measure the plot @claude done:2026-03-14 ^g4
- [ ] Ask about the fence? @me ^g6
not an item

# Kitchen
- [ ] Find the brass wall anchors @claude ^k1
- [ ] New by hand

# Trip!
# trip
- [ ] Book the train @me ^t1
`;
const LOG = [
  { time: '2026-03-10T09:00:00.000Z', action: 'add', topic: 'Garden' },
  { time: '2026-03-14T09:00:00.000Z', action: 'done', topic: 'Garden' },
].map((e) => JSON.stringify(e) + '\n').join('');

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docket-test-'));
  process.env.DOCKET_DIR = dir;
  put('docket.md', LIST);
  put('archive.md', '## 2026-03-01\n- [x] Old @me done:2026-02-27 ^g1 (Garden)\n');
  put('log.jsonl', LOG);
});
afterEach(() => {
  delete process.env.DOCKET_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});
const put = (name, text) => fs.writeFileSync(path.join(dir, name), text);
const get = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const migrate = () => execFileSync(process.execPath, [SCRIPT], { encoding: 'utf8' });
const all = async () => Promise.all((await store.list()).map((s) => store.read(s.id)));

test('each topic becomes a history docket; the old files move to legacy/ unchanged', async () => {
  const out = migrate();
  assert.match(out, /Garden: 4 items[^]*Kitchen: 2 items[^]*stray note/);
  const garden = await store.read('topic-garden');
  assert.deepEqual(garden.session, {
    id: 'topic-garden', title: 'Garden', cwd: null, live: false, startedAt: '2026-03-10T09:00:00.000Z',
    lastSeenAt: '2026-03-14T09:00:00.000Z', endedAt: '2026-03-14T09:00:00.000Z',
  });
  assert.equal(garden.goal, 'Ready for planting');
  assert.deepEqual(garden.items, [
    { id: 3, text: 'Raised beds or pots?', state: 'open', owner: 'me', ask: true, doneAt: null, ...NO_ANSWER },
    { id: 6, text: 'Ask about the fence?', state: 'open', owner: 'me', ask: false, doneAt: null, ...NO_ANSWER },
    { id: 5, text: 'Draft a planting calendar', state: 'doing', owner: 'claude', ask: false, doneAt: null, ...NO_ANSWER },
    { id: 4, text: 'Measure the plot', state: 'done', owner: 'claude', ask: false, doneAt: '2026-03-14', ...NO_ANSWER },
  ]);
  assert.deepEqual(garden.unparsed.map((u) => u.text), ['not an item']);
  assert.deepEqual((await store.read('topic-kitchen')).items.map((i) => i.id), [1, 2]);
  assert.deepEqual((await store.read('topic-trip-2')).items.map((i) => i.text), ['Book the train']);
  assert.deepEqual(['docket.md', 'log.jsonl'].map((n) => get(`legacy/${n}`)), [LIST, LOG]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.locks', 'legacy', 'logs', 'sessions']);
  assert.deepEqual(fs.readdirSync(path.join(dir, 'legacy')).sort(), ['archive.md', 'docket.md', 'log.jsonl']);
});

test('running it again changes nothing, also after an interrupted run', async () => {
  migrate();
  const before = await all();
  assert.equal(migrate(), 'Nothing to migrate.\n');
  assert.deepEqual(await all(), before);
  // As if it stopped before moving the list away.
  fs.renameSync(path.join(dir, 'legacy/docket.md'), path.join(dir, 'docket.md'));
  migrate();
  assert.deepEqual(await all(), before);
});

test('a list written later is merged in and never overwrites legacy/', async () => {
  migrate();
  await store.setState('topic-garden', 3, 'done');
  put('docket.md', '# Garden\n- [ ] Raised beds or pots? @me ? ^g3\n- [ ] Order seeds @me ^g4\n');
  assert.match(migrate(), /Garden: 1 item into[^]*legacy\/docket-2\.md/);
  const { items } = await store.read('topic-garden');
  assert.equal(items.find((i) => i.text === 'Order seeds').id, 7);
  assert.equal(items.find((i) => i.id === 3).state, 'done');
  assert.equal(get('legacy/docket.md'), LIST);
});
