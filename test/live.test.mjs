import assert from 'node:assert/strict';
import { test } from 'node:test';
import { follow, QUIET_MS, RETRY_MS, retrying } from '../public/live.js';

// A page with a clock the test turns, and event streams it speaks for.
function page() {
  let now = 0;
  let timers = [];
  const streams = [];
  const listeners = () => {
    const all = new Map();
    return {
      addEventListener: (type, fn) => all.set(type, [...(all.get(type) ?? []), fn]),
      emit: (type, event = {}) => { for (const fn of all.get(type) ?? []) fn(event); },
    };
  };
  class EventSource {
    static CLOSED = 2;
    readyState = 0;
    constructor() {
      Object.assign(this, listeners());
      streams.push(this);
    }
    close() { this.readyState = 2; }
  }
  const add = (fn, ms, every) => { const timer = { fn, at: now + ms, every }; timers.push(timer); return timer; };
  const env = {
    EventSource,
    document: { hidden: false, ...listeners() },
    window: listeners(),
    Date: { now: () => now },
    setTimeout: (fn, ms) => add(fn, ms),
    setInterval: (fn, ms) => add(fn, ms, ms),
    clearTimeout: (timer) => { timers = timers.filter((t) => t !== timer); },
  };
  const advance = (ms) => {
    const end = now + ms;
    for (;;) {
      const next = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      now = next.at;
      if (next.every) next.at += next.every;
      else env.clearTimeout(next);
      next.fn();
    }
    now = end;
  };
  const seen = { fetches: 0, status: '' };
  follow({
    url: 'api/events', env, version: () => 'v1',
    refresh: () => { seen.fetches++; }, status: (text) => { seen.status = text; },
  });
  return { env, streams, advance, seen, last: () => streams.at(-1) };
}

test('every connection fetches the board, and so does a change of version', () => {
  const p = page();
  p.last().emit('open');
  assert.equal(p.seen.fetches, 1);
  p.last().emit('change', { data: 'v1' });
  assert.equal(p.seen.fetches, 1, 'already shown');
  p.last().emit('change', { data: 'v2' });
  assert.equal(p.seen.fetches, 2);
  p.last().emit('open'); // the browser reconnected by itself, say after a server restart
  assert.equal(p.seen.fetches, 3);
});

test('coming back to the page reconnects and fetches, whatever the stream says', () => {
  const p = page();
  p.env.document.hidden = true;
  p.env.document.emit('visibilitychange');
  assert.deepEqual([p.streams.length, p.seen.fetches], [1, 0]);
  p.env.document.hidden = false;
  for (const [target, type] of [['document', 'visibilitychange'], ['window', 'pageshow'], ['window', 'online']]) {
    const [streams, fetches] = [p.streams.length, p.seen.fetches];
    p.env[target].emit(type);
    assert.deepEqual([p.streams.length, p.seen.fetches], [streams + 1, fetches + 1], type);
  }
});

test('a stream that goes quiet without an error is replaced', () => {
  const p = page();
  p.last().emit('open');
  for (let i = 0; i < 6; i++) { p.advance(10_000); p.last().emit('ping'); }
  assert.equal(p.streams.length, 1, 'pings keep it');
  p.advance(QUIET_MS + 5000);
  assert.equal(p.streams.length, 2);
  p.advance(100);
  assert.match(p.seen.status, /Not connected/);
  p.last().emit('open');
  assert.equal(p.seen.status, '');
});

test('a hidden page is left alone, and a closed stream is opened again', () => {
  const p = page();
  p.env.document.hidden = true;
  p.advance(120_000);
  assert.equal(p.streams.length, 1);
  p.env.document.hidden = false;
  p.last().readyState = 2;
  p.last().emit('error');
  p.advance(3000);
  assert.equal(p.streams.length, 2);
});

test('a failed fetch is tried again until one works, one retry at a time', async () => {
  const results = [false, false, true];
  const timers = [];
  let fetched = 0;
  const refresh = retrying(async () => (fetched++, results.shift() ?? true), (fn, ms) => timers.push([fn, ms]));
  await refresh();
  assert.deepEqual(timers.map(([, ms]) => ms), [RETRY_MS]);
  await timers.shift()[0]();
  await new Promise(setImmediate);
  await timers.shift()[0]();
  await new Promise(setImmediate);
  assert.deepEqual([fetched, timers.length], [3, 0]);
});
