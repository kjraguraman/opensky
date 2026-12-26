const { setTimeout: delay } = require("node:timers/promises");

// Check warm launches immediately. Keep the same 1.2 s budget for cold starts.
async function waitForLaunch(ready, signal, sleep = delay) {
  for (const ms of [0, 25, 50, 75, 100, 150, 200, 200, 200, 200]) {
    signal.throwIfAborted();
    if (ms) await sleep(ms, undefined, { signal });
    signal.throwIfAborted();
    if (ready()) return true;
  }
  return false;
}

// Poll the foreground cheaply. Re-enumerate on a focus change or periodically
// while an app is starting and its title or process information may be missing.
async function waitForTaskbarApp({
  foreground,
  lookup,
  signal,
  sleep = delay,
  now = () => performance.now(),
}) {
  const end = now() + 1200;
  let last;
  for (let i = 0; i <= 30 && now() <= end; i++) {
    signal?.throwIfAborted();
    if (i) await sleep(40, undefined, { signal });
    signal?.throwIfAborted();
    const front = foreground();
    if (!front?.Id) continue;
    if (i % 6 && front.Id === last?.Id && front.Handle === last?.Handle)
      continue;
    last = front;
    const found = await lookup();
    signal?.throwIfAborted();
    const current = foreground();
    if (!current || found.protected) continue;
    const match = found.matches.find(
      (m) =>
        m.Id === current.Id &&
        (!current.Handle || !m.Handle || m.Handle === current.Handle),
    );
    if (match) return match;
  }
  return null;
}
module.exports = { waitForTaskbarApp, waitForLaunch };
