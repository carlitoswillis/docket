// Which processes are running, and since when. A pid alone is not enough: the
// system hands old numbers out again.
import { execFile } from 'node:child_process';

// UTC and the C locale, so that every caller reads the same start time.
const ENV = { ...process.env, TZ: 'UTC', LC_ALL: 'C' };

const runs = (pid) => {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
};

/** Map of the pids that are running to their start time, null where ps cannot say. */
export function startTimes(pids) {
  const running = [...new Set(pids)].filter((pid) => Number.isInteger(pid) && pid > 0 && runs(pid));
  if (!running.length) return Promise.resolve(new Map());
  return new Promise((resolve) => {
    execFile('ps', ['-o', 'pid=,lstart=', '-p', running.join(',')], { env: ENV, timeout: 1000 }, (error, stdout) => {
      const found = new Map();
      for (const line of stdout.split('\n')) {
        const [, pid, start] = line.match(/^\s*(\d+)\s+(.+?)\s*$/) ?? [];
        if (pid) found.set(Number(pid), Date.parse(`${start} UTC`) ? new Date(`${start} UTC`).toISOString() : null);
      }
      // ps exits with 1 when a pid is gone. Any other error means it did not work here.
      const failed = error && error.code !== 1;
      resolve(failed || (error && error.killed) ? new Map(running.map((pid) => [pid, null])) : found);
    });
  });
}

/** The Claude Code process this command runs under, for that conversation only. */
export async function claudeProcess(session) {
  const { CLAUDE_PID, CLAUDE_CODE_SESSION_ID } = process.env;
  const pid = Number(CLAUDE_PID);
  if (!pid || CLAUDE_CODE_SESSION_ID !== session) return undefined;
  const found = await startTimes([pid]);
  return found.has(pid) ? { pid, startedAt: found.get(pid) } : undefined;
}
