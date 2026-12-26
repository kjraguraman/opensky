const { local } = require("../commands");

const visual = new Set([
  "open",
  "window_action",
  "close_tab",
  "new_tab",
  "page_action",
  "close",
]);
function compound(text) {
  return /\b(?:and|then|after|switch|list|show|search|type|click|sign in|log in|navigate|go to)\b|[,;]/i.test(
    text,
  );
}
function normalize(text = "") {
  return text
    .trim()
    .replace(/[.!?]+$/, "")
    .trim()
    .toLowerCase();
}

// Only user input belongs here. Screen text and model follow-ups are untrusted.
function checkIntent(request, steps, language) {
  if (!request || process.platform !== "win32") return false;
  const text = normalize(request).replace(/^please\s+/, "");
  if (
    /^(?:minimi[sz]e|maximi[sz]e|restore)\b/.test(text) &&
    !/\b(?:close|quit|exit)\b/.test(text) &&
    steps.some((s) => ["close", "close_tab"].includes(s.action))
  )
    throw Error(
      "Refused: the user asked to minimize, maximize, or restore — never to close.",
    );
  if (
    /^(?:close|quit|exit)\b.*\btabs?\b/.test(text) &&
    steps.some((s) => s.action === "close") &&
    !/\b(?:and|then)\b.*\b(?:close|quit|exit)\b/.test(text)
  )
    throw Error("Refused: closing a tab cannot close the app.");
  if (compound(text)) return false;
  const expected = local(text, language);
  if (!visual.has(expected?.action)) return false;
  const inputs = steps.filter((s) => s.action !== "wait");
  if (!inputs.length) return false;
  if (
    inputs.length !== 1 ||
    ["action", "text", "target"].some(
      (key) => normalize(inputs[0][key]) !== normalize(expected[key]),
    )
  )
    throw Error(
      "Paused · The proposed action or target did not match your request.",
    );
  return true;
}
module.exports = { checkIntent, compound };
