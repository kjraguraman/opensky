const { quickCommand, withoutTrailingPunctuation } = require("./languages");
const { shortcut } = require("./shortcuts");
const { windowsApps, findWindowsApp, isValidQuery } = require("./windows-apps");
const folders = ["desktop", "downloads", "documents", "pictures", "videos"];
const programs = {
  calendar: ["Calendar", "outlookcal:"],
  mail: ["Mail", "mailto:"],
  calculator: ["Calculator", "calc.exe"],
  notes: ["Notes", "notepad.exe"],
  files: ["Finder", "explorer.exe"],
  browser: ["Safari", "https://www.google.com"],
  settings: ["System Settings", "ms-settings:"],
  music: ["Music", "spotify:"],
  camera: ["Photo Booth", "microsoft.windows.camera:"],
  spotify: ["Spotify", "spotify:"],
  chrome: ["Google Chrome"],
  slack: ["Slack", "slack:"],
  discord: ["Discord", "discord:"],
  textedit: ["TextEdit", "notepad.exe"],
  notepad: ["TextEdit", "notepad.exe"],
};
const appNames = [...Object.keys(programs), ...folders];
if (process.platform === "win32")
  for (const name of windowsApps)
    if (!appNames.includes(name)) appNames.push(name);
// Names models often use for the same programs.
const aliases = {
  safari: "browser",
  "web browser": "browser",
  "default browser": "browser",
  "google chrome": "chrome",
  "microsoft edge": "edge",
  "microsoft word": "word",
  "microsoft excel": "excel",
  "microsoft teams": "teams",
  "visual studio code": "vscode",
  "vs code": "vscode",
  finder: "files",
  "file explorer": "files",
  "system settings": "settings",
  "system preferences": "settings",
  "photo booth": "camera",
  "apple music": "music",
};
// "Chrome", "Google Chrome.app" and "Safari" mean listed programs.
function appName(text) {
  const name = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\.app$/, "");
  return Object.hasOwn(aliases, name) ? aliases[name] : name;
}
// Keep the initial instructions and first-call correction in sync.
const openHint =
  "Use open only for listed app and folder names. It cannot search. For an unlisted app, use a clearly identified icon on the current screen or explain the limitation. Never substitute a different app. For a website, open browser, press primary+l, type its address and press enter.";
const shortcutHint =
  "Use press for one key or chord such as down, enter, primary+l or primary+c. Modifiers (primary for Cmd or Ctrl, ctrl, alt, shift, meta) cannot be pressed alone.";

// Every desktop driver accepts these chords.
const chordPattern =
  "(?:(?:primary|ctrl|alt|shift|meta)\\s*\\+\\s*){0,4}(?:[a-z0-9,./=[\\]-]|space|enter|tab|escape|backspace|delete|home|end|left|right|up|down|pageup|pagedown)";
const chordOnly = new RegExp("^" + chordPattern + "$", "i");
// Models and people spell the same keys many ways. Map every alias onto a
// canonical chord the drivers and chordPattern already accept.
const aliasKeys = {
  control: "ctrl",
  ctl: "ctrl",
  cmd: "primary",
  command: "primary",
  win: "meta",
  windows: "meta",
  super: "meta",
  os: "meta",
  gui: "meta",
  option: "alt",
  opt: "alt",
  return: "enter",
  cr: "enter",
  esc: "escape",
  del: "delete",
  bs: "backspace",
  spacebar: "space",
  "space bar": "space",
  arrowup: "up",
  arrow_up: "up",
  "arrow up": "up",
  arrowdown: "down",
  arrow_down: "down",
  "arrow down": "down",
  arrowleft: "left",
  arrow_left: "left",
  "arrow left": "left",
  arrowright: "right",
  arrow_right: "right",
  "arrow right": "right",
  pgup: "pageup",
  page_up: "pageup",
  "page up": "pageup",
  prior: "pageup",
  pgdn: "pagedown",
  page_down: "pagedown",
  "page down": "pagedown",
  next: "pagedown",
  equal: "=",
  equals: "=",
  minus: "-",
  dash: "-",
  hyphen: "-",
  comma: ",",
  period: ".",
  dot: ".",
  slash: "/",
  forwardslash: "/",
  bracketleft: "[",
  leftbracket: "[",
  bracketright: "]",
  rightbracket: "]",
};
// Empty components stay in the result so chordOnly and the drivers reject
// "+delete", "ctrl++a" and "ctrl+enter+" instead of dropping them. A literal
// plus stays unsupported: unshifted "=" types "=" on a US layout.
function normalizeShortcut(value) {
  return value
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\s*\+\s*/g, "+")
    .split("+")
    .map((part) => (Object.hasOwn(aliasKeys, part) ? aliasKeys[part] : part))
    .join("+");
}

// Workflows also accept these prefixes but their values are case-sensitive.
function withoutCommandPrefix(input) {
  return input
    .replace(/^(?:hey,?\s+)?open\s*sky,?\s+/i, "")
    .replace(/^(?:please,?\s+)?(?:can|could)\s+you\s+/i, "")
    .replace(/^please,?\s+/i, "");
}
function spoken(input) {
  const text = withoutTrailingPunctuation(input.trim().toLowerCase())
    .trim()
    .replace(/\s+/g, " ");
  return withoutCommandPrefix(text).replace(/,? please$/, "");
}
function cleanTranscript(input, language) {
  const line = input.trim();
  // A literal period can be the key in an otherwise complete shortcut.
  if (/[+\s]\.$/.test(line)) {
    const step = local(line, language);
    if (step?.action === "press" && step.text.endsWith(".")) return line;
  }
  const cleaned = line.replace(/[.!?。]+$/u, "").trimEnd();
  // Dropping the entire input in "run workflow note with ..." would
  // turn the argument marker into part of a different name, "note-with".
  if (
    /\swith$/i.test(cleaned) &&
    /^run\s+workflow\s+/i.test(withoutCommandPrefix(cleaned))
  )
    return line;
  return cleaned;
}
const chineseCommands = (language = "auto") =>
  ["auto", "zh", "zh-Hans", "zh-Hant"].includes(language);
const arrows = { 左: "left", 右: "right", 上: "up", 下: "down" };

function local(input, language, platform = process.platform) {
  const typed = /^type ([\s\S]+)$/i.exec(input.trimStart());
  if (typed && typed[1].trim()) return { action: "type", text: typed[1] };
  const label = /^label ([\s\S]+)$/i.exec(input.trim());
  if (label) return { action: "label", text: label[1], x: 500, y: 400 };
  if (chineseCommands(language)) {
    if (
      /^(?:打开|打開|开启|開啟) *(?:Google +)?Chrome[。！.!]?$/i.test(
        input.trim(),
      )
    )
      return { action: "open", text: "chrome" };
    const arrow = /^按下?向([左右上下])[键鍵][。！.!]?$/.exec(input.trim());
    if (arrow) return { action: "press", text: arrows[arrow[1]] };
  }
  const text = spoken(input);
  // "Open up Safari", "open the calculator app" and "open my pictures folder".
  const open =
    /^open (?:up )?(?:(?:my|the) )?([a-z0-9][a-z0-9 ._-]*?)(?: (app|folder))?$/.exec(
      text,
    );
  if (open) {
    const name = appName(open[1]);
    const kind = open[2];
    if (
      (kind !== "app" && folders.includes(name)) ||
      (kind !== "folder" &&
        (Object.hasOwn(programs, name) ||
          (platform === "win32" && windowsApps.includes(name))))
    )
      return { action: "open", text: name };
    if (kind !== "folder" && platform === "win32") {
      const installed = findWindowsApp(open[1]);
      if (installed) return { action: "open", text: installed.name };
    }
  }
  if (platform === "win32") {
    if (/^(?:open (?:a )?)?new tab$/.test(text)) return { action: "new_tab" };
    if (/^close (?:(?:the|this|current) |the current )?tab$/.test(text))
      return { action: "close_tab" };
    const closeTab =
      /^close (?:(?:the|this) )?(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|last|[1-9]|1st|2nd|3rd|[4-9]th) tab$/.exec(
        text,
      ) || /^close tab ([1-9])$/.exec(text);
    if (closeTab) return { action: "close_tab", text: closeTab[1] };
    if (/^(?:reload|refresh)(?:(?: (?:the|this))? page)?$/.test(text))
      return { action: "page_action", text: "reload" };
    const winAction =
      /^(minimi[sz]e|maximi[sz]e|restore)(?: (?:(?:the|this|current|active|my) )?(.+?))?(?: (?:app|application|window))?$/.exec(
        text,
      );
    if (winAction) {
      const kind = winAction[1]
        .replace("minimise", "minimize")
        .replace("maximise", "maximize");
      const rawTarget = (winAction[2] || "").trim();
      if (
        !rawTarget ||
        /^(?:the|this|current|active|it|that|window)$/.test(rawTarget)
      )
        return { action: "window_action", text: kind };
      const mapped = appName(rawTarget);
      if (
        !/^(?:all|everything|tab|page|opensky|electron)$/.test(mapped) &&
        (appNames.includes(mapped) || findWindowsApp(rawTarget))
      ) {
        const installed = findWindowsApp(rawTarget);
        return {
          action: "window_action",
          text: kind,
          target: installed ? installed.name : mapped,
        };
      }
    }
  }
  // A spoken correction replaces only a complete scroll direction.
  const correction =
    /^scroll (?:up|down)[,.]? (?:no|sorry|actually|i mean)[,.]? (?:scroll )?(up|down)$/.exec(
      text,
    );
  if (correction) return shortcut("scroll " + correction[1], platform);
  const step = shortcut(text, platform);
  if (step) return step;
  if (platform === "win32") {
    const close =
      /^(?:close|quit|exit) (?:(?:my|the) )?([a-z0-9][a-z0-9 ._-]*?)(?: (?:app|application))?$/.exec(
        text,
      );
    if (close) {
      const raw = close[1].trim();
      const name = appName(raw);
      if (
        !/^(?:it|this|that|tab|window|app|program|page|all|everything|opensky|electron|explorer)$/.test(
          name,
        ) &&
        (appNames.includes(name) || findWindowsApp(raw))
      ) {
        const installed = findWindowsApp(raw);
        return { action: "close", text: installed ? installed.name : name };
      }
    }
  }
  // Keep punctuation keys (press primary+.) intact and accept key aliases.
  // Normalize and validate each candidate in order: the raw text, then
  // prefixes stripped with the literal period kept, then the spoken form.
  // An invalid candidate falls through, so negations and added actions that
  // merely contain "press ..." stay rejected.
  const key = /^press ([\s\S]+)$/i;
  const spaced = input.trim().replace(/\s+/g, " ");
  for (const candidate of [input.trim(), withoutCommandPrefix(spaced), text]) {
    const chord = key.exec(candidate);
    if (!chord) continue;
    // Speech often omits the plus signs. Only split leading modifiers,
    // leaving names like "page down" and the model's grammar intact.
    let press = normalizeShortcut(chord[1]);
    if (!press.includes("+") && press.includes(" ")) {
      const words = press.split(" ");
      const modifiers = [];
      while (modifiers.length < 4 && words.length > 1) {
        const key = normalizeShortcut(words[0]);
        if (!/^(primary|ctrl|alt|shift|meta)$/.test(key)) break;
        modifiers.push(key);
        words.shift();
      }
      press = [...modifiers, normalizeShortcut(words.join(" "))].join("+");
    }
    if (chordOnly.test(press)) return { action: "press", text: press };
  }
  if (text === "click") return { action: "click" };
  const record = /^record (\d+)(?: seconds?)?$/.exec(text);
  if (record) return { action: "record", seconds: +record[1] };
  return quickCommand(input, language);
}

// Exact navigation commands can run locally after a short pause.
function navigation(step) {
  return (
    step?.action === "scroll" ||
    step?.action === "open" ||
    step?.action === "new_tab" ||
    (step?.action === "press" &&
      /^(?:primary\+[0-9tfl=-]|ctrl\+(?:shift\+)?tab|pageup|pagedown|left|right|up|down)$/.test(
        step.text,
      ))
  );
}

// Resolve a short follow-up only after a successful local scroll. Never infer
// clicks, target coordinates, or a direction from a model's previous actions.
class LocalCommands {
  constructor(now = () => performance.now()) {
    this.now = now;
  }
  reset() {
    this.previous = null;
  }
  match(input, language) {
    const step = this.peek(input, language);
    this.reset();
    return step;
  }
  // The same answer, without using up the follow-up.
  peek(input, language = "auto") {
    const { previous } = this;
    if (
      previous &&
      this.now() - previous.at < 15000 &&
      (/^(?:a little more|a bit more|scroll a little more|a tiny bit more|just a little more)$/.test(
        spoken(input),
      ) ||
        (chineseCommands(language) &&
          /^(?:再滚动一点|再滾動一點|再捲動一點)[。！？.!?]?$/.test(
            input.trim(),
          )))
    )
      return {
        action: "scroll",
        dy:
          previous.direction *
          (spoken(input) === "a tiny bit more" ? 100 : 200),
      };
    return local(input, language);
  }
  completed(step) {
    if (step.action === "scroll" && step.dy)
      this.previous = { at: this.now(), direction: Math.sign(step.dy) };
  }
}
const actions = [
  "open",
  "move",
  "click",
  "double_click",
  "right_click",
  "scroll",
  "press",
  "type",
  "label",
  "box",
  "line",
  "copy_region",
  "record",
  "wait",
];
const { effects } = require("./controls/cost");
const number = { type: "number", minimum: 0, maximum: 1000 };
const maxSteps = 8;
const tool = {
  type: "function",
  name: "desktop",
  description: `Perform 1–${maxSteps} ordered actions per call, including waits. All positions and dimensions use 0 to 1000 on each axis. For copy_region give x, y, w and h of the requested image. To copy text, use the app's Copy command. Inspect the new screen before the next batch.`,
  parameters: {
    type: "object",
    required: ["steps"],
    properties: {
      steps: {
        type: "array",
        minItems: 1,
        maxItems: maxSteps,
        items: {
          type: "object",
          required: ["action", "effect"],
          properties: {
            action: { type: "string", enum: actions },
            x: number,
            y: number,
            w: number,
            h: number,
            text: {
              type: "string",
              description:
                "Literal typing, label, shortcut or app name: " +
                appNames.join(", "),
            },
            dy: {
              type: "integer",
              minimum: -3000,
              maximum: 3000,
              description:
                "Scroll by an integer from -3000 to 3000. Positive scrolls down. In a small list, use less than its height so nothing is skipped.",
            },
            seconds: {
              type: "number",
              description: "Recording length, 1–15 seconds",
            },
            effect: {
              type: "string",
              enum: effects,
              description:
                "What this step itself causes. pay: buys, books or orders. delete: removes anything. send: sends, posts, publishes or shares. move: moves or renames files. run: runs a command. agree: accepts terms, installs or grants access. Otherwise none. Opensky asks the person first.",
            },
          },
        },
      },
    },
  },
};
// Only these validation errors may request a new plan before dispatch. The hint
// tells the model what to change. A reference to a control, a view boundary or a
// driver failure must never request another click.
class InvalidPlan extends Error {
  constructor(message, hint) {
    super(message);
    this.hint = hint;
  }
}
class InvalidPosition extends InvalidPlan {
  constructor(message) {
    super(
      message,
      "Give x and y from 0 to 1000 on the latest image. For copy_region give x, y, w and h of the requested image. To copy text, use the app's Copy command. If the target is unclear, ask the user.",
    );
  }
}
class InvalidStepCount extends InvalidPlan {}
class InvalidEffect extends InvalidPlan {
  constructor(message) {
    super(
      message,
      "Give every step an effect from the list, also a label or a box. Use none if it causes nothing.",
    );
  }
}
class UnsupportedCommand extends InvalidPlan {}

// Each call needs its own picture. If several come at once, the first one runs,
// and the AI hears this about the others.
const oneAtATime =
  "Not sent. Send one call at a time and inspect the new screen before the next one.";

// The same actions in nearly the same places.
const repeats = (before, now) =>
  before.length === now.length &&
  now.every((step, i) => {
    const old = before[i];
    return (
      step.action === old.action &&
      step.ref === old.ref &&
      step.text === old.text &&
      step.dy === old.dy &&
      Math.abs((step.x ?? 0) - (old.x ?? 0)) <= 25 &&
      Math.abs((step.y ?? 0) - (old.y ?? 0)) <= 25
    );
  });

// Only a client with the person's permission and a one-use observation can
// resolve a reference. Raw references must never reach the input executor.
const supportsReferences = (client) =>
  client?.controlRefs === true &&
  typeof client.observe === "function" &&
  typeof client.bind === "function";
const usesReference = (s) =>
  s?.action === "click_control" || (s != null && Object.hasOwn(s, "ref"));
function referenceStep(steps) {
  // A misplaced reference isn't an ordinary batch-size mistake. It must
  // never trigger the provider's automatic correction of malformed lists.
  if (usesReference(steps)) throw Error("Unsupported action");
  if (!Array.isArray(steps) || !steps.some(usesReference)) return null;
  const [step] = steps;
  if (
    steps.length !== 1 ||
    step?.action !== "click_control" ||
    typeof step.ref !== "string" ||
    !/^c[0-9a-f]{12}-[1-9][0-9]?$/.test(step.ref) ||
    !effects.includes(step.effect) ||
    Object.keys(step).some((k) => !["action", "ref", "effect"].includes(k))
  )
    throw Error("Unsupported action");
  return step;
}
function modelSteps(steps, client, binding) {
  if (!referenceStep(steps)) return validateModel(steps);
  if (!supportsReferences(client) || typeof binding !== "function")
    throw Error("Unsupported action");
  return steps;
}
function modelTool(client, zoomInstructions = "") {
  const refs = supportsReferences(client);
  const winApps = process.platform === "win32";
  if (!refs && !zoomInstructions && !winApps) return tool;
  const { steps } = tool.parameters.properties;
  const { action, text } = steps.items.properties;
  const nextActions = [...action.enum];
  if (winApps) {
    for (const extra of [
      "close",
      "new_tab",
      "close_tab",
      "window_action",
      "page_action",
    ])
      if (!nextActions.includes(extra)) nextActions.push(extra);
  }
  const properties = {
    ...steps.items.properties,
    ...(winApps
      ? {
          text: {
            ...text,
            description:
              text.description +
              ", or any installed Windows Start Menu or Microsoft Store app name (also for close)",
          },
          target: {
            type: "string",
            description:
              "Optional app name for window_action (minimize, maximize, or restore a specific running app window).",
          },
        }
      : {}),
    action: { ...action, enum: nextActions },
  };
  if (zoomInstructions) properties.action.enum.push("zoom");
  if (refs) {
    properties.action.enum.push("click_control");
    properties.ref = {
      type: "string",
      description:
        "Only for click_control. Copy the exact ref from the latest full view. Use that step alone with effect and no coordinates.",
    };
  }
  return {
    ...tool,
    description: tool.description + zoomInstructions,
    parameters: {
      ...tool.parameters,
      properties: {
        steps: { ...steps, items: { ...steps.items, properties } },
      },
    },
  };
}
function validate(steps) {
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps)
    throw new InvalidStepCount(`Expected 1–${maxSteps} actions`);
  for (const s of steps) {
    if (usesReference(s)) throw Error("Unsupported action");
    const allowWinAction =
      process.platform === "win32" &&
      [
        "close",
        "new_tab",
        "close_tab",
        "window_action",
        "page_action",
      ].includes(s?.action);
    if (!s || (!actions.includes(s.action) && !allowWinAction))
      throw new InvalidPlan(
        "Unsupported action",
        "Use only the actions that the tool lists.",
      );
    const { action: a, x, y, w, h } = s;
    if (
      [
        "open",
        "close",
        "window_action",
        "page_action",
        "type",
        "press",
        "label",
      ].includes(a) &&
      (typeof s.text !== "string" || !s.text || s.text.length > 5000)
    )
      throw new InvalidPlan(
        "Invalid text",
        "open, type, press and label need text, up to 5000 characters.",
      );
    if (a === "window_action") {
      s.text = s.text.trim().toLowerCase();
      if (!["minimize", "maximize", "restore"].includes(s.text))
        throw new InvalidPlan(
          "Unsupported action",
          "Use minimize, maximize, or restore for window_action.",
        );
      if (s.target !== undefined) {
        if (!isValidQuery(s.target))
          throw new InvalidPlan(
            "Invalid target",
            "Pass a valid running app name as target for window_action.",
          );
        s.target = s.target.trim();
      }
    }
    if (a === "page_action") {
      s.text = s.text.trim().toLowerCase();
      if (!["back", "forward", "reload"].includes(s.text))
        throw new InvalidPlan(
          "Unsupported action",
          "Use back, forward, or reload for page_action.",
        );
    }
    if (a === "close") {
      if (!isValidQuery(s.text))
        throw new UnsupportedCommand("Unsupported app", openHint);
      s.text = s.text.trim();
    }
    if (a === "open") {
      const name = appName(s.text);
      if (appNames.includes(name)) s.text = name;
      else if (process.platform === "win32") {
        const installed = findWindowsApp(s.text);
        if (!installed)
          throw new UnsupportedCommand("Unsupported app", openHint);
        s.text = installed.name;
      } else throw new UnsupportedCommand("Unsupported app", openHint);
    }
    if (a === "press") {
      s.text = normalizeShortcut(s.text);
      if (!chordOnly.test(s.text))
        throw new UnsupportedCommand("Unsupported shortcut", shortcutHint);
    }
    if (a === "scroll" && (!Number.isInteger(s.dy) || Math.abs(s.dy) > 3000))
      throw new InvalidPlan(
        "Invalid scroll amount",
        "Give dy as a whole number from -3000 to 3000.",
      );
    if (
      a === "record" &&
      (!Number.isInteger(s.seconds) || s.seconds < 1 || s.seconds > 15)
    )
      throw new InvalidPlan(
        "Record 1–15 seconds",
        "Give seconds as a whole number.",
      );
    if (
      ["move", "label", "line", "box", "copy_region"].includes(a) ||
      x != null ||
      y != null
    ) {
      if (![x, y].every((n) => Number.isFinite(n) && n >= 0 && n <= 1000))
        throw new InvalidPosition("Invalid position");
    }
    if (
      ["box", "line", "copy_region"].includes(a) &&
      (![w, h].every((n) => Number.isFinite(n) && n > 0) ||
        x + w > 1000 ||
        y + h > 1000)
    ) {
      if (a === "copy_region" && (w == null || h == null))
        throw new InvalidPosition("Invalid region");
      throw new InvalidPlan(
        "Invalid region",
        "Give x, y, w and h from 0 to 1000, with w and h above 0 and the whole region inside the image.",
      );
    }
  }
  return steps;
}
// Only model tool calls must declare an effect. Opensky's own commands
// are checked locally without a model supplying their consequences.
function validateModel(steps) {
  validate(steps);
  if (steps.some((step) => !effects.includes(step.effect)))
    throw new InvalidEffect("The model sent an invalid response.");
  return steps;
}
module.exports = {
  chineseCommands,
  cleanTranscript,
  spoken,
  withoutCommandPrefix,
  local,
  navigation,
  normalizeShortcut,
  LocalCommands,
  programs,
  folders,
  InvalidPlan,
  InvalidPosition,
  InvalidStepCount,
  InvalidEffect,
  UnsupportedCommand,
  oneAtATime,
  openHint,
  shortcutHint,
  supportsReferences,
  usesReference,
  repeats,
  referenceStep,
  modelSteps,
  modelTool,
  validate,
  validateModel,
  tool,
  maxSteps,
};
