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
    .replace(/ (?:app|application|browser)$/, "")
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

const protectedProcesses = new Set([
  "opensky",
  "electron",
  "explorer",
  "dwm",
  "csrss",
  "lsass",
  "winlogon",
  "services",
  "smss",
  "svchost",
  "system",
  "registry",
]);
const processAliases = {
  chrome: ["chrome"],
  browser: ["chrome", "msedge", "brave", "firefox"],
  edge: ["msedge"],
  brave: ["brave"],
  word: ["winword"],
  excel: ["excel"],
  vscode: ["code"],
  notepad: ["notepad"],
  notes: ["notepad"],
  calculator: ["calculatorapp", "calc"],
  paint: ["mspaint"],
  terminal: ["windowsterminal"],
  settings: ["systemsettings"],
  whatsapp: ["whatsapp.root", "whatsapp"],
  teams: ["ms-teams", "teams"],
};
const cleanWindowTitle = (title) =>
  String(title || "")
    .replace(/^\(\d+\+?\)\s*/, "")
    .trim();

function listRunningWindowsNative() {
  const api = windowApi();
  const list = [];
  const seen = new Set();
  const procNames = new Map();
  const getProcName = (pid) => {
    if (procNames.has(pid)) return procNames.get(pid);
    let name = "";
    const handle = api.OpenProcess(0x1000, 0, pid); // PROCESS_QUERY_LIMITED_INFORMATION
    if (handle) {
      try {
        const buf = Buffer.alloc(1024);
        const size = [512];
        if (api.QueryFullProcessImageNameW(handle, 0, buf, size)) {
          const full = buf.toString("utf16le", 0, size[0] * 2);
          name = full
            .split("\\")
            .at(-1)
            .replace(/\.exe$/i, "");
        }
      } finally {
        api.CloseHandle(handle);
      }
    }
    procNames.set(pid, name);
    return name;
  };
  const cbType = api.enumCallbackType;
  const cb = api.koffi.register((hwnd) => {
    if (!api.IsWindowVisible(hwnd)) return 1;
    // Skip hidden/cloaked UWP or virtual-desktop background windows.
    const cloaked = Buffer.alloc(4);
    if (
      api.DwmGetWindowAttribute(hwnd, 14, cloaked, 4) === 0 &&
      cloaked.readInt32LE(0) !== 0
    )
      return 1;
    // Skip floating tool windows without taskbar presence.
    const exStyle = api.GetWindowLongW(hwnd, -20);
    if ((exStyle & 0x80) !== 0 && (exStyle & 0x40000) === 0) return 1;
    const titleLen = api.GetWindowTextLengthW(hwnd);
    if (titleLen <= 0) return 1;
    const pid = [0];
    api.GetWindowThreadProcessId(hwnd, pid);
    if (!pid[0]) return 1;
    const handleNum = Number(api.koffi.address(hwnd));
    if (!handleNum || seen.has(handleNum)) return 1;
    const titleBuf = Buffer.alloc((titleLen + 1) * 2);
    const copied = api.GetWindowTextW(hwnd, titleBuf, titleLen + 1);
    const Title = copied > 0 ? titleBuf.toString("utf16le", 0, copied * 2) : "";
    const Name = getProcName(pid[0]);
    if (!Name) return 1;
    seen.add(handleNum);
    list.push({
      Id: pid[0],
      Handle: handleNum,
      Name,
      Title,
      Product: "",
    });
    return 1;
  }, api.koffi.pointer(cbType));
  try {
    api.EnumWindows(cb, 0);
  } finally {
    api.koffi.unregister(cb);
  }
  return list;
}

function listRunningWindows({ run } = {}) {
  if (process.platform !== "win32") return Promise.resolve([]);
  if (!run) {
    try {
      return Promise.resolve(listRunningWindowsNative());
    } catch {
      // Fall back to PowerShell only if Win32 enumeration unexpectedly fails.
    }
  }
  const exec = run ?? execFile;
  return new Promise((resolve) => {
    exec(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Get-Process | Where-Object { $_.MainWindowHandle -ne 0 } | ForEach-Object { [pscustomobject]@{ Id=$_.Id; Handle=$_.MainWindowHandle.ToInt64(); Name=$_.ProcessName; Title=$_.MainWindowTitle; Product=$_.MainModule.FileVersionInfo.ProductName } } | ConvertTo-Json -Compress",
      ],
      { windowsHide: true, timeout: 5000, maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        if (error || !stdout) return resolve([]);
        try {
          const parsed = JSON.parse(stdout);
          const list = Array.isArray(parsed) ? parsed : [parsed];
          resolve(
            list.filter(
              (item) =>
                item &&
                Number.isInteger(item.Id) &&
                item.Id > 0 &&
                typeof item.Name === "string" &&
                item.Name.trim(),
            ),
          );
        } catch {
          resolve([]);
        }
      },
    );
  });
}

function isWindowOpen(target) {
  if (process.platform !== "win32" || !target?.Handle) return false;
  try {
    const api = windowApi();
    const hwnd = api.koffi.as(BigInt(target.Handle), "void *");
    return !!api.IsWindow(hwnd) && !!api.IsWindowVisible(hwnd);
  } catch {
    return false;
  }
}

// Compute standard Windows caption button centers in physical pixels.
function titleBarButtonPoint(rect, kind = "close", dpi = 96) {
  const scale = (Number.isFinite(dpi) && dpi > 0 ? dpi : 96) / 96;
  const fromRight = { close: 23, maximize: 69, restore: 69, minimize: 115 }[
    kind
  ];
  if (!fromRight) return null;
  return {
    x: rect.right - Math.round(fromRight * scale),
    y: rect.top + Math.round(16 * scale),
  };
}
function closeButtonPoint(rect, dpi = 96) {
  return titleBarButtonPoint(rect, "close", dpi);
}

// Prefer an exact UI Automation title-bar button in the top-right strip.
const titleBarPatterns = {
  close: /^(?:close|close window)$/i,
  minimize: /^minimize$/i,
  maximize: /^maximize$/i,
  restore: /^(?:restore|restore down)$/i,
};
function findTitleBarButtonPoint(controls, rect, kind = "close", dpi = 96) {
  const pattern = titleBarPatterns[kind];
  if (!pattern || !Array.isArray(controls) || !rect) return null;
  const scale = (Number.isFinite(dpi) && dpi > 0 ? dpi : 96) / 96;
  const stripHeight = Math.round(80 * scale);
  const stripWidth = Math.round(280 * scale);
  const candidates = controls.filter((c) => {
    if (!c || c.role !== "button" || typeof c.name !== "string") return false;
    if (!pattern.test(c.name.trim())) return false;
    if (
      ![c.x, c.y, c.width, c.height].every(
        (n) => typeof n === "number" && Number.isFinite(n),
      ) ||
      c.width <= 0 ||
      c.height <= 0
    )
      return false;
    const cx = c.x + c.width / 2;
    const cy = c.y + c.height / 2;
    return (
      cx >= rect.right - stripWidth &&
      cx <= rect.right + 4 &&
      cy >= rect.top - 4 &&
      cy <= rect.top + stripHeight
    );
  });
  if (!candidates.length) return null;
  candidates.sort((a, b) => b.x + b.width - (a.x + a.width) || a.y - b.y);
  const best = candidates[0];
  return {
    x: Math.floor(best.x + best.width / 2),
    y: Math.floor(best.y + best.height / 2),
  };
}
function findCloseControlPoint(controls, rect, dpi = 96) {
  return findTitleBarButtonPoint(controls, rect, "close", dpi);
}

// Locate the active (selected) tab's Close (×) button in the foreground window.
function findActiveTabClosePoint({ run = execFile } = {}) {
  if (process.platform !== "win32") return Promise.resolve(null);
  return new Promise((resolve) => {
    run(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        "Add-Type -AssemblyName UIAutomationClient; Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public class FG { [DllImport(\"user32.dll\")] public static extern IntPtr GetForegroundWindow(); }'; $h = [FG]::GetForegroundWindow(); if ($h -eq [IntPtr]::Zero) { exit 0 }; $el = [System.Windows.Automation.AutomationElement]::FromHandle($h); $tc = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem); $tabs = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $tc); foreach ($t in $tabs) { $sel = $false; try { $p = $t.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern); $sel = $p.Current.IsSelected } catch {}; if (-not $sel) { continue }; $bc = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Button); $btns = $t.FindAll([System.Windows.Automation.TreeScope]::Descendants, $bc); foreach ($b in $btns) { if ($b.Current.Name -match 'close') { $r = $b.Current.BoundingRectangle; if ($r.Width -gt 0 -and $r.Height -gt 0) { [pscustomobject]@{ x=[int][Math]::Floor($r.X + $r.Width/2); y=[int][Math]::Floor($r.Y + $r.Height/2); name=$t.Current.Name } | ConvertTo-Json -Compress; exit 0 } } } }",
      ],
      { windowsHide: true, timeout: 4000, maxBuffer: 256 * 1024 },
      (error, stdout) => {
        if (error || !stdout?.trim()) return resolve(null);
        try {
          const parsed = JSON.parse(stdout.trim());
          if (
            parsed &&
            Number.isFinite(parsed.x) &&
            Number.isFinite(parsed.y) &&
            parsed.x > -10000 &&
            parsed.y > -10000
          )
            return resolve(parsed);
        } catch {
          // No valid button found.
        }
        resolve(null);
      },
    );
  });
}

function foregroundWindowInfo() {
  if (process.platform !== "win32") return null;
  try {
    const api = windowApi();
    const hwnd = api.GetForegroundWindow();
    if (!hwnd) return null;
    const pid = [0];
    api.GetWindowThreadProcessId(hwnd, pid);
    if (!pid[0]) return null;
    const rect = readWindowRect(api, hwnd);
    const dpi = api.GetDpiForWindow(hwnd) || 96;
    return {
      Id: pid[0],
      Handle: Number(api.koffi.address(hwnd)),
      rect,
      dpi,
      minimized: !!api.IsIconic(hwnd),
      maximized: !!api.IsZoomed(hwnd),
    };
  } catch {
    return null;
  }
}

async function waitForWindowStable(
  readRect,
  {
    timeoutMs = 2000,
    pollMs = 40,
    stableCount = 3,
    tolerance = 2,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  } = {},
) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  let stable = 0;
  while (Date.now() < deadline) {
    const rect = readRect();
    if (rect) {
      if (
        last &&
        Math.abs(rect.left - last.left) <= tolerance &&
        Math.abs(rect.top - last.top) <= tolerance &&
        Math.abs(rect.right - last.right) <= tolerance &&
        Math.abs(rect.bottom - last.bottom) <= tolerance
      ) {
        stable++;
        if (stable >= stableCount - 1) return rect;
      } else {
        stable = 0;
      }
      last = rect;
    }
    await sleep(pollMs);
  }
  return last;
}

let winApi;
function windowApi() {
  if (winApi) return winApi;
  const koffi = require("koffi");
  const user = koffi.load("user32.dll");
  const kernel = koffi.load("kernel32.dll");
  const dwm = koffi.load("dwmapi.dll");
  winApi = {
    koffi,
    IsIconic: user.func("int IsIconic(void *)"),
    IsZoomed: user.func("int IsZoomed(void *)"),
    IsWindow: user.func("int IsWindow(void *)"),
    IsWindowVisible: user.func("int IsWindowVisible(void *)"),
    GetWindowLongW: user.func("int32_t GetWindowLongW(void *, int)"),
    GetWindowTextLengthW: user.func("int GetWindowTextLengthW(void *)"),
    GetWindowTextW: user.func("int GetWindowTextW(void *, void *, int)"),
    enumCallbackType: koffi.proto(
      "int __stdcall EnumWindowsProc(void *, intptr_t)",
    ),
    EnumWindows: user.func("int EnumWindows(void *, intptr_t)"),
    OpenProcess: kernel.func("void *OpenProcess(uint32_t, int, uint32_t)"),
    CloseHandle: kernel.func("int CloseHandle(void *)"),
    QueryFullProcessImageNameW: kernel.func(
      "int QueryFullProcessImageNameW(void *, uint32_t, void *, _Inout_ uint32_t *)",
    ),
    ShowWindowAsync: user.func("int ShowWindowAsync(void *, int)"),
    BringWindowToTop: user.func("int BringWindowToTop(void *)"),
    SetWindowPos: user.func(
      "int SetWindowPos(void *, void *, int, int, int, int, uint32_t)",
    ),
    SetForegroundWindow: user.func("int SetForegroundWindow(void *)"),
    GetForegroundWindow: user.func("void *GetForegroundWindow()"),
    GetWindowThreadProcessId: user.func(
      "uint32_t GetWindowThreadProcessId(void *, _Out_ uint32_t *)",
    ),
    GetCurrentThreadId: kernel.func("uint32_t GetCurrentThreadId()"),
    AttachThreadInput: user.func(
      "int AttachThreadInput(uint32_t, uint32_t, int)",
    ),
    GetDpiForWindow: user.func("uint32_t GetDpiForWindow(void *)"),
    GetWindowRect: user.func("int GetWindowRect(void *, void *)"),
    DwmGetWindowAttribute: dwm.func(
      "int DwmGetWindowAttribute(void *, uint32_t, void *, uint32_t)",
    ),
  };
  return winApi;
}

function readWindowRect(api, hwnd) {
  const buf = Buffer.alloc(16);
  const hr = api.DwmGetWindowAttribute(hwnd, 9, buf, 16);
  if (hr !== 0 && !api.GetWindowRect(hwnd, buf)) return null;
  const rect = {
    left: buf.readInt32LE(0),
    top: buf.readInt32LE(4),
    right: buf.readInt32LE(8),
    bottom: buf.readInt32LE(12),
  };
  if (
    rect.left < -10000 ||
    rect.top < -10000 ||
    rect.right - rect.left < 60 ||
    rect.bottom - rect.top < 40
  )
    return null;
  return rect;
}

function isWindowForeground(target) {
  if (process.platform !== "win32" || !target?.Id) return false;
  try {
    const api = windowApi();
    const fg = api.GetForegroundWindow();
    if (!fg) return false;
    const pid = [0];
    api.GetWindowThreadProcessId(fg, pid);
    return pid[0] === target.Id;
  } catch {
    return false;
  }
}

function isWindowMinimized(target) {
  if (process.platform !== "win32" || !target?.Handle) return false;
  try {
    const api = windowApi();
    const hwnd = api.koffi.as(BigInt(target.Handle), "void *");
    return !!api.IsWindow(hwnd) && !!api.IsIconic(hwnd);
  } catch {
    return false;
  }
}

async function focusWindowsWindow(target) {
  if (process.platform !== "win32" || !target?.Handle) return null;
  const api = windowApi();
  const hwnd = api.koffi.as(BigInt(target.Handle), "void *");
  if (!api.IsWindow(hwnd)) return null;
  const wasMinimized = !!api.IsIconic(hwnd);
  api.ShowWindowAsync(hwnd, wasMinimized ? 9 : 5); // SW_RESTORE / SW_SHOW
  if (wasMinimized) await new Promise((r) => setTimeout(r, 80));
  const fg = api.GetForegroundWindow();
  const pid = [0];
  const fgThread = fg ? api.GetWindowThreadProcessId(fg, pid) : 0;
  const curThread = api.GetCurrentThreadId();
  const targetThread = api.GetWindowThreadProcessId(hwnd, pid);
  let attachedFg = false;
  let attachedTarget = false;
  try {
    if (fgThread && fgThread !== curThread)
      attachedFg = !!api.AttachThreadInput(curThread, fgThread, 1);
    if (targetThread && targetThread !== curThread)
      attachedTarget = !!api.AttachThreadInput(curThread, targetThread, 1);
    // Briefly toggle topmost to raise behind-windows cleanly without synthetic keys.
    const topmost = api.koffi.as(-1n, "void *");
    const notopmost = api.koffi.as(-2n, "void *");
    api.SetWindowPos(hwnd, topmost, 0, 0, 0, 0, 0x0043);
    api.SetWindowPos(hwnd, notopmost, 0, 0, 0, 0, 0x0043);
    api.BringWindowToTop(hwnd);
    api.SetForegroundWindow(hwnd);
  } finally {
    if (attachedTarget) api.AttachThreadInput(curThread, targetThread, 0);
    if (attachedFg) api.AttachThreadInput(curThread, fgThread, 0);
  }
  const rect = await waitForWindowStable(
    () => {
      if (!isWindowForeground(target)) return null;
      const active = api.GetForegroundWindow();
      return readWindowRect(api, active) || readWindowRect(api, hwnd);
    },
    { timeoutMs: wasMinimized ? 2000 : 900 },
  );
  if (!isWindowForeground(target) || !rect)
    return { focused: false, wasMinimized };
  const active = api.GetForegroundWindow();
  const dpi = api.GetDpiForWindow(active || hwnd) || 96;
  return {
    focused: true,
    rect,
    dpi,
    wasMinimized,
    maximized: !!api.IsZoomed(active || hwnd),
  };
}

function runningAppNames(processes = []) {
  const names = new Set();
  for (const proc of processes) {
    if (
      !proc?.Name ||
      proc.Id === process.pid ||
      protectedProcesses.has(proc.Name.toLowerCase()) ||
      /^msedgewebview2$/i.test(proc.Name) ||
      /^textinputhost$/i.test(proc.Name)
    )
      continue;
    const label = (proc.Product || proc.Name).trim();
    if (label && label.length <= 48) names.add(label);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

// Only exact process names and known aliases can verify an OS handoff.
function launchedInFront(query, id) {
  if (!id || !isValidQuery(query)) return false;
  const name = collapseName(query);
  const processName = id.toLowerCase().replace(/\.exe$/, "");
  return (
    !!name &&
    (collapseName(processName) === name ||
      (Object.hasOwn(processAliases, name) &&
        processAliases[name].includes(processName)))
  );
}
function matchRunningWindows(query, processes = []) {
  if (!isValidQuery(query)) return { matches: [], protected: false };
  let cleaned = spaceName(query);
  const stripped = cleaned
    .replace(/^(?:the|my) /, "")
    .replace(/ (?:app|application|window|browser)$/, "")
    .trim();
  if (stripped) cleaned = stripped;
  const qSpace = cleaned;
  const qCollapse = collapseName(cleaned);
  if (!qSpace || !qCollapse) return { matches: [], protected: false };

  const aliases = new Set(
    Object.hasOwn(processAliases, qCollapse) ? processAliases[qCollapse] : [],
  );
  const namesOf = (proc) => ({
    proc: proc.Name.toLowerCase(),
    procSpace: spaceName(proc.Name),
    procCollapse: collapseName(proc.Name),
    productSpace: spaceName(proc.Product || ""),
    productCollapse: collapseName(proc.Product || ""),
    titleSpace: spaceName(cleanWindowTitle(proc.Title)),
    titleCollapse: collapseName(cleanWindowTitle(proc.Title)),
  });

  // Never allow closing protected system processes or Opensky itself.
  // Match by PID and process name — never by window title, because browser
  // or editor tabs mentioning "OpenSky" (e.g. "Improving OpenSky - Brave")
  // must still be focusable and closable normally.
  const isProtected = (proc) =>
    proc.Id === process.pid || protectedProcesses.has(proc.Name.toLowerCase());

  const exact = processes.filter((proc) => {
    const n = namesOf(proc);
    return (
      aliases.has(n.proc) ||
      n.procSpace === qSpace ||
      n.procCollapse === qCollapse ||
      (n.productSpace &&
        (n.productSpace === qSpace || n.productCollapse === qCollapse))
    );
  });
  let candidates = exact;
  if (!candidates.length) {
    // Match window title (e.g. "(2) WhatsApp"), preferring native app over WebView2 host.
    const titleMatches = processes.filter((proc) => {
      const n = namesOf(proc);
      return (
        n.titleSpace &&
        (n.titleSpace === qSpace || n.titleCollapse === qCollapse)
      );
    });
    const nonWebView = titleMatches.filter(
      (p) => !/^msedgewebview2$/i.test(p.Name),
    );
    candidates = nonWebView.length ? nonWebView : titleMatches;
  }
  if (
    !candidates.length &&
    qSpace.length >= 3 &&
    !genericPrefixWords.has(qSpace)
  ) {
    const prefix = processes.filter((proc) => {
      const n = namesOf(proc);
      return (
        n.procSpace.startsWith(qSpace + " ") ||
        n.productSpace.startsWith(qSpace + " ")
      );
    });
    const uniqueNames = new Set(prefix.map((p) => p.Name.toLowerCase()));
    if (uniqueNames.size === 1) candidates = prefix;
  }

  if (!candidates.length) return { matches: [], protected: false };
  const allowed = candidates.filter((proc) => !isProtected(proc));
  if (!allowed.length) return { matches: [], protected: true };
  // Never pick a protected host when checking aliases (e.g. don't close explorer).
  return { matches: allowed, protected: false };
}

async function closeWindowsApp(
  query,
  {
    list = () => listRunningWindows(),
    close = (ids) =>
      new Promise((resolve, reject) => {
        const joined = ids.join(",");
        if (!/^\d+(,\d+)*$/.test(joined))
          return reject(Error("Invalid process list"));
        execFile(
          "powershell.exe",
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ids = $env:OPENSKY_CLOSE_PIDS -split ',' | ForEach-Object { [int]$_ }; Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { [void]$_.CloseMainWindow() }",
          ],
          {
            windowsHide: true,
            timeout: 5000,
            env: { ...process.env, OPENSKY_CLOSE_PIDS: joined },
          },
          (error) => (error ? reject(error) : resolve()),
        );
      }),
  } = {},
) {
  if (!isValidQuery(query)) throw Error("Unsupported app");
  const running = await list();
  const found = matchRunningWindows(query, running);
  if (found.protected) return { closed: false, reason: "protected" };
  if (!found.matches.length) return { closed: false, reason: "not_running" };
  const ids = [...new Set(found.matches.map((p) => p.Id))];
  await close(ids);
  return {
    closed: true,
    name: found.matches[0].Name,
    count: ids.length,
  };
}

module.exports = {
  windowsApps,
  openWindowsApp,
  findWindowsApp,
  openInstalledWindowsApp,
  loadPackagedApps,
  listInstalledWindowsApps,
  isValidQuery,
  listRunningWindows,
  runningAppNames,
  launchedInFront,
  matchRunningWindows,
  closeButtonPoint,
  titleBarButtonPoint,
  findTitleBarButtonPoint,
  findCloseControlPoint,
  findActiveTabClosePoint,
  foregroundWindowInfo,
  waitForWindowStable,
  focusWindowsWindow,
  isWindowOpen,
  isWindowMinimized,
  isWindowForeground,
  closeWindowsApp,
};
