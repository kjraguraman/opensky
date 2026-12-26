# Local Fork Guide (`kjraguraman/opensky`)

This file is the single source of truth for **any AI coding agent** working in this personal Windows fork (`D:\My Project\Test\opensky`).

> **Mandatory rule for every AI agent:**
> Read this file at the start of work, keep all invariants below true, and **update this file before finishing every task** whenever you change behavior, architecture, verified test status, known bugs, or next steps.

## 1. Environment & Git Rules

- **Workspace:** `D:\My Project\Test\opensky` only. Do not modify other clones (such as `D:\My Project\opensky`).
- **Remotes:**
  - `origin`: `https://github.com/kjraguraman/opensky.git` (personal fork; updater points here)
  - `upstream`: `https://github.com/saadkamal/opensky.git` (0.9.16 merged)
- **Windows shell:** PowerShell 5.1 blocks `npm.ps1`. Always use `npm.cmd` and `npx.cmd`.
- **Node:** `v24.x`, CommonJS, `node:test`, Prettier.
- **Native helper:** `app/controls/windows-helper.cs` builds to `vendor/controls/win-x64/opensky-controls.exe` on `npm.cmd start` or `node scripts/windows-helper.js`.
  - If Opensky is already running, rebuilding hits `error CS0016` (locked `.exe`).
  - To compile-check without stopping Opensky:
    ```powershell
    $fw = "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319"
    $out = "$env:TEMP\opensky-controls-check.exe"
    & "$fw\csc.exe" /nologo /target:exe /out:$out /lib:"$fw\WPF" /r:UIAutomationClient.dll /r:UIAutomationTypes.dll /r:WindowsBase.dll /r:System.Web.Extensions.dll "app\controls\windows-helper.cs"
    if (Test-Path $out) { Remove-Item $out -Force }
    ```
- **Untracked files to leave alone:** `node`, `npm.cmd`, `opensky@0.9.15`, `prettier` in repo root.
- **Pushing:** Only `git push` when the user explicitly authorizes it.

## 2. Target UX & Architecture (Skydive-style Windows Copilot)

Every action should feel **fast**, **visual** (visible blue pointer gliding to and clicking real UI controls), **universal** (no browser-specific or site-specific hacks), and **honest** (never substitute unrelated apps, never claim unverified success).

### Division of responsibility

| Layer | File(s) | Responsibility |
|---|---|---|
| Intent parsing | `app/commands.js` | Deterministic local parsing for `open`, `close`, `window_action` (US+UK `minimize`/`minimise`, `maximize`/`maximise`, `restore`, foreground or named `target`), `new_tab`, `close_tab`, `page_action` (`back`/`forward`/`reload`). |
| Model & speed | `app/gemini.js`, `app/gemini-wire.js`, `app/realtime.js` | Generic autonomous multi-step instructions (no app/site-specific prompts), phonetic/fuzzy screen matching for noisy speech, `preaim` while speaking, local fast-path execution (`160–220 ms` debounce) for exact standalone safe commands, semantic intent guard refusing `close` on minimize/maximize/restore requests, compound-request guard on `localVerified`. |
| Win32 state | `app/windows-apps.js` | Start Menu `.lnk` + cached `Get-StartApps`, fast `koffi` `EnumWindows` (`~2 ms`), `foregroundWindowInfo()` (returns `{ Id, Handle, rect, dpi, minimized, maximized }` — **no `.Name` field**), focus/restore helpers, `isWindowOpen` / `isWindowMinimized` / `isWindowForeground`. |
| UIA geometry | `app/controls/windows-helper.cs`, `app/controls/windows.js`, `app/controls/platform.js` | Persistent C# helper (`opensky-controls.exe`) with `taskbarButton` (`~17 ms` warm, `4800 ms` cold limit), `titleButton` (`~172 ms` warm), `tabClose` (`~121 ms` warm, ordinal/number/`last`/title keyword + `needsSelect`), and `resolveAction` (`new_tab`/`back`/`forward`/`reload`). |
| Visual executor & overlay | `app/main.js`, `app/overlay.js` | Web Animations API glide (`translate(x, y)`), renderer completion ACK via narrow `"result"` IPC (`event.sender === overlay.webContents`), `overlay` raised to `"screen-saver"` + `moveTop()` (verified `overlayAboveTray: true` on 1920×1080 @ 125% DPI), cold cursor spawns inward/above (`dx=±160`, `dy=-220` near bottom edge), `320 ms` minimum glide for taskbar clicks, `24 ms` tap frame before `driver.click(place, "left", 1)`. |
| Safety guard | `app/controls/guard.js` | `sawApp(frame)` blocks clicks after foreground app switches; stale-target auto-retry (up to 2×, never after approval/Stop/takeover). |

### Non-negotiable invariants

1. **No guessed caption clicks:** `windowActionVisually()` and `closeAppVisually()` only click real UIA buttons (`titleButton` or `snapshot` match). Do **not** fall back to hardcoded offsets (`titleBarButtonPoint` was measured **41 px off** at 125% DPI — wider than the 38 px gap between Minimize and Restore).
2. **No animation ACK → no click:** `clickPointVisually()` and `clickScreenPoint()` refuse to fire `driver.click()` if `showPointer()` returns `{ arrived: false }`.
3. **Never substitute an unrelated app:** Missing apps (e.g. `claude code`, which is not installed standalone on this PC) must report not installed instead of opening VS Code or another app.
4. **Never close Opensky or its host terminal:** `isProtected()` checks PID + process name (never window titles, so `"Improving OpenSky - Brave"` remains focusable/closable). `closeAppVisually()` also refuses to close `windowsterminal`/`cmd`/`powershell`/`pwsh` when running unpackaged from source or when not explicitly requested, and omits any `"try closing another running app"` hint.
5. **Semantic close guard:** Never allow `close` when the user asked to `minimize`/`minimise`/`maximize`/`maximise`/`restore`.
6. **Keep `app/overlay.js` Node-VM compatible:** Use `translate(x, y)` (not `translate3d`) and guard `requestAnimationFrame` (tested by `test/windows-pixels.test.js`).
7. **Keep `onTop()` at `"pop-up-menu"` on Windows:** `test/window-lifecycle.test.js` asserts this; raise only `overlay` to `"screen-saver"` directly in `app/main.js`.
8. **Generic prompts only:** Never hardcode Gmail or specific websites into `app/realtime.js` or `app/gemini-wire.js`.
9. **No CAPTCHA bypass/auto-solve:** Pause on CAPTCHAs and anti-bot challenges so the user completes them directly.
10. **Keep `app/controls/windows-apps.js` mock complete in `test/windows-handover.test.js`** whenever adding new imports from `./windows-apps` into `app/main.js`.

## 3. Committed Status

- **Base upstream commit:** `f6379f9` (*Update Windows open-instructions test for installed apps*, Opensky `0.9.16`).
- **Latest fork commit on `origin/main`:** updated after `6fcb2a6` to unify unpinned Windows app launches onto `visualStart()` / `launchFromStart()` (removing the blind `driver.press("enter")` Start Search fallback).
- **Previous fork commits:** `6fcb2a6` (*Merge Phases 1-5 Skydive architecture, speed, recovery, voice, and Start Menu updates*), `ac5d553` (*Add Skydive-style visual Windows actions, fast-path, safety guards, and agent handoff docs*).
- **Verification baseline (in `D:\My Project\Test\opensky`):**
  - `app/controls/windows-helper.cs`: `CS_COMPILE_OK`
  - Prettier: clean across all repo files
  - Full `npm.cmd run check`: **`1654 / 1654` passed, `0` failed, `9` skipped** (8.9 s)
  - Pre-existing unrelated issue: `scripts/smoke.js:438` (`126 !== 127`) 1 px DPI scroll-rounding assertion on Windows.

## 4. Measured Live Timings (this PC: 1920×1080, 125% DPI = 120)

- `listRunningWindows()` (`koffi` `EnumWindows`): **2 ms**
- `taskbarButton("vscode")` (warm / cold): **17 ms** / **165–190 ms**
- `tabClose()` (warm): **121 ms**
- `titleButton("minimize")` (warm): **172 ms**
- Electron overlay bounds: `{ 0, 0, 1536, 864 }` (covers taskbar at `816..864`)
- Native z-order: `overlayAboveTray: true` (`overlayRank: 62 < trayRank: 63`)
- Web Animations API arrival ACK: `arrived: true` (~442 ms first cold glide)

## 5. Open Issues & Next Steps

1. **`"open vscode"` reported opening instantly without visible cursor movement:** Capture the `[opensky] open req=vscode ...` and `[opensky] visual=pointer ...` console lines from `npm.cmd start` during a live run to verify which branch ran (`taskbar_click`, `focused_existing`, or `direct_launch`) or whether `setContentProtection(true)` affects overlay visibility over the taskbar on this GPU.
2. **Live microphone tests** on the latest `origin/main`: `"open calendar"`, `"open paint"`, `"open vscode"`, `"minimize window"`, `"minimise brave browser"`, `"close brave browser"` (must never close `WindowsTerminal`/`cmd`), `"open new tab"`, `"close first tab"`, and phonetic matching for uncommon names on screen.
3. **Keep `docs/live-desktop-architecture.md` and `LOCAL_FORK.md` in sync** after each task.

## 6. Change Log (newest first)

- **2026-12-26:** Unified all unpinned Windows app launches in `app/main.js` onto `visualStart()` / `launchFromStart()` (removed the blind `driver.press("enter")` Start Search fallback), expanded `startSearchNames`, and added a generic Start Menu regression test in `test/start-menu.test.js`. Verified Prettier clean and full `npm.cmd run check`: **`1654 / 1654` passed, `0` failed, `9` skipped**.
- **2026-12-26 (commit `6fcb2a6`):** Pushed Codex's Phase 1–5 + Start Menu updates from `C:\Users\kjrag\OneDrive\Documents\ChatGPT\My OpenSky\opensky` to `origin/main` and fast-forward pulled into `D:\My Project\Test\opensky`. Verified `CS_COMPILE_OK`, Prettier clean, and full `npm.cmd run check`: **`1653 / 1653` passed, `0` failed, `9` skipped**.

- Phases 4 and 5 in the My OpenSky checkout. Added Windows speech synthesis and real-time replay, corrected scroll phrasing, faster explicit speech endpoints, Gemini Live Stop handling and packaged Whisper tuning. Verified upstream 0.9.16 voice files are local under ignored vendor/whisper/win-x64. 16/16 real-time replay cases, 20/20 isolated Electron scenarios, both server builds and 1,649 automated tests passed with nine skips. See [reproduction and scope](docs/live-desktop-architecture.md). Personal microphone, live provider and cross-app tests remain open.

- Phases 2 and 3 in the My OpenSky checkout. Added priority Gemini observations, adaptive Windows launch checks, shared live progress and stale-target handling, and directional label pointing. See [architecture and synthetic measurements](docs/live-desktop-architecture.md). npm run check passed 1,646 tests, 9 skipped, 0 failures. Live Windows, microphone and provider latency remain unmeasured.

- Windows live desktop update in the My OpenSky workspace. See [architecture and live checks](docs/live-desktop-architecture.md). Gemini local debounce now follows ACTIVITY_END. Added display recapture, pending action arbitration, shared command checks with typed Realtime and stricter model result verification. npm run check passed 1,636 tests with 9 skipped. Live voice and Windows interaction remain unverified.

- **2026-12-26:** Added terminal-host protection + removed misleading `"call close again with the matching app"` hint in `closeAppVisually()`; created `LOCAL_FORK.md` and linked it from `AGENTS.md`.
- **2026-12-26:** Added Gemini Live local fast-path (`160–220 ms` debounce) in `app/gemini.js` for standalone safe commands (`open`, `window_action`, `new_tab`, `close_tab`, `page_action`) to eliminate 2–3 s cloud round-trips.
- **2026-12-26:** Added US/UK `minimize`/`minimise`/`maximize`/`maximise`/`restore` parsing with optional named `target` in `app/commands.js`, semantic close guard in `app/gemini.js`, UIA-only caption clicks + OS state verification in `app/main.js`, and Web Animations API pointer ACK in `app/overlay.js` + `app/main.js` (per ChatGPT architecture review).
- **2026-12-26:** Added generic autonomous multi-step instructions + generic phonetic visual matching in `app/realtime.js` and `app/gemini-wire.js`; restricted `localVerified` to non-compound single-step turns in `app/gemini.js`; added `case "new_tab"` in `app/workflow-learning.js`; completed `./windows-apps` mock in `test/windows-handover.test.js`.
- **2026-12-26:** Fixed `openProgram()` Start Menu focus check (`Id` vs `.Name`), `preaimTask` reuse, built-in Start search names, honest missing-app error, and Windows 11 `TaskbarButton` UIA helper in `app/controls/windows-helper.cs`.
