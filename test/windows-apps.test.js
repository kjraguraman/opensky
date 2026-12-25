const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  local,
  validate,
  tool,
  modelTool,
  programs,
} = require("../app/commands");
const {
  openWindowsApp,
  findWindowsApp,
  openInstalledWindowsApp,
  matchRunningWindows,
  runningAppNames,
  closeButtonPoint,
  titleBarButtonPoint,
  findTitleBarButtonPoint,
  findCloseControlPoint,
  waitForWindowStable,
  closeWindowsApp,
} = require("../app/windows-apps");

test("only Windows advertises and accepts these installed apps", () => {
  const names =
    tool.parameters.properties.steps.items.properties.text.description
      .split(": ")[1]
      .split(", ");
  for (const [label, name] of [
    ["Microsoft Edge", "edge"],
    ["WhatsApp", "whatsapp"],
    ["Microsoft Excel", "excel"],
    ["Word", "word"],
    ["Microsoft Teams", "teams"],
    ["VS Code", "vscode"],
    ["Visual Studio Code", "vscode"],
  ]) {
    const input = "Open up my " + label + " app";
    const step = { action: "open", text: name };
    assert.deepEqual(local(input, "en", "win32"), step);
    assert.deepEqual(local("open " + name, "en", "win32"), step);
    for (const platform of ["darwin", "linux"])
      assert.equal(local("open " + name, "en", platform), undefined);
    assert.equal(names.includes(name), process.platform === "win32");
    const proposed = [{ action: "open", text: label }];
    if (process.platform === "win32")
      assert.deepEqual(validate(proposed), [step]);
    else assert.throws(() => validate(proposed), /Unsupported app/);
  }
});

test("paths, extra arguments and Store IDs cannot become launch commands", async () => {
  for (const text of [
    "word /m",
    "edge https://example.org",
    "word and type hello",
    "excel.exe",
    "C:\\Apps\\Code.exe",
    "shell:AppsFolder\\other!App",
    "whatsapp:",
    "__proto__",
  ]) {
    assert.equal(local("open " + text, "en", "win32"), undefined);
    assert.throws(
      () => validate([{ action: "click" }, { action: "open", text }]),
      /Unsupported app/,
    );
    await assert.rejects(
      openWindowsApp(text, { run: assert.fail }),
      /Unsupported app/,
    );
  }
});

const env = {
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  LOCALAPPDATA: "D:\\Profile",
  SystemRoot: "C:\\Windows",
  PATH: "C:\\Other",
};
function launch(file, args = []) {
  return (actual, argv, options) => {
    assert.equal(actual, file);
    assert.deepEqual(argv, args);
    assert.equal(options.shell, false);
    const child = new EventEmitter();
    child.unref = () => {};
    queueMicrotask(() => child.emit("spawn"));
    return child;
  };
}

test("Chrome remains a single known app on every desktop", () => {
  const names =
    tool.parameters.properties.steps.items.properties.text.description
      .split(": ")[1]
      .split(", ");
  assert.equal(names.filter((name) => name === "chrome").length, 1);
  for (const platform of ["win32", "darwin", "linux"])
    assert.deepEqual(local("Open Google Chrome", "en", platform), {
      action: "open",
      text: "chrome",
    });
});

test("Discord is a known app on every desktop", () => {
  const step = { action: "open", text: "discord" };
  for (const platform of ["win32", "darwin", "linux"])
    assert.deepEqual(local("Open Discord", "en", platform), step);
  assert.deepEqual(validate([{ action: "open", text: "Discord" }]), [step]);
  assert.deepEqual(programs.discord, ["Discord", "discord:"]);
});

for (const key of [
  "ProgramFiles",
  "ProgramW6432",
  "ProgramFiles(x86)",
  "LOCALAPPDATA",
]) {
  test("find Chrome outside PATH via " + key, async () => {
    const root = key === "LOCALAPPDATA" ? "D:\\Profile" : "C:\\Program Files";
    const file = root + "\\Google\\Chrome\\Application\\chrome.exe";
    const app = await openWindowsApp("chrome", {
      env: { [key]: root, PATH: "D:\\Tools" },
      exists: (candidate) => candidate === file,
      run: launch(file),
    });
    assert.equal(app, "chrome.exe");
  });
}

test("a missing Chrome install never launches a namesake from PATH", async () => {
  await assert.rejects(
    openWindowsApp("chrome", {
      env,
      exists: (candidate) => candidate === env.PATH + "\\chrome.exe",
      run: assert.fail,
    }),
    /Google Chrome was not found/,
  );
});

test("a system Chrome install takes precedence over a user copy", async () => {
  await openWindowsApp("chrome", {
    env,
    exists: () => true,
    run: launch(env.ProgramFiles + "\\Google\\Chrome\\Application\\chrome.exe"),
  });
});

test("Edge, Office and VS Code use fixed executable paths with no arguments", async () => {
  for (const [name, file] of [
    [
      "edge",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
    ],
    [
      "word",
      "C:\\Program Files\\Microsoft Office\\root\\Office16\\WINWORD.EXE",
    ],
    ["excel", "C:\\Program Files (x86)\\Microsoft Office\\Office16\\EXCEL.EXE"],
    ["vscode", "D:\\Profile\\Programs\\Microsoft VS Code\\Code.exe"],
  ])
    assert.equal(
      await openWindowsApp(name, {
        env,
        exists: (path) => path === file,
        run: launch(file),
      }),
      file.split("\\").at(-1),
    );
});

test("Store apps require registration and launch only by their fixed identifier", async () => {
  const explorer = "C:\\Windows\\explorer.exe";
  for (const [name, id] of [
    ["whatsapp", "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App"],
    ["teams", "MSTeams_8wekyb3d8bbwe!MSTeams"],
  ]) {
    const exists = (path) => path === explorer;
    const app = await openWindowsApp(name, {
      env,
      exists,
      installed: (family) => family === id.split("!")[0],
      run: launch(explorer, ["shell:AppsFolder\\" + id]),
    });
    assert.equal(app, undefined);
    await assert.rejects(
      openWindowsApp(name, {
        env,
        exists,
        installed: () => false,
        run: assert.fail,
      }),
      /was not found/,
    );
  }
});

test("missing files and invalid install folders never fall back to PATH", async () => {
  for (const root of [
    "",
    "relative",
    "C:relative",
    "\\\\server\\share",
    "D:\\Apps\\..",
  ]) {
    await assert.rejects(
      openWindowsApp("edge", {
        env: { ProgramFiles: root, PATH: env.PATH },
        exists: assert.fail,
        run: assert.fail,
      }),
      /was not found/,
    );
  }
  await assert.rejects(
    openWindowsApp("word", { env, exists: () => false, run: assert.fail }),
    /was not found/,
  );
});

test("launch errors omit local paths and never try another program", async () => {
  for (const [name, label] of [
    ["vscode", "VS Code"],
    ["chrome", "Google Chrome"],
  ]) {
    let attempts = 0;
    await assert.rejects(
      openWindowsApp(name, {
        env,
        exists: (file) =>
          name === "vscode" || file.startsWith(env.LOCALAPPDATA + "\\"),
        run(file) {
          attempts++;
          const child = new EventEmitter();
          queueMicrotask(() =>
            child.emit("error", Error("spawn " + file + " EACCES")),
          );
          return child;
        },
      }),
      { message: "Could not open " + label + "." },
    );
    assert.equal(attempts, 1);
  }
});

test("package lookup errors omit system details", async () => {
  await assert.rejects(
    openWindowsApp("teams", {
      env,
      installed() {
        throw Error("private installation path");
      },
      run: assert.fail,
    }),
    { message: "Could not check whether Teams is installed." },
  );
});

test(
  "Windows can query a package without starting Explorer",
  {
    skip: process.platform !== "win32",
  },
  async () => {
    // No launch root, whether or not the package is registered.
    await assert.rejects(
      openWindowsApp("whatsapp", {
        env: {},
        exists: assert.fail,
        run: assert.fail,
      }),
      /was not found/,
    );
  },
);

const sampleRoot = "C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs";
const sampleShortcuts = [
  {
    name: "Antigravity",
    file: sampleRoot + "\\Antigravity.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "Antigravity IDE",
    file: sampleRoot + "\\Antigravity IDE.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "Uninstall Telegram",
    file: sampleRoot + "\\Uninstall Telegram.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "Telegram",
    file: sampleRoot + "\\Telegram.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "PyCharm 2025.3.1",
    file: sampleRoot + "\\PyCharm 2025.3.1.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "VLC media player",
    file: sampleRoot + "\\VLC media player.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "VLC media player skinned",
    file: sampleRoot + "\\VLC media player skinned.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "Python 3.10 (64-bit)",
    file: sampleRoot + "\\Python 3.10.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "Python 3.13 (64-bit)",
    file: sampleRoot + "\\Python 3.13.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
  {
    name: "App Recovery",
    file: sampleRoot + "\\App Recovery.lnk",
    root: sampleRoot,
    kind: "shortcut",
  },
];

test("installed Start Menu matching handles punctuation, versions and junk filtering", () => {
  const opts = { entries: sampleShortcuts };
  assert.equal(findWindowsApp("Anti-Gravity", opts)?.name, "Antigravity");
  assert.equal(findWindowsApp("antigravity", opts)?.name, "Antigravity");
  assert.equal(
    findWindowsApp("antigravity ide", opts)?.name,
    "Antigravity IDE",
  );
  assert.equal(findWindowsApp("telegram", opts)?.name, "Telegram");
  assert.equal(findWindowsApp("pycharm", opts)?.name, "PyCharm 2025.3.1");
  assert.equal(findWindowsApp("vlc", opts)?.name, "VLC media player");
  // Generic words never match by prefix.
  assert.equal(findWindowsApp("app", opts), null);
  assert.equal(findWindowsApp("the app", opts), null);
  // Leading articles and trailing "app"/"application"/"browser" still resolve.
  assert.equal(
    findWindowsApp("the Anti-Gravity app", opts)?.name,
    "Antigravity",
  );
  assert.equal(findWindowsApp("Telegram application", opts)?.name, "Telegram");
  assert.equal(
    findWindowsApp("Brave browser", {
      entries: [
        {
          name: "Brave",
          file: sampleRoot + "\\Brave.lnk",
          root: sampleRoot,
          kind: "shortcut",
        },
      ],
    })?.name,
    "Brave",
  );
  // Ambiguous prefix returns null instead of guessing.
  assert.equal(findWindowsApp("python", opts), null);
  // Unsafe or missing queries return null.
  for (const bad of [
    "",
    "YouTube",
    "C:\\foo.exe",
    "../bad",
    "word /m",
    "__proto__",
    "foo:bar",
  ])
    assert.equal(findWindowsApp(bad, opts), null, bad);
});

test("openInstalledWindowsApp launches verified Start Menu shortcuts only", async () => {
  let opened;
  await openInstalledWindowsApp("anti-gravity", {
    find: (q) => findWindowsApp(q, { entries: sampleShortcuts }),
    exists: (f) => f === sampleRoot + "\\Antigravity.lnk",
    openPath: async (f) => {
      opened = f;
      return "";
    },
  });
  assert.equal(opened, sampleRoot + "\\Antigravity.lnk");

  await assert.rejects(
    openInstalledWindowsApp("escape", {
      find: () => ({
        name: "Escape",
        file: "C:\\Other\\Escape.lnk",
        root: sampleRoot,
        kind: "shortcut",
      }),
      exists: () => true,
      openPath: assert.fail,
    }),
    /was not found in the Start Menu/,
  );

  await assert.rejects(
    openInstalledWindowsApp("badext", {
      find: () => ({
        name: "Bad",
        file: sampleRoot + "\\bad.exe",
        root: sampleRoot,
        kind: "shortcut",
      }),
      exists: () => true,
      openPath: assert.fail,
    }),
    /was not found in the Start Menu/,
  );
});

test("openInstalledWindowsApp launches validated packaged apps via Explorer", async () => {
  const explorer = "C:\\Windows\\explorer.exe";
  const id = "Claude_pzs8sxrjxfjjc!Claude";
  await openInstalledWindowsApp("claude", {
    env,
    find: () => ({ name: "Claude", id, kind: "packaged" }),
    exists: (f) => f === explorer,
    run: launch(explorer, ["shell:AppsFolder\\" + id]),
  });

  await assert.rejects(
    openInstalledWindowsApp("claude", {
      env,
      find: () => ({
        name: "Claude",
        id: "bad!id with spaces",
        kind: "packaged",
      }),
      exists: () => true,
      run: assert.fail,
    }),
    /Unsupported app/,
  );
});

test(
  "local and validate accept installed Start Menu apps on Windows",
  { skip: process.platform !== "win32" },
  () => {
    const found = findWindowsApp("anti-gravity");
    if (!found) return;
    assert.deepEqual(local("open anti-gravity", "en", "win32"), {
      action: "open",
      text: found.name,
    });
    assert.deepEqual(validate([{ action: "open", text: "Anti-Gravity" }]), [
      { action: "open", text: found.name },
    ]);
    assert.throws(
      () => validate([{ action: "open", text: "YouTube" }]),
      /Unsupported app/,
    );
    const schema = modelTool({});
    assert.match(
      schema.parameters.properties.steps.items.properties.text.description,
      /installed Windows Start Menu or Microsoft Store app name/,
    );
    const { instructions } = require("../app/realtime");
    assert.doesNotMatch(instructions, /It cannot search/);
    assert.match(instructions, /Start Menu or Microsoft Store app name/);
    assert.match(instructions, /call close first/i);
    assert.ok(
      schema.parameters.properties.steps.items.properties.action.enum.includes(
        "close",
      ),
    );
  },
);

test("matchRunningWindows and closeWindowsApp handle real apps, WebView2 titles, and protected processes", async () => {
  const running = [
    { Id: 101, Name: "Grok Bot", Title: "Grok Bot", Product: "Grok Bot" },
    { Id: 102, Name: "electron", Title: "Opensky", Product: "Electron" },
    { Id: 103, Name: "explorer", Title: "", Product: "Microsoft Windows" },
    {
      Id: 104,
      Name: "brave",
      Title: "New Tab - Brave",
      Product: "Brave Browser",
    },
    {
      Id: 105,
      Name: "msedgewebview2",
      Title: "(2) WhatsApp",
      Product: "Microsoft Edge WebView2",
    },
    {
      Id: 106,
      Name: "WhatsApp.Root",
      Title: "WhatsApp",
      Product: "WhatsApp.Root",
    },
  ];

  assert.deepEqual(
    matchRunningWindows("grok bot", running).matches.map((p) => p.Id),
    [101],
  );
  assert.deepEqual(
    matchRunningWindows("grokbot", running).matches.map((p) => p.Id),
    [101],
  );
  assert.deepEqual(
    matchRunningWindows("brave", running).matches.map((p) => p.Id),
    [104],
  );
  // A browser tab titled "Improving OpenSky - Brave" must NEVER be misclassified as Opensky itself.
  const withOpenskyTab = [
    ...running,
    {
      Id: 204,
      Name: "brave",
      Title: "Improving OpenSky - Brave",
      Product: "Brave Browser",
    },
  ];
  assert.deepEqual(
    matchRunningWindows("brave browser", withOpenskyTab).matches.map(
      (p) => p.Id,
    ),
    [104, 204],
  );
  assert.equal(
    matchRunningWindows("brave browser", withOpenskyTab).protected,
    false,
  );
  assert.deepEqual(
    matchRunningWindows("whatsapp", running).matches.map((p) => p.Id),
    [106],
  );
  assert.equal(matchRunningWindows("opensky", running).protected, true);
  assert.equal(matchRunningWindows("electron", running).protected, true);
  assert.equal(matchRunningWindows("explorer", running).protected, true);

  let closedIds = [];
  const res = await closeWindowsApp("Grok Bot", {
    list: async () => running,
    close: async (ids) => {
      closedIds = ids;
    },
  });
  assert.deepEqual(res, { closed: true, name: "Grok Bot", count: 1 });
  assert.deepEqual(closedIds, [101]);

  const missing = await closeWindowsApp("Discord", {
    list: async () => running,
    close: assert.fail,
  });
  assert.deepEqual(missing, { closed: false, reason: "not_running" });

  const blocked = await closeWindowsApp("Opensky", {
    list: async () => running,
    close: assert.fail,
  });
  assert.deepEqual(blocked, { closed: false, reason: "protected" });
});

test(
  "local and validate support close on Windows without breaking close tab/window",
  { skip: process.platform !== "win32" },
  () => {
    // Closing a tab uses visual close_tab on Windows instead of silent Ctrl+W.
    assert.deepEqual(local("close tab", "en", "win32"), {
      action: "close_tab",
    });
    assert.deepEqual(local("close current tab", "en", "win32"), {
      action: "close_tab",
    });
    assert.deepEqual(local("close first tab", "en", "win32"), {
      action: "close_tab",
      text: "first",
    });
    assert.deepEqual(local("close tab 2", "en", "win32"), {
      action: "close_tab",
      text: "2",
    });
    assert.deepEqual(local("close the last tab", "en", "win32"), {
      action: "close_tab",
      text: "last",
    });
    assert.deepEqual(local("minimize this window", "en", "win32"), {
      action: "window_action",
      text: "minimize",
    });
    assert.deepEqual(local("maximize window", "en", "win32"), {
      action: "window_action",
      text: "maximize",
    });
    assert.deepEqual(validate([{ action: "close_tab", effect: "none" }]), [
      { action: "close_tab", effect: "none" },
    ]);
    assert.deepEqual(
      validate([{ action: "window_action", text: "minimize", effect: "none" }]),
      [{ action: "window_action", text: "minimize", effect: "none" }],
    );
    assert.deepEqual(local("open new tab", "en", "win32"), {
      action: "new_tab",
    });
    assert.deepEqual(local("refresh page", "en", "win32"), {
      action: "page_action",
      text: "reload",
    });
    assert.deepEqual(validate([{ action: "new_tab", effect: "none" }]), [
      { action: "new_tab", effect: "none" },
    ]);
    assert.deepEqual(
      validate([{ action: "page_action", text: "back", effect: "none" }]),
      [{ action: "page_action", text: "back", effect: "none" }],
    );
    assert.throws(
      () =>
        validate([{ action: "page_action", text: "delete", effect: "none" }]),
      /Unsupported action/,
    );
    assert.throws(
      () =>
        validate([{ action: "window_action", text: "kill", effect: "none" }]),
      /Unsupported action/,
    );
    // Generic "close window" is not hijacked as an app name.
    assert.equal(local("close window", "en", "win32"), undefined);
    // Pronouns stay for the AI to resolve.
    assert.equal(local("close it", "en", "win32"), undefined);
    // Installed apps close directly.
    assert.equal(local("close grok bot", "en", "win32")?.action, "close");
    assert.deepEqual(
      validate([{ action: "close", text: "Grok Bot", effect: "none" }]),
      [{ action: "close", text: "Grok Bot", effect: "none" }],
    );
    assert.throws(
      () =>
        validate([{ action: "close", text: "C:\\bad.exe", effect: "none" }]),
      /Unsupported app/,
    );
  },
);

test("closeButtonPoint scales with Windows DPI and findCloseControlPoint prefers top-right Close", () => {
  const rect = { left: 100, top: 50, right: 1100, bottom: 750 };
  assert.deepEqual(closeButtonPoint(rect, 96), { x: 1077, y: 66 });
  assert.deepEqual(closeButtonPoint(rect, 120), { x: 1071, y: 70 });
  assert.deepEqual(closeButtonPoint(rect, 144), { x: 1065, y: 74 });
  assert.deepEqual(titleBarButtonPoint(rect, "maximize", 120), {
    x: 1014,
    y: 70,
  });
  assert.deepEqual(titleBarButtonPoint(rect, "minimize", 120), {
    x: 956,
    y: 70,
  });
  assert.equal(titleBarButtonPoint(rect, "unknown", 120), null);

  const controls = [
    // A "Close" button in the bottom-center of a modal — must be ignored.
    { role: "button", name: "Close", x: 560, y: 600, width: 80, height: 32 },
    // The real title-bar Close button at the top-right corner.
    { role: "button", name: "Close", x: 1044, y: 50, width: 56, height: 38 },
  ];
  assert.deepEqual(findCloseControlPoint(controls, rect, 120), {
    x: 1072,
    y: 69,
  });
  assert.equal(findCloseControlPoint([controls[0]], rect, 120), null);
});

test("runningAppNames lists clean user apps without protected or WebView2 hosts", () => {
  const running = [
    { Id: 1, Name: "Grok Bot", Title: "Grok Bot", Product: "Grok Bot" },
    { Id: 2, Name: "electron", Title: "Opensky", Product: "Electron" },
    { Id: 3, Name: "explorer", Title: "", Product: "Microsoft Windows" },
    { Id: 4, Name: "brave", Title: "New Tab", Product: "Brave Browser" },
    {
      Id: 5,
      Name: "msedgewebview2",
      Title: "(2) WhatsApp",
      Product: "Microsoft Edge WebView2",
    },
    {
      Id: 6,
      Name: "TextInputHost",
      Title: "Input",
      Product: "Windows Input Experience",
    },
  ];
  assert.deepEqual(runningAppNames(running), ["Brave Browser", "Grok Bot"]);
});

test("findTitleBarButtonPoint locates Minimize/Maximize/Restore and waitForWindowStable settles animations", async () => {
  const rect = { left: 100, top: 50, right: 1100, bottom: 750 };
  const controls = [
    { role: "button", name: "Minimize", x: 920, y: 50, width: 56, height: 38 },
    { role: "button", name: "Maximize", x: 980, y: 50, width: 56, height: 38 },
    { role: "button", name: "Close", x: 1044, y: 50, width: 56, height: 38 },
    { role: "button", name: "Minimize", x: 400, y: 500, width: 80, height: 32 },
  ];
  assert.deepEqual(findTitleBarButtonPoint(controls, rect, "minimize", 120), {
    x: 948,
    y: 69,
  });
  assert.deepEqual(findTitleBarButtonPoint(controls, rect, "maximize", 120), {
    x: 1008,
    y: 69,
  });
  assert.equal(findTitleBarButtonPoint(controls, rect, "restore", 120), null);

  const frames = [
    null,
    { left: 10, top: 10, right: 500, bottom: 400 },
    { left: 50, top: 50, right: 800, bottom: 600 },
    { left: 100, top: 50, right: 1100, bottom: 750 },
    { left: 101, top: 50, right: 1100, bottom: 750 },
    { left: 101, top: 50, right: 1100, bottom: 750 },
  ];
  let idx = 0;
  const settled = await waitForWindowStable(
    () => frames[idx++] ?? frames.at(-1),
    {
      sleep: async () => {},
    },
  );
  assert.deepEqual(settled, { left: 101, top: 50, right: 1100, bottom: 750 });
  assert.equal(idx, 6);
});

test(
  "US and UK minimize/maximize/restore support foreground and named apps without falling through to close",
  { skip: process.platform !== "win32" },
  () => {
    const { local, validate } = require("../app/commands");
    assert.deepEqual(local("minimize this window", "auto"), {
      action: "window_action",
      text: "minimize",
    });
    assert.deepEqual(local("minimise window", "auto"), {
      action: "window_action",
      text: "minimize",
    });
    assert.deepEqual(local("maximise this window", "auto"), {
      action: "window_action",
      text: "maximize",
    });
    assert.deepEqual(local("restore window", "auto"), {
      action: "window_action",
      text: "restore",
    });
    assert.deepEqual(local("minimise vscode", "auto"), {
      action: "window_action",
      text: "minimize",
      target: "vscode",
    });
    assert.deepEqual(local("minimize vs code", "auto"), {
      action: "window_action",
      text: "minimize",
      target: "vscode",
    });
    assert.deepEqual(local("maximise chrome", "auto"), {
      action: "window_action",
      text: "maximize",
      target: "chrome",
    });
    assert.equal(local("minimise opensky", "auto"), undefined);
    assert.equal(local("minimize electron", "auto"), undefined);
    assert.deepEqual(
      validate([
        { action: "window_action", text: "minimize", target: "Brave" },
      ]),
      [{ action: "window_action", text: "minimize", target: "Brave" }],
    );
    assert.throws(() =>
      validate([
        { action: "window_action", text: "minimize", target: "../bad" },
      ]),
    );
  },
);
