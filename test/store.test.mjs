import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../lib/store.mjs';

let dir;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docket-test-'));
  process.env.DOCKET_DIR = dir;
});
afterEach(() => {
  store.setClock();
  delete process.env.DOCKET_DIR;
  fs.rmSync(dir, { recursive: true, force: true });
});

const at = (iso) => store.setClock(() => new Date(iso)); // no zone: local time
const file = (name) => fs.readFileSync(path.join(dir, name), 'utf8');
const write = (text) => fs.writeFileSync(path.join(dir, 'docket.md'), text);
const log = () => file('log.jsonl').trim().split('\n').map((l) => JSON.parse(l));
const refuses = (promise, code, ...patterns) => assert.rejects(promise, (e) => {
  assert.ok(e instanceof store.DocketError, e.stack);
  assert.equal(e.code, code);
  for (const p of patterns) assert.match(e.message, p);
  return true;
});

test('an empty docket reads as empty', async () => {
  assert.deepEqual(await store.read(), { topics: [], unparsed: [] });
});

test('add creates the topic, matches it case-insensitively and gives ids', async () => {
  await store.add('Flowers', 'One', { actor: 'a' });
  const { topic, change } = await store.add('flowers', 'Two?', { ask: true, actor: 'b' });
  assert.equal(topic.name, 'Flowers');
  assert.deepEqual(topic.items, [
    { id: 'f2', text: 'Two?', state: 'open', owner: 'me', ask: true, doneAt: null },
    { id: 'f1', text: 'One', state: 'open', owner: 'claude', ask: false, doneAt: null },
  ]);
  assert.equal(change.action, 'add');
  assert.equal(change.actor, 'b');
  assert.match(file('docket.md'), /^- \[ \] Two\? @me \? \^f2$/m);
});

test('topics with the same initial share a counter and ids are never reused', async () => {
  await store.add('Flowers', 'a');
  assert.equal((await store.add('Fitness', 'b')).topic.items[0].id, 'f2');
  await store.drop('f2');
  assert.equal((await store.add('Fitness', 'c')).topic.items[0].id, 'f3');
  await store.undo();
  assert.equal((await store.add('Fitness', 'd')).topic.items[0].id, 'f4');
});

test('start, done, reopen, give, edit, goal and drop', async () => {
  at('2026-12-23T10:00');
  await store.add('Work', 'Thing', { actor: 'a' });
  assert.equal((await store.setState('w1', 'doing')).topic.items[0].state, 'doing');
  const done = (await store.setState('W1', 'done')).topic.items[0];
  assert.deepEqual([done.state, done.doneAt], ['done', '2026-12-23']);
  const open = (await store.setState('w1', 'open')).topic.items[0];
  assert.deepEqual([open.state, open.doneAt], ['open', null]);
  assert.equal((await store.give('w1', 'me')).topic.items[0].owner, 'me');
  assert.equal((await store.edit('w1', 'Other  thing\n')).topic.items[0].text, 'Other thing');
  assert.equal((await store.setGoal('work', 'Ship it')).topic.goal, 'Ship it');
  assert.equal(file('docket.md'), '# Work\ngoal: Ship it\n- [ ] Other thing @me ^w1\n');
  assert.deepEqual((await store.drop('w1')).topic.items, []);
  assert.equal(file('archive.md'), '## 2026-12-23\n- [ ] Other thing @me ^w1 (Work, dropped)\n');
  assert.deepEqual(log().map((e) => e.action), ['add', 'start', 'done', 'reopen', 'give', 'edit', 'goal', 'drop']);
});

test('giving a decision to Claude clears the question', async () => {
  await store.add('Work', 'Red or blue?', { ask: true });
  const [item] = (await store.give('w1', 'claude')).topic.items;
  assert.deepEqual([item.owner, item.ask], ['claude', false]);
  assert.equal((await store.undo()).topic.items[0].ask, true);
});

test('a change that changes nothing is not logged', async () => {
  await store.add('Work', 'Thing');
  assert.equal((await store.setState('w1', 'open')).change.noop, true);
  assert.equal(log().length, 1);
});

test('undo reverses every kind of change, across actors, back to nothing', async () => {
  const snaps = [];
  const step = async (fn) => { snaps.push(await store.read()); await fn(); };
  await step(() => store.add('Work', 'First', { actor: 'me' }));
  await step(() => store.add('Work', 'Second', { actor: 'claude' }));
  await step(() => store.setGoal('Work', 'Goal', { actor: 'me' }));
  await step(() => store.setGoal('Work', 'Better goal', { actor: 'claude' }));
  await step(() => store.setState('w1', 'doing', { actor: 'claude' }));
  await step(() => store.setState('w1', 'done', { actor: 'me' }));
  await step(() => store.setState('w1', 'open', { actor: 'claude' }));
  await step(() => store.give('w1', 'me', { actor: 'me' }));
  await step(() => store.edit('w1', 'Reworded', { actor: 'claude' }));
  await step(() => store.drop('w1', { actor: 'me' }));
  while (snaps.length) {
    const { change } = await store.undo({ actor: 'panel' });
    assert.equal(change.actor, 'panel');
    assert.deepEqual(await store.read(), snaps.pop());
  }
  await refuses(store.undo(), 'nothing_to_undo');
  assert.equal(log().filter((e) => e.action === 'undo').length, 10);
});

test('undo leaves a later hand edit to the rest of the line alone', async () => {
  await store.add('Work', 'Typo');
  await store.setState('w1', 'doing');
  write(file('docket.md').replace('Typo', 'Fixed'));
  const [item] = (await store.undo()).topic.items;
  assert.deepEqual([item.text, item.state], ['Fixed', 'open']);
});

test('limit: 60 characters', async () => {
  await store.add('Work', 'x'.repeat(60));
  await refuses(store.add('Work', 'x'.repeat(61)), 'too_long', /61 characters/, /limit is 60/);
  await refuses(store.edit('w1', 'x'.repeat(64)), 'too_long', /Shorten it by 4/);
  assert.equal((await store.read()).topics[0].items.length, 1);
});

test('limit: 7 open items, naming one to finish; done items do not count', async () => {
  for (let i = 1; i <= 7; i++) await store.add('Work', `Item ${i}`);
  await store.setState('w3', 'doing');
  await refuses(store.add('Work', 'Eighth'), 'topic_full', /Work already has 7 open items/, /w3 "Item 3"/);
  await store.setState('w3', 'done');
  await store.add('Work', 'Eighth');
  await refuses(store.setState('w3', 'open'), 'topic_full');
  await refuses(store.setState('w3', 'doing'), 'topic_full');
});

test('limit: 7 topics, naming one to clear; an emptied topic gives up its place', async () => {
  for (const name of ['A', 'B', 'C', 'D', 'E', 'F', 'G']) await store.add(name, 'x');
  await store.add('A', 'y');
  await refuses(store.add('H', 'x'), 'too_many_topics', /already 7 topics/, /B \(1 open\).*b1/);
  await store.setGoal('C', 'Keep this');
  await store.drop('c1');
  await store.add('H', 'x');
  assert.deepEqual((await store.read()).topics.map((t) => t.name).join(''), 'ABDEFGH');
  assert.match(file('archive.md'), /# C \(goal: Keep this\)/);
});

test('bad input and unknown ids are refused', async () => {
  await refuses(store.add('Work', '  '), 'bad_input');
  await refuses(store.add('', 'x'), 'bad_input');
  await refuses(store.add('Work', 'x', { owner: 'bob' }), 'bad_input');
  await refuses(store.setState('w1', 'maybe'), 'bad_input');
  await refuses(store.setState('w9', 'done'), 'not_found', /w9/);
  await refuses(store.setGoal('Nope', 'x'), 'not_found');
});

test('order: decisions, mine, in progress, Claude\'s, done', async () => {
  write(`# Work
- [x] done @me done:2026-12-23 ^w1
- [ ] claude @claude ^w2
- [~] doing @claude ^w3
- [ ] mine @me ^w4
- [ ] decide @me ? ^w5
`);
  at('2026-12-23T10:00');
  const { topics } = await store.read();
  assert.deepEqual(topics[0].items.map((i) => i.text), ['decide', 'mine', 'doing', 'claude', 'done']);
});

test('archive rule: visible through the end of the next day, gone after', async () => {
  at('2026-12-30T23:50');
  await store.add('Work', 'Thing', { owner: 'me' });
  await store.add('Work', 'Still open');
  await store.setState('w1', 'done');
  at('2026-12-31T23:59:59');
  assert.equal((await store.read()).topics[0].items.length, 2);
  at('2027-01-01T00:00');
  assert.deepEqual((await store.read()).topics[0].items.map((i) => i.id), ['w2']);
  assert.equal(file('archive.md'), '## 2027-01-01\n- [x] Thing @me done:2026-12-30 ^w1 (Work)\n');
  assert.equal(log().at(-1).action, 'archive');
  await store.drop('w2');
  assert.equal(file('archive.md').match(/^## /gm).length, 1);
});

test('a malformed line is reported and kept in place', async () => {
  const text = `stray note
# Work
goal: Goal
- [ ] Good @me ^w1
- no checkbox
- [?] odd box
- [ ] Also good ^w2
`;
  write(text);
  const { topics, unparsed } = await store.read();
  assert.deepEqual(topics[0].items.map((i) => i.id), ['w1', 'w2']);
  assert.deepEqual(unparsed, [
    { line: 1, text: 'stray note' }, { line: 5, text: '- no checkbox' }, { line: 6, text: '- [?] odd box' },
  ]);
  assert.equal(file('docket.md'), text);
  await store.add('Work', 'New');
  assert.equal(file('docket.md'), text + '- [ ] New @claude ^w3\n');
});

test('hand-added lines get ids, dates and owners', async () => {
  at('2026-12-23T10:00');
  write('# Work\n- [ ] Old @me ^w4\n- [ ] Plain\n- [ ] Which one?\n- [x] Finished @me\n- [ ] Copied @me ^w4\n');
  const { topics } = await store.read();
  assert.equal(file('docket.md'), `# Work
- [ ] Old @me ^w4
- [ ] Plain @claude ^w5
- [ ] Which one? @me ? ^w6
- [x] Finished @me done:2026-12-23 ^w7
- [ ] Copied @me ^w8
`);
  assert.deepEqual((await store.read()).topics, topics);
  assert.deepEqual(new Set(log().map((e) => `${e.action} ${e.actor}`)), new Set(['adopt hand']));
  await refuses(store.undo(), 'nothing_to_undo');
});

test('text that looks like a marker survives a round trip', async () => {
  for (const text of ['ask @me', 'see ^w9', 'done:2020-01-01', '# not a heading', 'really ?']) await store.add('Work', text);
  assert.deepEqual((await store.read()).topics[0].items.map((i) => [i.text, i.owner, i.ask]),
    ['ask @me', 'see ^w9', 'done:2020-01-01', '# not a heading', 'really?'].map((t) => [t, 'claude', false]));
});
