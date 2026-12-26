const test = require("node:test");
const assert = require("node:assert/strict");
const { waitForTaskbarApp, waitForLaunch } = require("../app/controls/launch");
test("Windows warm launch has zero fixed wait and cold launch keeps its budget", async () => {
  const { signal } = new AbortController();
  let elapsed = 0;
  const sleep = async (ms) => {
    elapsed += ms;
  };
  assert.ok(await waitForLaunch(() => true, signal, sleep));
  assert.equal(elapsed, 0);
  assert.ok(await waitForLaunch(() => elapsed >= 70, signal, sleep));
  assert.equal(elapsed, 75);
  elapsed = 0;
  assert.equal(await waitForLaunch(() => false, signal, sleep), false);
  assert.equal(elapsed, 1200);
});
test("taskbar checks use foreground changes, bound enumeration, and honor Stop", async () => {
  const controller = new AbortController();
  let at = 0,
    scans = 0;
  const target = { Id: 2, Handle: 4, Name: "Editor" };
  const options = {
    now: () => at,
    sleep: async (ms) => {
      at += ms;
    },
    signal: controller.signal,
    foreground: () => ({ Id: 1, Handle: 3 }),
    lookup: async () => {
      scans++;
      return { matches: [target] };
    },
  };
  assert.equal(await waitForTaskbarApp(options), null);
  assert.equal(scans, 6);
  assert.equal(at, 1200);
  at = scans = 0;
  assert.equal(
    await waitForTaskbarApp({
      ...options,
      foreground: () => (at >= 80 ? target : options.foreground()),
    }),
    target,
  );
  assert.equal(scans, 2);
  assert.equal(at, 80);
  assert.equal(
    await waitForTaskbarApp({
      ...options,
      foreground: () => target,
      lookup: async () => ({ protected: true, matches: [target] }),
    }),
    null,
  );
  await assert.rejects(
    waitForTaskbarApp({
      ...options,
      lookup: async () => {
        controller.abort();
        return { matches: [target] };
      },
    }),
    { name: "AbortError" },
  );
});
