const test = require("node:test");
const assert = require("node:assert/strict");
const { launchFromStart } = require("../app/controls/start-menu");
function fixture() {
  const events = [],
    controller = new AbortController();
  const spec = {
    signal: controller.signal,
    button: async () => ({ x: 1, y: 1 }),
    foreground: () => "StartMenuExperienceHost.exe",
    click: async (point, check) => {
      await check();
      events.push(point.x);
    },
    typing: () => false,
    type: async (name) => {
      events.push(name);
    },
    result: async () => ({ x: 2, y: 3 }),
    sleep: async () => {},
  };
  return { spec, events, controller };
}
test("visible Start and verified app result are both clicked", async () => {
  const { spec, events } = fixture();
  await launchFromStart("Calendar", spec);
  assert.deepEqual(events, [1, "Calendar", 2]);
});
test("generic unpinned Windows app names launch via verified Start result without pressing Enter", async () => {
  const { spec, events } = fixture();
  await launchFromStart("Paint", spec);
  assert.deepEqual(events, [1, "Paint", 2]);
});
test("wrong foreground, no app, moved result or cancellation never clicks a search guess", async () => {
  for (const mode of ["focus", "missing", "moved", "cancel"]) {
    const { spec, events, controller } = fixture();
    let n = 0;
    if (mode === "focus") spec.foreground = () => "outlook.exe";
    spec.result = async () => {
      if (mode === "cancel") controller.abort();
      return mode === "missing" ? null : { x: ++n, y: 1 };
    };
    await assert.rejects(launchFromStart("Calendar", spec));
    assert.deepEqual(events, mode === "focus" ? [1] : [1, "Calendar"]);
  }
});
