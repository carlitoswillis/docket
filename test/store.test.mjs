import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as store from '../lib/store.mjs';

const S = 'conv-a';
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
const file = (id = S) => fs.readFileSync(path.join(dir, 'sessions', `${id}.md`), 'utf8');
const write = (text, id = S) => {
  fs.mkdirSync(path.join(dir, 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'sessions', `${id}.md`), text);
};
const log = (id = S) => fs.readFileSync(path.join(dir, 'logs', `${id}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const texts = async (id = S) => (await store.read(id)).items.map((i) => i.text);
const refuses = (promise, code, ...patterns) => assert.rejects(promise, (e) => {
  assert.ok(e instanceof store.DocketError, e.stack);
  assert.equal(e.code, code);
  for (const p of patterns) assert.match(e.message, p);
  return true;
});

test('an unknown conversation reads as empty and creates no files', async () => {
  assert.deepEqual(await store.read(S), {
    session: { id: S, title: null, cwd: null, startedAt: null, lastSeenAt: null, endedAt: null, live: false },
    goal: null, items: [], unparsed: [],
  });
  assert.deepEqual(await store.list(), []);
  await store.end(S);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('two conversations do not see each other\'s items, ids or undo', async () => {
  await store.add('a', 'Sow beans');
  await store.add('a', 'Buy pots');
  const { docket } = await store.add('b', 'Book the train');
  assert.deepEqual(docket.items.map((i) => [i.id, i.text]), [[1, 'Book the train']]);
  assert.deepEqual(await texts('a'), ['Sow beans', 'Buy pots']);
  await store.undo('b');
  assert.deepEqual(await texts('a'), ['Sow beans', 'Buy pots']);
  await refuses(store.undo('b'), 'nothing_to_undo');
  await refuses(store.setState('b', 2, 'done'), 'not_found');
});

test('add returns the docket and the change; the first one creates the record', async () => {
  await store.add(S, 'One', { actor: 'a' });
  const { docket, change } = await store.add(S, 'Two?', { ask: true, actor: 'b' });
  assert.deepEqual(docket.items, [
    { id: 2, text: 'Two?', state: 'open', owner: 'me', ask: true, doneAt: null },
    { id: 1, text: 'One', state: 'open', owner: 'claude', ask: false, doneAt: null },
  ]);
  assert.deepEqual(docket, await store.read(S));
  assert.deepEqual([change.action, change.actor], ['add', 'b']);
  assert.ok(docket.session.startedAt);
  assert.equal(docket.session.live, false);
  assert.equal(file(), '- [ ] One @claude ^1\n- [ ] Two? @me ? ^2\n');
});

test('ids are never reused, also after drop and undo', async () => {
  await store.add(S, 'a');
  await store.add(S, 'b');
  await store.drop(S, 2);
  assert.equal((await store.add(S, 'c')).change.after.id, 3);
  await store.undo(S);
  assert.equal((await store.add(S, 'd')).change.after.id, 4);
});

test('start, done, reopen, give, edit, goal, title and drop; ids as number or string', async () => {
  at('2026-12-23T10:00');
  await store.add(S, 'Thing');
  assert.equal((await store.setState(S, 1, 'doing')).docket.items[0].state, 'doing');
  const done = (await store.setState(S, '1', 'done')).docket.items[0];
  assert.deepEqual([done.state, done.doneAt], ['done', '2026-12-23']);
  const open = (await store.setState(S, '^1', 'open')).docket.items[0];
  assert.deepEqual([open.state, open.doneAt], ['open', null]);
  assert.equal((await store.give(S, '1', 'me')).docket.items[0].owner, 'me');
  assert.equal((await store.edit(S, 1, 'Other  thing\n')).docket.items[0].text, 'Other thing');
  assert.equal((await store.setGoal(S, 'Ship it')).docket.goal, 'Ship it');
  assert.equal((await store.setTitle(S, 'Garden')).docket.session.title, 'Garden');
  assert.equal(file(), '# Garden\ngoal: Ship it\n- [ ] Other thing @me ^1\n');
  assert.deepEqual((await store.drop(S, 1)).docket.items, []);
  assert.deepEqual(log().map((e) => e.action), ['add', 'start', 'done', 'reopen', 'give', 'edit', 'goal', 'title', 'drop']);
});

test('done items stay for good', async () => {
  at('2026-01-01T10:00');
  await store.add(S, 'Old');
  await store.setState(S, 1, 'done');
  at('2026-12-23T10:00');
  assert.deepEqual(await texts(), ['Old']);
  await store.add(S, 'New');
  assert.deepEqual(await texts(), ['New', 'Old']);
});

test('giving a decision to Claude clears the question', async () => {
  await store.add(S, 'Red or blue?', { ask: true });
  const [item] = (await store.give(S, 1, 'claude')).docket.items;
  assert.deepEqual([item.owner, item.ask], ['claude', false]);
  assert.equal((await store.undo(S)).docket.items[0].ask, true);
});

test('a change that changes nothing is not logged', async () => {
  await store.add(S, 'Thing');
  assert.equal((await store.setState(S, 1, 'open')).change.noop, true);
  assert.equal((await store.setGoal(S, '')).change.noop, true);
  assert.equal(log().length, 1);
});

test('undo reverses every kind of change, across actors, back to nothing', async () => {
  await store.heartbeat(S);
  const snaps = [];
  const step = async (fn) => { snaps.push(await store.read(S)); await fn(); };
  await step(() => store.add(S, 'First', { actor: 'me' }));
  await step(() => store.add(S, 'Second', { actor: 'claude' }));
  await step(() => store.setTitle(S, 'Garden', { actor: 'me' }));
  await step(() => store.setGoal(S, 'Goal', { actor: 'me' }));
  await step(() => store.setGoal(S, 'Better goal', { actor: 'claude' }));
  await step(() => store.setState(S, 1, 'doing', { actor: 'claude' }));
  await step(() => store.setState(S, 1, 'done', { actor: 'me' }));
  await step(() => store.setState(S, 1, 'open', { actor: 'claude' }));
  await step(() => store.give(S, 1, 'me', { actor: 'me' }));
  await step(() => store.edit(S, 1, 'Reworded', { actor: 'claude' }));
  await step(() => store.drop(S, 1, { actor: 'me' }));
  while (snaps.length) {
    const { change } = await store.undo(S, { actor: 'panel' });
    assert.equal(change.actor, 'panel');
    assert.deepEqual(await store.read(S), snaps.pop());
  }
  await refuses(store.undo(S), 'nothing_to_undo');
  assert.equal(log().filter((e) => e.action === 'undo').length, 11);
});

test('undo leaves a later hand edit to the rest of the line alone', async () => {
  await store.add(S, 'Typo');
  await store.setState(S, 1, 'doing');
  write(file().replace('Typo', 'Fixed'));
  const [item] = (await store.undo(S)).docket.items;
  assert.deepEqual([item.text, item.state], ['Fixed', 'open']);
});

test('limit: 60 characters', async () => {
  await store.add(S, 'x'.repeat(60));
  await refuses(store.add(S, 'x'.repeat(61)), 'too_long', /61 characters/, /limit is 60/);
  await refuses(store.edit(S, 1, 'x'.repeat(64)), 'too_long', /Shorten it by 4/);
  assert.equal((await store.read(S)).items.length, 1);
});

test('limit: 7 open items a docket, naming one to finish; done items do not count', async () => {
  for (let i = 1; i <= 7; i++) await store.add(S, `Item ${i}`);
  await store.setState(S, 3, 'doing');
  await refuses(store.add(S, 'Eighth'), 'docket_full', /already has 7 open items/, /3 "Item 3"/);
  await store.add('other', 'Elsewhere is fine');
  await store.setState(S, 3, 'done');
  await store.add(S, 'Eighth');
  await refuses(store.setState(S, 3, 'open'), 'docket_full');
  await refuses(store.setState(S, 3, 'doing'), 'docket_full');
});

test('bad input, bad session ids and unknown items are refused', async () => {
  await refuses(store.add(S, '  '), 'bad_input');
  await refuses(store.add(S, 'x', { owner: 'bob' }), 'bad_input');
  await refuses(store.setState(S, 1, 'maybe'), 'bad_input');
  await refuses(store.setState(S, 9, 'done'), 'not_found', /"9"/);
  await refuses(store.drop(S, 'x1'), 'not_found');
  for (const id of ['../up', 'a/b', '.hidden', '', null, undefined]) {
    await refuses(store.read(id), 'bad_input');
    await refuses(store.add(id, 'x'), 'bad_input');
  }
});

test('order: decisions, mine, in progress, Claude\'s, done', async () => {
  write(`- [x] done @me done:2026-12-23 ^1
- [ ] claude @claude ^2
- [~] doing @claude ^3
- [ ] mine @me ^4
- [ ] decide @me ? ^5
`);
  assert.deepEqual(await texts(), ['decide', 'mine', 'doing', 'claude', 'done']);
});

test('live, stale after 90 seconds, ended, resumed', async () => {
  const live = async () => (await store.read(S)).session.live;
  at('2026-12-23T10:00:00');
  await store.heartbeat(S, { cwd: '/tmp/garden' });
  at('2026-12-23T10:01:30');
  assert.equal(await live(), true);
  at('2026-12-23T10:01:31');
  assert.equal(await live(), false);
  await store.heartbeat(S);
  assert.equal(await live(), true);
  await store.end(S);
  let { session } = await store.read(S);
  assert.deepEqual([session.live, session.endedAt], [false, new Date('2026-12-23T10:01:31').toISOString()]);
  at('2026-12-23T12:00:00');
  await store.heartbeat(S);
  ({ session } = await store.read(S));
  assert.deepEqual(session, {
    id: S, title: null, cwd: '/tmp/garden', startedAt: new Date('2026-12-23T10:00:00').toISOString(),
    lastSeenAt: new Date('2026-12-23T12:00:00').toISOString(), endedAt: null, live: true,
  });
  assert.equal(fs.existsSync(path.join(dir, 'logs', `${S}.jsonl`)), false);
});

test('the automatic title follows along until someone names the docket', async () => {
  const title = async () => (await store.read(S)).session.title;
  await store.heartbeat(S, { title: 'First guess' });
  await store.heartbeat(S, { title: 'Better guess' });
  assert.equal(await title(), 'Better guess');
  await store.setTitle(S, 'Garden');
  await store.heartbeat(S, { title: 'Third guess' });
  assert.equal(await title(), 'Garden');
  write('# Kitchen\n');
  await store.heartbeat(S, { title: 'Fourth guess' });
  assert.equal(await title(), 'Kitchen');
});

test('list: live first, then newest, with counts', async () => {
  at('2026-12-20T10:00');
  await store.heartbeat('old');
  await store.add('old', 'Mine', { owner: 'me' });
  await store.add('old', 'Claude\'s');
  await store.add('old', 'Finished');
  await store.setState('old', 3, 'done');
  await store.end('old');
  at('2026-12-22T10:00');
  await store.heartbeat('newer');
  at('2026-12-19T10:00');
  await store.heartbeat('back');
  at('2026-12-23T10:00');
  await store.heartbeat('back');
  const all = await store.list();
  assert.deepEqual(all.map((s) => [s.id, s.live]), [['back', true], ['newer', false], ['old', false]]);
  const { open, forMe, done } = all[2];
  assert.deepEqual({ open, forMe, done }, { open: 2, forMe: 1, done: 1 });
});

test('history can be edited and undone, and stays history', async () => {
  await store.heartbeat(S);
  await store.add(S, 'Measure the plot');
  await store.end(S);
  await store.setState(S, 1, 'done');
  await store.edit(S, 1, 'Measure both plots');
  await store.add(S, 'Order seeds');
  await store.undo(S);
  const { session, items } = await store.read(S);
  assert.equal(session.live, false);
  assert.ok(session.endedAt);
  assert.deepEqual(items.map((i) => [i.text, i.state]), [['Measure both plots', 'done']]);
});

test('a malformed line is reported and kept in place', async () => {
  const text = `stray note
# Garden
goal: Goal
- [ ] Good @me ^1

- no checkbox
- [?] odd box
- [ ] Also good ^2
`;
  write(text);
  const { items, unparsed } = await store.read(S);
  assert.deepEqual(items.map((i) => i.id), [1, 2]);
  assert.deepEqual(unparsed, [
    { line: 1, text: 'stray note' }, { line: 6, text: '- no checkbox' }, { line: 7, text: '- [?] odd box' },
  ]);
  assert.equal(file(), text);
  await store.add(S, 'New');
  assert.equal(file(), text + '- [ ] New @claude ^3\n');
});

test('hand-added lines get ids, dates and owners', async () => {
  at('2026-12-23T10:00');
  write('- [ ] Old @me ^4\n- [ ] Plain\n- [ ] Which one?\n- [x] Finished @me\n- [ ] Copied @me ^4\n');
  const first = await store.read(S);
  assert.equal(file(), `- [ ] Old @me ^4
- [ ] Plain @claude ^5
- [ ] Which one? @me ? ^6
- [x] Finished @me done:2026-12-23 ^7
- [ ] Copied @me ^8
`);
  assert.deepEqual((await store.read(S)).items, first.items);
  assert.deepEqual(new Set(log().map((e) => `${e.action} ${e.actor}`)), new Set(['adopt hand']));
  await refuses(store.undo(S), 'nothing_to_undo');
});

test('text that looks like a marker survives a round trip', async () => {
  for (const text of ['ask @me', 'see ^9', 'done:2020-01-01', '# not a heading', 'really ?']) await store.add(S, text);
  assert.deepEqual((await store.read(S)).items.map((i) => [i.text, i.owner, i.ask]),
    ['ask @me', 'see ^9', 'done:2020-01-01', '# not a heading', 'really?'].map((t) => [t, 'claude', false]));
});

test('a broken metadata file does not hide the docket', async () => {
  await store.add(S, 'Still here');
  fs.writeFileSync(path.join(dir, 'sessions', `${S}.json`), '{ oops');
  assert.deepEqual(await texts(), ['Still here']);
  assert.equal((await store.list())[0].open, 1);
});

test('every write, heartbeats included, changes something under sessions/', async () => {
  const stamp = () => {
    const { sessions } = store.paths();
    return fs.readdirSync(sessions).map((n) => {
      const { ino, mtimeMs } = fs.statSync(path.join(sessions, n));
      return `${n} ${ino} ${mtimeMs}`;
    }).join();
  };
  await store.heartbeat(S);
  let last = stamp();
  for (const write of [
    () => store.add(S, 'x'), () => store.setState(S, 1, 'done'), () => store.undo(S), () => store.heartbeat(S), () => store.end(S),
  ]) {
    await write();
    assert.notEqual(stamp(), last);
    last = stamp();
  }
});
