import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const BIN = fileURLToPath(new URL('../bin/docket', import.meta.url));
let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docket-test-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const run = (...args) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [BIN, ...args], { env: { ...process.env, DOCKET_DIR: dir } });
  const result = { out: '', err: '' };
  child.stdout.on('data', (d) => { result.out += d; });
  child.stderr.on('data', (d) => { result.err += d; });
  child.on('error', reject);
  child.on('close', (code) => resolve({ ...result, code }));
});
const lastLog = () => JSON.parse(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').at(-1));

test('each write prints the topic; the whole table works', async () => {
  assert.equal((await run('add', 'Work', 'Red?', '--ask')).out, '# Work\nw1 [ ] Red? @me ?\n');
  await run('add', 'Work', 'Paint');
  assert.equal((await run('goal', 'work', 'Paint the shed')).out,
    '# Work\ngoal: Paint the shed\nw1 [ ] Red? @me ?\nw2 [ ] Paint @claude\n');
  assert.match((await run('start', 'w2')).out, /w2 \[~\] Paint/);
  assert.match((await run('done', 'w2')).out, /w2 \[x\] Paint/);
  assert.equal((await run()).out, '# Work\ngoal: Paint the shed\nw1 [ ] Red? @me ?\n(1 done)\n');
  assert.match((await run('WORK')).out, /w2 \[x\] Paint/);
  assert.match((await run('reopen', 'w2')).out, /w2 \[ \] Paint/);
  assert.match((await run('give', 'w2', '--me')).out, /w2 \[ \] Paint @me/);
  assert.match((await run('edit', 'w2', 'Paint it')).out, /Paint it/);
  assert.doesNotMatch((await run('drop', 'w2')).out, /w2/);
  assert.match((await run('undo')).out, /^undid drop w2 by claude\n# Work\n[^]*w2 \[ \] Paint it @me/);
});

test('actor: --as wins, otherwise claude when not a terminal', async () => {
  await run('add', 'Work', 'One');
  assert.equal(lastLog().actor, 'claude');
  await run('add', 'Work', 'Two', '--as', 'panel');
  assert.equal(lastLog().actor, 'panel');
});

test('--json on reads', async () => {
  await run('add', 'Work', 'One');
  assert.equal(JSON.parse((await run('--json')).out).topics[0].items[0].id, 'w1');
  assert.equal(JSON.parse((await run('work', '--json')).out).name, 'Work');
});

test('refusals and mistakes go to stderr with a non-zero exit', async () => {
  const long = await run('add', 'Work', 'x'.repeat(61));
  assert.deepEqual([long.code, long.out], [1, '']);
  assert.match(long.err, /limit is 60/);
  assert.equal((await run('nope')).code, 1);
  assert.equal((await run('add', 'Work', 'two', 'words')).code, 2);
  assert.equal((await run('give', 'w1')).code, 2);
  assert.equal((await run('add', 'Work', 'x', '--claud')).code, 2);
});

test('a line it cannot parse is noted on stderr', async () => {
  fs.writeFileSync(path.join(dir, 'docket.md'), '# Work\nwhat is this\n');
  const { code, err } = await run();
  assert.equal(code, 0);
  assert.match(err, /line 2 .*what is this/);
});

async function twentyAdds() {
  const names = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'];
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => run('add', names[i % 5], `Item ${i}`)));
  assert.deepEqual(results.filter((r) => r.code !== 0), []);
  const { topics } = JSON.parse((await run('--json')).out);
  const items = topics.flatMap((t) => t.items);
  assert.equal(topics.length, 5);
  assert.deepEqual(items.map((i) => i.text).sort(), Array.from({ length: 20 }, (_, i) => `Item ${i}`).sort());
  assert.equal(new Set(items.map((i) => i.id)).size, 20);
  assert.equal(fs.readFileSync(path.join(dir, 'log.jsonl'), 'utf8').trim().split('\n').length, 20);
  assert.deepEqual(fs.readdirSync(dir).sort(), ['docket.md', 'log.jsonl']);
}

test('20 adds from 20 processes at once all land', twentyAdds);

test('20 adds still all land when a crashed process left its lock behind', async () => {
  const gone = spawn(process.execPath, ['-e', '']);
  await new Promise((r) => gone.on('close', r));
  fs.writeFileSync(path.join(dir, '.lock'), `${gone.pid} crashed`);
  await twentyAdds();
});
