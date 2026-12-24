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
  store.setProcessCheck();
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

const NO_ANSWER = { answer: null, answeredAt: null, answeredBy: null };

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
    { id: 2, text: 'Two?', state: 'open', owner: 'me', ask: true, doneAt: null, ...NO_ANSWER },
    { id: 1, text: 'One', state: 'open', owner: 'claude', ask: false, doneAt: null, ...NO_ANSWER },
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
  await step(() => store.add(S, 'Pots?', { ask: true }));
  await step(() => store.answer(S, 3, 'Yes', { actor: 'me' }));
  await step(() => store.answer(S, 3, 'No', { actor: 'claude' }));
  await step(() => store.answer(S, 3, '', { actor: 'me' }));
  await step(() => store.answer(S, 3, 'Yes', { actor: 'me' }));
  await step(() => store.drop(S, 3));
  while (snaps.length) {
    const { change } = await store.undo(S, { actor: 'panel' });
    assert.equal(change.actor, 'panel');
    assert.deepEqual(await store.read(S), snaps.pop());
  }
  await refuses(store.undo(S), 'nothing_to_undo');
  assert.equal(log().filter((e) => e.action === 'undo').length, 17);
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

test("the pane's update message is never an automatic title, but a person may use it", async () => {
  const title = async () => (await store.read(S)).session.title;
  const update = `${store.UPDATE_PREFIX}\n1 "Sow beans" by me: done`;
  await store.heartbeat(S, { title: update });
  assert.equal(await title(), null);
  await store.heartbeat(S, { title: 'Plan the garden' });
  await store.heartbeat(S, { title: ` ${store.UPDATE_PREFIX}` });
  assert.equal(await title(), 'Plan the garden');
  await store.setTitle(S, store.UPDATE_PREFIX);
  assert.equal(await title(), store.UPDATE_PREFIX);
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

test('an answer hands the question to Claude and stays with it', async () => {
  at('2026-12-23T10:00');
  const when = new Date('2026-12-23T10:00').toISOString();
  await store.add(S, 'Sow beans');
  await store.add(S, 'Draft a calendar');
  await store.setState(S, 2, 'doing');
  await store.add(S, 'Raised beds or pots?', { ask: true });
  const { docket, change } = await store.answer(S, 3, 'Raised\n beds', { actor: 'me' });
  const item = {
    id: 3, text: 'Raised beds or pots?', state: 'open', owner: 'claude', ask: true, doneAt: null,
    answer: 'Raised beds', answeredAt: when, answeredBy: 'me',
  };
  assert.equal(change.action, 'answer');
  assert.deepEqual(docket.items.map((i) => i.id), [2, 3, 1]);
  assert.deepEqual(docket.items[1], item);
  assert.deepEqual(docket, await store.read(S));
  assert.match(file(), new RegExp(`\\? \\^3\n  answer: Raised beds by:me at:${when}\n$`));
  assert.match(store.formatDocket(docket), /^3 \[ \] Raised beds or pots\? @claude \?\n +answer: Raised beds$/m);
  let [row] = await store.list();
  assert.deepEqual([row.open, row.forMe, row.answered], [3, 0, 1]);

  // It survives editing and reassigning, and new items go below it.
  await store.edit(S, 3, 'Beds or pots?');
  await store.give(S, 3, 'me');
  assert.equal((await store.list())[0].forMe, 1);
  await store.give(S, 3, 'claude');
  await store.add(S, 'Buy soil');
  assert.deepEqual((await store.read(S)).items.find((i) => i.id === 3), { ...item, text: 'Beds or pots?' });
  assert.match(file(), /answer: .*\n- \[ \] Buy soil/);

  await store.setState(S, 3, 'done');
  [row] = await store.list();
  assert.equal(row.answered, 0);
});

test('answering again replaces the answer; empty text gives the question back', async () => {
  await store.add(S, 'Pots?', { ask: true });
  await store.answer(S, 1, 'Yes', { actor: 'me' });
  assert.equal((await store.answer(S, 1, 'Yes')).change.noop, true);
  const [again] = (await store.answer(S, 1, 'No', { actor: 'the panel' })).docket.items;
  assert.deepEqual([again.answer, again.answeredBy, again.owner], ['No', 'the-panel', 'claude']);
  const [back] = (await store.answer(S, 1, ' ')).docket.items;
  assert.deepEqual(back, { id: 1, text: 'Pots?', state: 'open', owner: 'me', ask: true, doneAt: null, ...NO_ANSWER });
  assert.equal(file(), '- [ ] Pots? @me ? ^1\n');
});

test('an answer or a comment is at most 120 characters', async () => {
  await store.add(S, 'Sow beans');
  await store.add(S, 'Pots?', { ask: true });
  await refuses(store.answer(S, 1, 'x'.repeat(121)), 'too_long', /limit is 120/);
  await refuses(store.answer(S, 9, 'Yes'), 'not_found');
  await refuses(store.answer(S, 2, 'x'.repeat(121)), 'too_long', /limit is 120/);
  await store.answer(S, 2, 'x'.repeat(120));
});

test('a question in history can be answered, and that undone', async () => {
  await store.heartbeat(S);
  await store.add(S, 'Pots?', { ask: true });
  await store.end(S);
  const before = await store.read(S);
  assert.equal((await store.answer(S, 1, 'Yes')).docket.session.live, false);
  assert.deepEqual((await store.undo(S)).docket, before);
});

test('an answer typed by hand is picked up and hands over the question', async () => {
  at('2026-12-23T10:00');
  write('- [ ] Pots? @me ? ^1\n  answer: Two big ones\n- [ ] New one?\nanswer: Sure\nodd line\n');
  assert.deepEqual((({ forMe, answered }) => [forMe, answered])((await store.list())[0]), [0, 2]);
  const { items, unparsed } = await store.read(S);
  const answered = { state: 'open', owner: 'claude', ask: true, doneAt: null, answeredAt: new Date('2026-12-23T10:00').toISOString(), answeredBy: 'hand' };
  assert.deepEqual(items, [
    { id: 1, text: 'Pots?', answer: 'Two big ones', ...answered },
    { id: 2, text: 'New one?', answer: 'Sure', ...answered },
  ]);
  assert.deepEqual(unparsed, [{ line: 5, text: 'odd line' }]);
  at('2026-12-24T10:00');
  assert.deepEqual((await store.read(S)).items, items);
  assert.equal((await store.answer(S, 1, '')).docket.items[0].owner, 'me');
});

test('an answer under something that is not a question never moves to another one', async () => {
  write('- [ ] Pots? @me ? ^1\n- [ ] Sow beans @claude ^2\n  answer: Yes\n');
  assert.deepEqual((await store.read(S)).unparsed, [{ line: 3, text: '  answer: Yes' }]);
  await store.add(S, 'Fence?', { ask: true });
  await store.drop(S, 2);
  const { items, unparsed } = await store.read(S);
  assert.deepEqual(items.map((i) => [i.id, i.owner, i.answer]), [[1, 'me', null], [3, 'me', null]]);
  assert.deepEqual(unparsed.map((u) => u.text), ['  answer: Yes']);
});

test('answer text that looks like its own marks survives', async () => {
  await store.add(S, 'Who?', { ask: true });
  for (const text of ['done by:me', 'x by:me at:2026-01-01T00:00:00Z', 'see ^4 @me ?', 'answer: yes']) {
    await store.answer(S, 1, text, { actor: 'me' });
    const [item] = (await store.read(S)).items;
    assert.deepEqual([item.answer, item.answeredBy], [text, 'me']);
  }
});

// Processes for the liveness tests: pid to start time.
const processes = (map) => store.setProcessCheck(async (pids) => new Map(pids.filter((p) => p in map).map((p) => [p, map[p]])));
const T1 = '2026-12-23T09:00:00.000Z';
const T2 = '2026-12-23T18:00:00.000Z';
const isLive = async (id = S) => {
  const { live } = (await store.read(id)).session;
  assert.equal((await store.list()).find((s) => s.id === id).live, live);
  return live;
};

test('with a process: live while that runs, however long idle, and not after', async () => {
  processes({ 7: T1 });
  at('2026-12-23T10:00');
  await store.heartbeat(S, { process: { pid: 7, startedAt: T1 } });
  at('2026-12-25T10:00');
  assert.equal(await isLive(), true);
  processes({});
  assert.equal(await isLive(), false);
  processes({ 7: T2 }); // the number went to another process
  assert.equal(await isLive(), false);
  processes({ 7: null }); // runs, but its start is unknown
  assert.equal(await isLive(), true);
});

test('with a process: ended at once, and live again when resumed in a new one', async () => {
  processes({ 7: T1, 8: T2 });
  await store.heartbeat(S, { process: { pid: 7, startedAt: T1 } });
  await store.end(S);
  assert.equal(await isLive(), false);
  await store.heartbeat(S, { process: { pid: 8, startedAt: T2 } });
  processes({ 8: T2 });
  assert.equal(await isLive(), true);
});

test('a heartbeat that knows no process keeps a running one and drops a dead one', async () => {
  processes({ 7: T1 });
  at('2026-12-23T10:00');
  await store.heartbeat(S, { process: { pid: 7, startedAt: T1 } });
  await store.heartbeat(S);
  at('2026-12-23T11:00');
  assert.equal(await isLive(), true);
  processes({});
  await store.heartbeat(S);
  assert.equal(await isLive(), true);
  at('2026-12-23T11:02');
  assert.equal(await isLive(), false);
});

test('a process that moves on to another conversation leaves the first one ended', async () => {
  processes({ 7: T1, 8: T2 });
  const owner = { pid: 7, startedAt: T1 };
  await store.heartbeat('a', { process: owner });
  await store.heartbeat('other', { process: { pid: 8, startedAt: T2 } });
  await store.heartbeat('b', { process: owner });
  assert.deepEqual([await isLive('a'), await isLive('b'), await isLive('other')], [false, true, true]);
  await store.heartbeat('a', { process: owner }); // and back
  assert.deepEqual([await isLive('a'), await isLive('b')], [true, false]);
});

test('end from one process leaves a conversation open in another one live', async () => {
  processes({ 7: T1, 8: T2 });
  await store.heartbeat(S, { process: { pid: 8, startedAt: T2 } });
  await store.end(S, { process: { pid: 7, startedAt: T1 } });
  assert.equal(await isLive(), true);
  await store.end(S, { process: { pid: 8, startedAt: T2 } });
  assert.equal(await isLive(), false);
});

const me = { actor: 'me' };
const claude = { actor: 'claude' };

test('inbox: others\' changes once, each item in its final state', async () => {
  for (const text of ['One', 'Two', 'Three', 'Four']) await store.add(S, text, claude);
  await store.add(S, 'Pots?', { ask: true, ...claude });
  assert.deepEqual(await store.inbox(S), []);

  await store.edit(S, 1, 'Uno', me);
  await store.edit(S, 1, 'Ein', me);
  await store.setState(S, 1, 'done', me);
  await store.give(S, 2, 'me', me);
  await store.drop(S, 3, me);
  await store.setGoal(S, 'Plant by spring', me);
  await store.setTitle(S, 'Garden', me);
  await store.add(S, 'Fence?', { ask: true, ...me });
  await store.answer(S, 5, 'Yes', me);
  await store.answer(S, 5, 'No', me);
  assert.deepEqual(await store.inbox(S), [
    'Docket: answer to 5 "Pots?": No',
    'Docket: 1 "Ein" by me: reworded from "One", done',
    'Docket: 2 "Two" by me: now @me',
    'Docket: 3 dropped by me: "Three"',
    'Docket: goal set by me: "Plant by spring"',
    'Docket: title set by me: "Garden"',
    'Docket: 6 added by me: "Fence?" (question for @me)',
  ]);
  assert.deepEqual(await store.inbox(S), []);
});

test('inbox: what cancels out or Claude did itself is left out', async () => {
  await store.add(S, 'One', claude);
  await store.inbox(S);
  await store.setState(S, 1, 'done', me);
  await store.undo(S, me);
  await store.add(S, 'Gone again', me);
  await store.undo(S, me);
  await store.edit(S, 1, 'Mine', claude);
  await store.setGoal(S, 'Goal', claude);
  assert.deepEqual(await store.inbox(S), []);
  // Only his part of a shared item is reported.
  await store.give(S, 1, 'me', me);
  await store.setState(S, 1, 'doing', claude);
  assert.deepEqual(await store.inbox(S), ['Docket: 1 "Mine" by me: now @me']);
});

test('inbox: an answer typed by hand, a long list, and an unknown conversation', async () => {
  assert.deepEqual(await store.inbox(S), []);
  assert.deepEqual(fs.readdirSync(dir), []);
  await store.add(S, 'Pots?', { ask: true, ...claude });
  write(`${file()}  answer: Two big ones\n`);
  assert.deepEqual(await store.inbox(S), ['Docket: answer to 1 "Pots?": Two big ones']);
  for (let i = 2; i <= 14; i++) {
    await store.add(S, `Item ${i}`, me);
    await store.setState(S, i, 'done', me);
  }
  const lines = await store.inbox(S);
  assert.equal(lines.length, 11);
  assert.equal(lines[0], 'Docket: 2 added by me: "Item 2" (done)');
  assert.equal(lines[10], 'Docket: and 3 more; run docket');
});

test('any item takes a comment, which leaves owner and state alone', async () => {
  at('2026-12-23T10:00');
  const when = new Date('2026-12-23T10:00').toISOString();
  await store.add(S, 'Sow beans', { actor: 'claude' });
  await store.setState(S, 1, 'doing', { actor: 'claude' });
  const [item] = (await store.answer(S, 1, 'Use the\n long row', { actor: 'me' })).docket.items;
  assert.deepEqual([item.answer, item.answeredBy, item.owner, item.state, item.ask], ['Use the long row', 'me', 'claude', 'doing', false]);
  assert.match(file(), new RegExp(`\\^1\n  comment: Use the long row by:me at:${when}\n$`));
  assert.match(store.formatDocket(await store.read(S)), /\n +comment: Use the long row$/);
  assert.equal((await store.list())[0].answered, 0, 'a comment is not an answer');
  assert.equal((await store.answer(S, 1, 'Use the long row')).change.noop, true);
  await store.answer(S, 1, 'Short row', { actor: 'me' });
  assert.equal((await store.undo(S)).docket.items[0].answer, 'Use the long row');
  const [gone] = (await store.answer(S, 1, '', { actor: 'me' })).docket.items;
  assert.deepEqual([gone.answer, gone.owner], [null, 'claude']);
});

test('a comment typed by hand is picked up and reported, without changing the owner', async () => {
  await store.add(S, 'Sow beans', { actor: 'claude' });
  await store.inbox(S);
  write(`${file()}  comment: In the long row\n`);
  const [item] = (await store.read(S)).items;
  assert.deepEqual([item.answer, item.answeredBy, item.owner], ['In the long row', 'hand', 'claude']);
  assert.deepEqual(await store.inbox(S), ['Docket: comment on 1 "Sow beans" by hand: In the long row']);
});

test('inbox: comments follow answers, and say which item', async () => {
  await store.add(S, 'Sow beans', { actor: 'claude' });
  await store.add(S, 'Pots?', { ask: true, actor: 'claude' });
  await store.inbox(S);
  await store.answer(S, 1, 'In the long row', { actor: 'me' });
  await store.answer(S, 2, 'Yes', { actor: 'me' });
  assert.deepEqual(await store.inbox(S), [
    'Docket: answer to 2 "Pots?": Yes',
    'Docket: comment on 1 "Sow beans" by me: In the long row',
  ]);
  await store.answer(S, 1, '', { actor: 'me' });
  await store.give(S, 1, 'me', { actor: 'me' });
  assert.deepEqual(await store.inbox(S), ['Docket: 1 "Sow beans" by me: comment taken back, now @me']);
  await store.add(S, 'Fence', { actor: 'me' });
  await store.answer(S, 3, 'Oak', { actor: 'me' });
  assert.deepEqual(await store.inbox(S), ['Docket: 3 added by me: "Fence", comment: Oak']);
});
