// Keeps an open page current. A phone drops connections while asleep, often without
// saying so, and may have missed anything by the time it wakes: so every new
// connection and every return to the page fetches the board again.

export const QUIET_MS = 25_000; // the server pings every 10 seconds
export const RETRY_MS = 2000;

/** Wraps a board fetch that resolves false when it failed, and tries again until one works. */
export function retrying(load, later = (fn, ms) => setTimeout(fn, ms)) {
  let waiting = false;
  return async function refresh() {
    const ok = await load();
    if (ok === false && !waiting) {
      waiting = true;
      later(() => { waiting = false; refresh(); }, RETRY_MS);
    }
    return ok;
  };
}

/** Follows the server's event stream. `status` is told what to show while it is down. */
export function follow({ url, refresh, version, status, env = globalThis }) {
  const { EventSource, document, window } = env;
  let stream;
  let heard;
  let offline;
  let again;

  const up = () => {
    env.clearTimeout(offline);
    offline = null;
    status('');
  };
  const down = (wait) => {
    offline ??= env.setTimeout(() => status('Not connected, trying again'), wait);
  };

  function connect() {
    env.clearTimeout(again);
    stream?.close();
    const next = stream = new EventSource(url);
    heard = env.Date.now();
    const on = (type, handle) => next.addEventListener(type, (event) => {
      if (stream === next) handle(event);
    });
    const alive = () => { heard = env.Date.now(); up(); };
    on('open', () => { alive(); refresh(); });
    on('ping', alive);
    on('change', (event) => { alive(); if (event.data !== version()) refresh(); });
    on('error', () => {
      down(2000);
      // Closed for good (a refusal, a bad gateway): the browser will not retry by itself.
      if (next.readyState === EventSource.CLOSED) again = env.setTimeout(connect, 3000);
    });
  }

  const back = () => {
    if (document.hidden) return;
    connect();
    refresh();
  };
  document.addEventListener('visibilitychange', back);
  for (const type of ['pageshow', 'online']) window.addEventListener(type, back);
  env.setInterval(() => {
    if (document.hidden || env.Date.now() - heard < QUIET_MS) return;
    down(0);
    connect();
  }, 5000);
  connect();
}
