import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/docket', import.meta.url));
const A = '11111111-aaaa-4aaa-8aaa-000000000001';
const B = '22222222-bbbb-4bbb-8bbb-000000000002';
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docket-test-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

// `session` is the conversation the command runs in, null for a plain terminal.
const runIn = (session, args, { input, cwd, pid } = {}) => new Promise((resolve, reject) => {
  const env = { ...process.env, DOCKET_DIR: dir, CLAUDE_CODE_SESSION_ID: session };
  if (!session) delete env.CLAUDE_CODE_SESSION_ID;
  delete env.CLAUDE_PID; // the Claude Code these tests may run under
  if (pid) env.CLAUDE_PID = String(pid);
  const child = spawn(process.execPath, [BIN, ...args], { env, cwd });
  const result = { out: '', err: '' };
  child.stdout.on('data', (d) => { result.out += d; });
  child.stderr.on('data', (d) => { result.err += d; });
  child.stdin.on('error', () => {}); // it may exit without reading
  child.on('error', reject);
  child.on('close', (code) => resolve({ ...result, code }));
  if (input !== 'left open') child.stdin.end(input);
});
const run = (...args) => runIn(A, args);
const plain = (...args) => runIn(null, args);
const json = async (...args) => JSON.parse((await plain(...args, '--json')).out);
const lastLog = (id = A) => JSON.parse(fs.readFileSync(path.join(dir, 'logs', `${id}.jsonl`), 'utf8').trim().split('\n').at(-1));

test('each write prints the docket; the whole table works', async () => {
  assert.equal((await run('title', 'Garden')).out, '# Garden\n(nothing here)\n');
  assert.equal((await run('add', 'Pots?', '--ask')).out, '# Garden\n1 [ ] Pots? @me ?\n');
  await run('add', 'Sow beans');
  assert.equal((await run('goal', 'Plant by spring')).out,
    '# Garden\ngoal: Plant by spring\n1 [ ] Pots? @me ?\n2 [ ] Sow beans @claude\n');
  assert.match((await run('start', '2')).out, /2 \[~\] Sow beans/);
  assert.match((await run('done', '2')).out, /2 \[x\] Sow beans/);
  assert.match((await run()).out, /2 \[x\] Sow beans/);
  assert.match((await run('reopen', '2')).out, /2 \[ \] Sow beans/);
  assert.match((await run('give', '2', '--me')).out, /2 \[ \] Sow beans @me/);
  assert.match((await run('edit', '2', 'Sow peas')).out, /Sow peas/);
  assert.doesNotMatch((await run('drop', '2')).out, /^2 /m);
  assert.match((await run('undo')).out, /^undid drop 2 by claude\n# Garden\n[^]*2 \[ \] Sow peas @me/);
});

test('answer shows under the question, counts in the overview and can be taken back', async () => {
  await run('add', 'Pots?', '--ask');
  await run('add', 'Fence?', '--ask');
  assert.equal((await run('answer', '1', 'Two big ones', '--as', 'me')).out,
    '# Untitled (11111111)\n2 [ ] Fence? @me ?\n1 [ ] Pots? @claude ?\n    answer: Two big ones\n');
  assert.equal((await json('show', A)).items[1].answeredBy, 'me');
  assert.match((await plain()).out, /2 open \(1 @me, 1 answered\), 0 done/);
  assert.match((await run('answer', '1', '')).out, /1 \[ \] Pots\? @me \?\n2/);
  assert.match((await run('undo')).out, /^undid answer 1 by claude\n[^]*answer: Two big ones/);
  await run('add', 'Sow beans');
  assert.match((await run('comment', '3', 'Long row', '--as', 'me')).out, /3 \[ \] Sow beans @claude\n +comment: Long row/);
  assert.match((await run('answer', '3', '')).out, /3 \[ \] Sow beans @claude\n(?! +comment)/);
  assert.match((await plain('help')).out, /docket comment <id>/);
});

test('the conversation comes from the environment, and any call marks it live', async () => {
  const cwd = fs.realpathSync(dir);
  await runIn(A, ['add', 'One'], { cwd });
  assert.equal((await runIn(B, [])).out, '# Untitled (22222222)\n(nothing here)\n');
  const all = await json();
  assert.deepEqual(all.map((s) => [s.id, s.live, s.open]).sort(), [[A, true, 1], [B, true, 0]]);
  assert.equal(all.find((s) => s.id === A).cwd, cwd);
});

test('--session and show take an id, the start of one, or a title', async () => {
  await run('add', 'Sow beans');
  await run('title', 'Garden');
  await runIn(B, ['title', 'Trip']);
  for (const wanted of [A, '1111', 'garden']) {
    assert.match((await plain('--session', wanted)).out, /# Garden\n1 \[ \] Sow beans/);
    assert.match((await plain('show', wanted)).out, /# Garden\n/);
  }
  // --session wins over the environment
  assert.match((await runIn(B, ['add', 'Water', '--session', 'Garden'])).out, /# Garden\n[^]*2 \[ \] Water/);
  assert.equal((await json('show', 'trip')).items.length, 0);
  const missing = await plain('show', 'kitchen');
  assert.deepEqual([missing.code, missing.out], [1, '']);
  assert.match(missing.err, /No conversation "kitchen"/);
  await runIn(B, ['title', 'Garden']);
  const twice = await plain('add', 'x', '--session', 'Garden');
  assert.equal(twice.code, 1);
  assert.match(twice.err, /fits 2 conversations[^]*22222222[^]*11111111/);
});

test('without a conversation: an overview, and writes are refused', async () => {
  assert.equal((await plain()).out, 'Live\nNo live conversations.\n\nHistory\nNo history yet.\n');
  await run('add', 'Pots?', '--ask');
  await run('title', 'Garden');
  await runIn(B, ['title', 'Trip']);
  await runIn(B, ['end']);
  assert.match((await plain()).out, /^Live\n11111111  live +1 open \(1 @me\), 0 done  Garden\n\nHistory\n22222222  \d{4}-\d\d-\d\d  0 open, 0 done  Trip\n$/);
  const { code, err } = await plain('add', 'x');
  assert.equal(code, 2);
  assert.match(err, /--session/);
});

test('history lists past conversations and they can be changed without coming back', async () => {
  await run('add', 'Sow beans');
  await run('title', 'Garden');
  await run('end');
  await runIn(B, ['heartbeat']);
  await runIn(B, ['end']);
  assert.match((await plain('history')).out, /^11111111  \d{4}-\d\d-\d\d  1 open, 0 done  Garden\n\(1 empty, not shown\)\n$/);
  assert.match((await plain('done', '1', '--session', 'garden')).out, /# Garden \(history\)\n1 \[x\] Sow beans/);
  const past = await json('history');
  assert.deepEqual(past.map((s) => [s.id, s.live, s.done]).sort(), [[A, false, 1], [B, false, 0]]);
});

test('hook helpers are silent and read hook JSON or the environment', async () => {
  const silent = { out: '', err: '', code: 0 };
  const input = JSON.stringify({ session_id: B, cwd: '/tmp/trip', hook_event_name: 'SessionStart' });
  assert.deepEqual(await runIn(null, ['heartbeat', '--title', 'Trip'], { input }), silent);
  const { session } = await json('show', B);
  assert.deepEqual([session.title, session.cwd, session.live], ['Trip', '/tmp/trip', true]);
  assert.deepEqual(await runIn(null, ['end'], { input }), silent);
  assert.equal((await json('show', B)).session.live, false);
  assert.deepEqual(await runIn(A, ['heartbeat'], { input: 'left open' }), silent);
  assert.equal((await json('show', A)).session.live, true);
  assert.deepEqual(await runIn(null, ['heartbeat'], { input: 'not json' }), silent);
  assert.deepEqual(await runIn(null, ['end']), silent);
});

test("hooks never title a docket with the pane's update message", async () => {
  const session_title = 'Docket update from the owner:';
  const input = JSON.stringify({ session_id: B, session_title });
  for (const name of ['heartbeat', 'inbox']) {
    await runIn(null, [name], { input });
    assert.equal((await json('show', B)).session.title, null);
  }
  await runIn(B, ['heartbeat', '--title', session_title]);
  assert.equal((await json('show', B)).session.title, null);
});

test('a hook ties the docket to its Claude Code process; killing that makes it history', async () => {
  const fake = () => spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const claude = fake();
  const other = fake();
  const kill = (child) => new Promise((r) => { child.on('close', r); child.kill('SIGKILL'); });
  const live = async (id) => (await json('show', id)).session.live;
  const file = path.join(dir, 'sessions', `${A}.json`);
  try {
    await runIn(A, ['heartbeat'], { pid: claude.pid });
    // Idle for an hour: still live.
    const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(meta.process.pid, claude.pid);
    fs.writeFileSync(file, JSON.stringify({ ...meta, lastSeenAt: new Date(Date.now() - 3600_000).toISOString() }));
    assert.equal(await live(A), true);
    // Another process leaving the same conversation does not end it.
    await runIn(A, ['end'], { pid: other.pid });
    assert.equal(await live(A), true);
    // A pid that belongs to a different conversation's environment is not used.
    await runIn(A, ['heartbeat'], { pid: other.pid, input: JSON.stringify({ session_id: B }) });
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'sessions', `${B}.json`), 'utf8')).process, undefined);
    await kill(claude);
    assert.equal(await live(A), false);
  } finally {
    claude.kill('SIGKILL');
    other.kill('SIGKILL');
  }
});

test('inbox: prints what others changed, once, and nothing otherwise', async () => {
  const input = JSON.stringify({ session_id: A, hook_event_name: 'UserPromptSubmit', prompt: 'hi' });
  const inbox = () => runIn(null, ['inbox'], { input });
  const nothing = { out: '', err: '', code: 0 };
  assert.deepEqual(await inbox(), nothing);
  await run('add', 'Raised beds or pots?', '--ask');
  assert.deepEqual(await inbox(), nothing);
  await plain('answer', '1', 'pots', '--session', A, '--as', 'me');
  await plain('add', 'Order seeds', '--session', A, '--as', 'me');
  assert.deepEqual(await inbox(), {
    ...nothing, out: 'Docket: answer to 1 "Raised beds or pots?": pots\nDocket: 2 added by me: "Order seeds"\n',
  });
  assert.deepEqual(await inbox(), nothing);
  assert.deepEqual(await runIn(null, ['inbox']), nothing);
});

test('inbox: of many calls at once, one gets each change', async () => {
  for (let i = 0; i < 5; i++) await run('add', `Item ${i}`, '--as', 'me');
  const outs = await Promise.all(Array.from({ length: 10 }, () => run('inbox')));
  assert.deepEqual(outs.map((r) => r.out.split('\n').length - 1).sort((a, b) => a - b), [...Array(9).fill(0), 5]);
});

test('actor: --as wins, otherwise claude when not a terminal', async () => {
  await run('add', 'One');
  assert.equal(lastLog().actor, 'claude');
  await run('add', 'Two', '--as', 'panel');
  assert.equal(lastLog().actor, 'panel');
});

test('refusals and mistakes go to stderr with a non-zero exit', async () => {
  const long = await run('add', 'x'.repeat(61));
  assert.deepEqual([long.code, long.out], [1, '']);
  assert.match(long.err, /limit is 60/);
  assert.equal((await run('done', '9')).code, 1);
  const topic = await run('add', 'Garden', 'Sow beans');
  assert.equal(topic.code, 2);
  assert.match(topic.err, /no topic is needed/);
  for (const args of [['Garden'], ['give', '1'], ['add', 'x', '--claud'], ['drop', '1', '--ask'], ['add', 'x', '--session']]) {
    assert.equal((await run(...args)).code, 2, args.join(' '));
  }
});

test('a line it cannot parse is noted on stderr', async () => {
  await run('add', 'One');
  fs.appendFileSync(path.join(dir, 'sessions', `${A}.md`), 'what is this\n');
  const { code, err } = await run();
  assert.equal(code, 0);
  assert.match(err, /line 2 .*what is this/);
});

// A docket holds 7 open items, so each of the 20 finishes its item right after
// adding it, and one that finds the docket full tries again.
async function twentyIntoOne() {
  const results = await Promise.all(Array.from({ length: 20 }, async (_, i) => {
    for (;;) {
      const added = await run('add', `Item ${i}`, '--json');
      if (added.code === 0) {
        const { id } = JSON.parse(added.out).change.after;
        return [id, (await run('done', String(id))).code];
      }
      assert.match(added.err, /already has 7 open items/); // full just now, not lost
    }
  }));
  assert.deepEqual(results.map(([, code]) => code), Array(20).fill(0));
  const { items } = await json('show', A);
  assert.deepEqual(items.map((i) => i.text).sort(), Array.from({ length: 20 }, (_, i) => `Item ${i}`).sort());
  assert.deepEqual(items.map((i) => i.id).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.ok(items.every((i) => i.state === 'done'));
  const log = fs.readFileSync(path.join(dir, 'logs', `${A}.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l).action);
  assert.deepEqual([log.length, log.filter((a) => a === 'add').length], [40, 20]);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['.locks', 'logs', 'sessions']);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.locks')), []);
}

test('20 processes at once into one docket: no write is lost', twentyIntoOne);

test('the same when a crashed process left its lock behind', async () => {
  const gone = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => gone.on('close', r));
  fs.mkdirSync(path.join(dir, '.locks'));
  fs.writeFileSync(path.join(dir, '.locks', A), `${gone.pid} crashed`);
  await twentyIntoOne();
});

test('20 adds at once over 3 conversations all land', async () => {
  const ids = [A, B, '33333333-cccc-4ccc-8ccc-000000000003'];
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => runIn(ids[i % 3], ['add', `Item ${i}`])));
  assert.deepEqual(results.filter((r) => r.code !== 0), []);
  const dockets = await Promise.all(ids.map((id) => json('show', id)));
  assert.deepEqual(dockets.map((d) => d.items.length), [7, 7, 6]);
  assert.equal(new Set(dockets.flatMap((d) => d.items.map((i) => i.text))).size, 20);
});
