// When to bring a lost terminal connection back. No DOM access; the caller supplies connect() and the clock.
export const reconnectDelay = (attempt, base = 1000, cap = 30_000) => Math.min(cap, base * 2 ** Math.max(0, attempt));

/**
 * lost()    the connection dropped: retry with growing waits while the page is visible
 * idle()    it ended without the user asking (the login prompt timed out): come back only when the page is next shown
 * stop()    the user ended it, access was refused, or another device took over: stay closed
 * resume()  the page was shown or the network returned: retry now, if a retry is wanted
 */
export function createReconnect({ connect, visible = () => true, setT = setTimeout, clearT = clearTimeout }) {
  let want = 'no', attempt = 0, timer = null;
  const cancel = () => { if (timer !== null) { clearT(timer); timer = null; } };
  const go = () => { cancel(); connect(); };
  return {
    lost() {
      cancel();
      want = 'retry';
      if (visible()) timer = setT(go, reconnectDelay(attempt));
      attempt++;
    },
    idle() { cancel(); want = 'show'; },
    stop() { cancel(); want = 'no'; attempt = 0; },
    opened() { cancel(); want = 'no'; attempt = 0; },
    resume() { if (want !== 'no' && visible()) go(); },
    hidden() { cancel(); },
    get waiting() { return want === 'retry'; }
  };
}
