const { spawn, execFile } = require("node:child_process");
const { once } = require("node:events");
const { readdirSync, statSync, realpathSync } = require("node:fs");
const { win32: path } = require("node:path");

const office = (exe) => [
  "Microsoft Office/root/Office16/" + exe,
  "Microsoft Office/Office16/" + exe,
];
const chrome = "Google/Chrome/Application/chrome.exe";
const apps = {
  chrome: { label: "Google Chrome", paths: [chrome], user: chrome },
  edge: {
    label: "Microsoft Edge",
    paths: ["Microsoft/Edge/Application/msedge.exe"],
  },
  word: { label: "Word", paths: office("WINWORD.EXE") },
  excel: { label: "Excel", paths: office("EXCEL.EXE") },
  vscode: {
    label: "VS Code",
    paths: ["Microsoft VS Code/Code.exe"],
    user: "Programs/Microsoft VS Code/Code.exe",
  },
  whatsapp: {
    label: "WhatsApp",
    id: "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App",
  },
  teams: { label: "Teams", id: "MSTeams_8wekyb3d8bbwe!MSTeams" },
};
const windowsApps = Object.freeze(Object.keys(apps));

function isFile(file) {
  try {
    // Do not follow an install directory or executable redirected elsewhere.
    return (
      statSync(file).isFile() &&
      realpathSync.native(file).toLowerCase() === file.toLowerCase()
    );
  } catch {
    return false;
  }
}

let getPackages;
function registered(family) {
  // A size query checks registration for this user without listing their apps.
  getPackages ??= require("koffi")
    .load("kernel32.dll")
    .func(
      "int GetPackagesByPackageFamily(const char16_t *, void *, void *, void *, void *)",
    );
  const count = Buffer.alloc(4);
  const result = getPackages(family, count, null, Buffer.alloc(4), null);
  return result === 122 && count.readUInt32LE() > 0; // ERROR_INSUFFICIENT_BUFFER
}

// No PATH search. Only fixed locations or an exact packaged app ID can launch.
async function openWindowsApp(
  name,
  {
    env = process.env,
    exists = isFile,
    installed = registered,
    run = spawn,
  } = {},
) {
  if (!windowsApps.includes(name)) throw Error("Unsupported app");
  const app = apps[name];
  const candidates = [];
  const add = (root, relative) => {
    if (/^[a-z]:[\\/]/i.test(root) && !root.split(/[\\/]/).includes(".."))
      candidates.push(path.join(root, relative));
  };
  const args = [];
  if (app.id) {
    try {
      if (installed(app.id.split("!")[0])) add(env.SystemRoot, "explorer.exe");
    } catch {
      throw Error("Could not check whether " + app.label + " is installed.");
    }
    args.push("shell:AppsFolder\\" + app.id);
  } else {
    for (const root of new Set([
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
    ]))
      for (const relative of app.paths) add(root, relative);
    if (app.user) add(env.LOCALAPPDATA, app.user);
  }
  const file = candidates.find(exists);
  if (!file)
    throw Error(
      app.label + " was not found in a standard Windows installation.",
    );
  try {
    const child = run(file, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
    // Store apps use Explorer to launch. It isn't the app that should get input.
    if (!app.id) return path.basename(file);
  } catch {
    // A spawn error can contain the user's full installation path.
    throw Error("Could not open " + app.label + ".");
  }
}

const appIdPattern = /^[A-Za-z0-9._-]+![A-Za-z0-9._-]+$/;
const skipShortcutPattern =
  /^(?:uninstall|remove|install additional)\b|\b(?:uninstall|release notes|readme|license|error reporter|updater|reset preferences|share config|module docs|online documentation|manuals?|website)\b|\shelp$/i;
const editionSuffixPattern =
  /\s*(?:\(\s*(?:classic|new|x64|x86|64-bit|32-bit)\s*\)|\b\d+(?:\.\d+)+)\s*$/i;
const forbiddenQueryPattern = /[\\/:*?"<>|\u0000-\u001f]|\.\./;
const reservedNames = new Set(["__proto__", "constructor", "prototype"]);
const genericPrefixWords = new Set([
  "app",
  "apps",
  "file",
  "files",
  "folder",
  "folders",
  "game",
  "games",
  "menu",
  "page",
  "program",
  "site",
  "system",
  "tool",
  "tools",
  "web",
  "window",
]);

function isValidQuery(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  return (
    trimmed.length > 0 &&
    trimmed.length <= 80 &&
    !forbiddenQueryPattern.test(trimmed) &&
    !reservedNames.has(trimmed.toLowerCase())
  );
}

const spaceName = (text) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const collapseName = (text) =>
  text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
const baseEditionName = (text) => {
  let out = text.trim();
  for (let i = 0; i < 2; i++) {
    const next = out.replace(editionSuffixPattern, "").trim();
    if (next === out || !next) break;
    out = next;
  }
  return spaceName(out);
};

let shortcutCache = { at: 0, entries: [], key: "" };
let packagedCache = [];
let packagedLoading = null;

function startMenuRoots(env = process.env) {
  const roots = [];
  for (const base of [env.APPDATA, env.ProgramData]) {
    if (
      typeof base === "string" &&
      /^[a-z]:[\\/]/i.test(base) &&
      !base.split(/[\\/]/).includes("..")
    )
      roots.push(
        path.join(base, "Microsoft", "Windows", "Start Menu", "Programs"),
      );
  }
  return [...new Set(roots)];
}

function scanStartMenu(env = process.env, now = Date.now()) {
  const roots = startMenuRoots(env);
  const key = roots.join("\n").toLowerCase();
  if (
    shortcutCache.key === key &&
    shortcutCache.entries.length > 0 &&
    now - shortcutCache.at < 60_000
  )
    return shortcutCache.entries;
  const entries = [];
  const walk = (dir, root, depth) => {
    if (depth > 6 || entries.length >= 2000) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      if (entries.length >= 2000 || item.isSymbolicLink()) continue;
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full, root, depth + 1);
      else if (item.isFile() && item.name.toLowerCase().endsWith(".lnk")) {
        const name = item.name.slice(0, -4).trim();
        if (name) entries.push({ name, file: full, root, kind: "shortcut" });
      }
    }
  };
  for (const root of roots) walk(root, root, 0);
  shortcutCache = { at: now, entries, key };
  return entries;
}

function loadPackagedApps({ run = execFile } = {}) {
  if (process.platform !== "win32") return Promise.resolve([]);
  if (packagedLoading) return packagedLoading;
  packagedLoading = new Promise((resolve) => {
    run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-StartApps | Where-Object { $_.AppID -like '*!*' } | Select-Object Name, AppID | ConvertTo-Json -Compress",
      ],
      { windowsHide: true, timeout: 8000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        packagedLoading = null;
        if (error || !stdout) return resolve(packagedCache);
        try {
          const parsed = JSON.parse(stdout);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          packagedCache = list
            .filter(
              (item) =>
                item &&
                typeof item.Name === "string" &&
                item.Name.trim() &&
                typeof item.AppID === "string" &&
                appIdPattern.test(item.AppID),
            )
            .map((item) => ({
              name: item.Name.trim(),
              id: item.AppID,
              kind: "packaged",
            }));
        } catch {
          // Keep any previously loaded list.
        }
        resolve(packagedCache);
      },
    );
  });
  return packagedLoading;
}

function listInstalledWindowsApps({ env = process.env, entries } = {}) {
  const shortcuts = entries ?? scanStartMenu(env);
  if (entries) return shortcuts;
  const seen = new Set(shortcuts.map((e) => spaceName(e.name)));
  return [
    ...shortcuts,
    ...packagedCache.filter((e) => !seen.has(spaceName(e.name))),
  ];
}

function findWindowsApp(query, options = {}) {
  if (!isValidQuery(query)) return null;
  let cleaned = spaceName(query);
  const stripped = cleaned
    .replace(/^(?:the|my) /, "")
    .replace(/ (?:app|application)$/, "")
    .trim();
  if (stripped) cleaned = stripped;
  const qSpace = cleaned;
  const qCollapse = collapseName(cleaned);
  if (!qSpace || !qCollapse) return null;
  const allowJunk = /^(?:uninstall|remove|reset)\b/i.test(qSpace);
  const candidates = listInstalledWindowsApps(options).filter(
    (entry) => allowJunk || !skipShortcutPattern.test(entry.name),
  );
  // 1. Exact normalized match with spacing.
  const exactSpace = candidates.find((e) => spaceName(e.name) === qSpace);
  if (exactSpace) return exactSpace;
  // 2. Exact match ignoring punctuation and spaces (e.g. "Anti-Gravity").
  const exactCollapse = candidates.find(
    (e) => collapseName(e.name) === qCollapse,
  );
  if (exactCollapse) return exactCollapse;
  // 3. Exact match after stripping version/edition suffixes (e.g. "PyCharm").
  const editionMatches = candidates.filter(
    (e) => baseEditionName(e.name) === qSpace,
  );
  if (editionMatches.length === 1) return editionMatches[0];
  // 4. Unambiguous word-prefix match (e.g. "VLC" -> "VLC media player").
  if (qSpace.length >= 3 && !genericPrefixWords.has(qSpace)) {
    const prefixMatches = candidates.filter((e) => {
      const name = spaceName(e.name);
      return (
        name.startsWith(qSpace + " ") || collapseName(e.name) === qCollapse
      );
    });
    if (prefixMatches.length === 1) return prefixMatches[0];
    if (prefixMatches.length > 1) {
      const sorted = [...prefixMatches].sort(
        (a, b) => spaceName(a.name).length - spaceName(b.name).length,
      );
      const shortest = spaceName(sorted[0].name);
      if (
        sorted
          .slice(1)
          .every((e) => spaceName(e.name).startsWith(shortest + " "))
      )
        return sorted[0];
    }
  }
  return null;
}

async function openInstalledWindowsApp(
  query,
  {
    env = process.env,
    exists = isFile,
    run = spawn,
    openPath,
    find = (name) => findWindowsApp(name, { env }),
  } = {},
) {
  const entry = find(query);
  if (!entry) throw Error("Unsupported app");
  if (entry.kind === "packaged") {
    if (!appIdPattern.test(entry.id)) throw Error("Unsupported app");
    const explorer =
      typeof env.SystemRoot === "string" &&
      /^[a-z]:[\\/]/i.test(env.SystemRoot) &&
      !env.SystemRoot.split(/[\\/]/).includes("..")
        ? path.join(env.SystemRoot, "explorer.exe")
        : null;
    if (!explorer || !exists(explorer))
      throw Error(entry.name + " could not be opened.");
    try {
      const child = run(explorer, ["shell:AppsFolder\\" + entry.id], {
        detached: true,
        stdio: "ignore",
        shell: false,
      });
      await once(child, "spawn");
      child.unref();
      return;
    } catch {
      throw Error("Could not open " + entry.name + ".");
    }
  }
  const rootPrefix = entry.root.toLowerCase() + "\\";
  if (
    !entry.file.toLowerCase().startsWith(rootPrefix) ||
    !entry.file.toLowerCase().endsWith(".lnk") ||
    !exists(entry.file)
  )
    throw Error(entry.name + " was not found in the Start Menu.");
  if (typeof openPath !== "function")
    throw Error("Could not open " + entry.name + ".");
  const failure = await openPath(entry.file);
  if (failure) throw Error("Could not open " + entry.name + ".");
}

module.exports = {
  windowsApps,
  openWindowsApp,
  findWindowsApp,
  openInstalledWindowsApp,
  loadPackagedApps,
  listInstalledWindowsApps,
};
