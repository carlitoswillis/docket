// A lock file that works across processes. The file appears with its contents in
// one step (hard link), names its holder's pid, and is taken over when that
// process is gone or the lock is far older than any write takes.
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';

const STALE_MS = 30_000;
const GIVE_UP_MS = 15_000;

const readOrNull = (file) => {
  try { return fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
};

const unlink = (file) => {
  try { fs.unlinkSync(file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
};

function create(file, token) {
  const temp = `${file}.${token.replace(' ', '-')}`;
  fs.writeFileSync(temp, token);
  try {
    fs.linkSync(temp, file);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    unlink(temp);
  }
}

function isStale(file) {
  try {
    if (Date.now() - fs.statSync(file).mtimeMs > STALE_MS) return true;
    const pid = Number.parseInt(fs.readFileSync(file, 'utf8'), 10);
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return e.code === 'ESRCH';
  }
}

// Only one process may clear a stale lock at a time, and it checks again first.
// Otherwise a slow waiter could remove the fresh lock of whoever got in before it.
function clearStale(file, token) {
  const breaker = `${file}-break`;
  if (!create(breaker, token)) {
    if (isStale(breaker)) unlink(breaker);
    return;
  }
  try {
    if (isStale(file)) unlink(file);
  } finally {
    unlink(breaker);
  }
}

// `work` must be synchronous: the lock is never held across an await, so calls
// inside one process cannot interleave either. It gets a check to run just
// before it commits.
export async function withLock(file, work) {
  const token = `${process.pid} ${randomUUID()}`;
  const deadline = Date.now() + GIVE_UP_MS;
  while (!create(file, token)) {
    if (Date.now() > deadline) {
      throw Object.assign(new Error('Docket is busy: another write has held the lock too long. Try again.'), { code: 'busy' });
    }
    if (isStale(file)) clearStale(file, token);
    await sleep(4 + Math.random() * 16);
  }
  const held = () => readOrNull(file) === token;
  try {
    return work(() => {
      if (!held()) throw Object.assign(new Error('Docket lost its lock before saving. Nothing was changed; try again.'), { code: 'busy' });
    });
  } finally {
    if (held()) unlink(file);
  }
}
