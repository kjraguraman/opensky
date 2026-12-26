const { isDeepStrictEqual } = require("node:util");

// Per request only. Retain one existing frame reference and three small
// proposals. Never persist pixels or echo model arguments back as instructions.
class Progress {
  history = [];
  retries = 0;
  attempted = [];
  // Summarize only validated operation names. Never promote the screen's
  // words to instructions, and never equate visual change with success.
  guidance(request) {
    if (
      !this.attempted.length ||
      !/\b(?:and then|then|and|after that)\b/i.test(request || "")
    )
      return "";
    const recent = this.attempted.join(", ");
    return (
      "Recent actions attempted in order: " +
      recent +
      ". Check their results in the latest view against the original request. Continue from the first unmet step. Do not repeat a side effect to verify it."
    );
  }
  blocked = false;
  observe(frame) {
    if (frame !== this.frame) {
      this.blocked = false;
      this.frame = frame;
      this.history = [];
    }
  }
  trackable(steps) {
    if (
      !this.frame ||
      steps.length !== 1 ||
      ![
        "click",
        "double_click",
        "open",
        "close",
        "close_tab",
        "new_tab",
        "page_action",
        "window_action",
      ].includes(steps[0].action)
    )
      return false;
    return true;
  }
  check(steps) {
    if (!this.trackable(steps)) return false;
    const h = this.history;
    const same = (i) => isDeepStrictEqual(h.at(i), steps);
    if (
      !same(-1) &&
      !(h.length === 3 && same(-2) && isDeepStrictEqual(h[0], h[2]))
    )
      return false;
    return true;
  }
  record(steps) {
    if (steps.length === 1 && steps[0].action !== "wait") {
      this.attempted.push(steps[0].action);
      if (this.attempted.length > 6) this.attempted.shift();
    }
    this.blocked = false;
    if (!this.trackable(steps)) {
      this.history = [];
      return;
    }
    this.history.push(steps);
    if (this.history.length > 3) this.history.shift();
  }
  recover(error) {
    if (
      error?.answered ||
      error?.message !== "Paused · The target changed. Ask again." ||
      this.retries >= 2
    )
      throw error;
    this.retries++;
    return "The screen changed before this step ran. Inspect the new view and replan the remaining steps. Verify what already happened before proposing any more input.";
  }
}
module.exports = { Progress };
