const { navigation, spoken } = require("./commands");
const { numberCommand } = require("./controls/numbers");

// Are these words a whole built-in command, so Opensky can act after a short
// pause? This only decides how long to wait. It never runs anything.
// “Click” can go on with “the second tab”, and typed words or a pressed key
// may be only the start. Those wait, and so does anything for the AI.
function complete(text, shortcuts, language) {
  if (["show", "hide"].includes(numberCommand(text, false, language)))
    return true;
  // Bare "stop" can continue with "the video". Only the explicit
  // listening command can use the short local endpoint.
  if (/^stop listening[.!?]*$/i.test(text.trim())) return true;
  const step = shortcuts.peek(text, language);
  if (
    step?.action === "window_action" &&
    (step.target || /\bwindow$/.test(spoken(text)))
  )
    return true;
  if (
    ["scroll", "open", "new_tab", "close_tab", "copy_region"].includes(
      step?.action,
    )
  )
    return true;
  return (
    step?.action === "press" &&
    (navigation(step) || !/^press\b/.test(spoken(text)))
  );
}
module.exports = { complete };
