# Live desktop control on Windows

[OpenAI's Skydive overview](https://openai.com/index/meet-skydive/) describes simultaneous desktop video and speech input, including visual updates during execution. Its [system card](https://deploymentsafety.openai.com/gpt-6-1-terra/introducing-skydive) describes fast probes escalating selected actions to a reasoning monitor before execution. These sources describe behavior and system design. They do not provide the private inference service, monitor weights or desktop implementation.

## How this fork works

| Stage | Implementation | What it guarantees |
| --- | --- | --- |
| Observe | ScreenStream in app/gemini.js, frame callback in app/main.js | Gemini Live samples changing JPEG frames while listening and acting. A display change during a read discards that sample. One retry handles a normal monitor switch. |
| Listen | app/gemini-wire.js and Gemini.receive | Audio and transcripts share a turn. Speech can guide the pointer. A transcript fragment alone cannot trigger the local timer. |
| Choose | Gemini.expect and app/commands.js | Direct Gemini on Windows can run an exact supported command after ACTIVITY_END and 160–220 ms of debounce. Without the event the model tool path remains available. |
| Check | app/controls/intent.js | Compare the model proposal with recognized standalone Windows commands in Gemini Live and typed OpenAI Realtime. Reject a different operation, target or extra input. |
| Execute | app/main.js and app/controls/guard.js | Retain the existing review, cancellation and screen binding mechanisms. Local commands use the existing local execution path. A pending local dispatch takes precedence over a racing Gemini call. |
| Observe again | Gemini.execute and Gemini.look | Model-driven tab and page actions request updated evidence. A confirmed standalone window result can finish without an extra image. Compound requests continue with a fresh view. |

## Boundaries and verification

The intent filter uses deterministic rules. It cannot evaluate arbitrary goals, infer intent from audio without a transcript, or replace trained safety monitors. Continuous Gemini sampling is provider-limited. OpenAI Realtime has its own preview and tool-response path. The local shortcut still uses native action results directly. Model-driven window completion recognizes specific English helper messages. Unrecognized results take the observation path.

Run npm run check for synthetic tests. For live testing, use a disposable browser profile with three blank tabs. Pause after saying “close tab” before adding “three” and check the transcript and speech boundary. Confirm only one tab closes. Repeat with Stop during the pause, then switch monitors while requesting a window change. Check that no stale action runs. Test “open a new tab and navigate to example.com” to verify the second step uses a new view. Measure end-of-speech to first input and final state separately. No latency equivalence has been established.

## Phase 2 — Windows and capture latency

- A Gemini inline observation cancels a pending background upload wait and reads its own post-action frame. The one-second limit for background sends and single-reader rule still apply. An in-flight native read must finish before another starts.
- Windows checks the current app immediately after local launch. The cold path checks again after 25, 50, 75, 100, 150 and four 200 ms intervals. It never launches the program again to verify it.
- A taskbar lookup for another program no longer delays launch. After a taskbar click, foreground polling triggers a full enumeration on a window change or every sixth poll. The match is checked against the current process and window handle when available.
- Synthetic checks on this checkout measured about 1,078 ms before and 3–5 ms after for the throttled capture test. This is a test duration with fake images and a mock connection. In a simulated 1.2 second stable foreground, full enumerations fell from 30 to 6. Warm launch verification has zero mandatory sleep instead of 200 ms. None of these measures live inference time.

## Phase 3 — Tracking the task

Gemini Live and screen-bound OpenAI Realtime use app/controls/progress.js. For recognized compound requests, the model receives up to six recent operation names as attempts. The model still chooses the next step from the new screen and the original goal. The summary contains no typed arguments. OpenAI Realtime guidance uses typed requests only.

The tracker compares up to three recent single actions on identical frames. A repeated click or alternating sequence such as A, B, A, B can stall a request. Realtime withholds the repeat, requests another approach, and pauses on a further blocked proposal. Gemini retains its existing duplicate filter and stops alternating loops. A changed frame resets this history. Even an unrelated animation can change the pixels, so keep the overall step limit. A stale target can trigger up to two re-observations per request. Reviewed stale errors marked answered are terminal. No input is automatically replayed.

Spatial pointing accepts leftmost, rightmost, topmost and bottommost in English. Exact full labels take precedence. The accessibility and OCR paths require at least two eligible candidates and a 12/1000 separation between the leading centers on the requested axis. These rules only place markers.

Run node --test test/launch.test.js test/gemini.test.js test/realtime.test.js test/pointing-pool.test.js for targeted regression coverage. Live evaluation should include a warm and cold app launch, changing displays mid-request, a delayed menu, two identically named buttons and an interruption during recovery. Use a disposable profile and measure success separately from time.

## Phases 4 and 5 — Voice interaction and Windows testing

Local English speech uses the existing 260 ms minimum silence for a complete window action with a target or the word “window”, and for an explicit “Stop listening”. A bare “Stop” can start a longer sentence. The listening timer is only a lower bound. Local recognition must also finish. On a slow server, an interruption holds the current work without queuing a speculative preview before the final transcript. Gemini Live uses its speech boundary and transcript for standalone Stop. This change does not enable cloud transcription in OpenAI Realtime.

The Windows packaged Whisper server uses half the available logical CPUs, bounded to two through eight threads. After a slow warm-up, short English PCM clips use 896 encoder positions. Smaller windows misheard the synthetic workflow fixture during tuning. No samples are cut. Other languages retain their existing context sizing.

### Reproduce on Windows

With the Windows Whisper build in vendor/whisper/win-x64, run the following from the repository root. The replay uses synthetic speech only. The Electron benchmark uses its own hidden document and temporary profile.

```powershell
foreach ($voice in 'Microsoft David Desktop','Microsoft Zira Desktop') {
  $env:OPENSKY_VOICE = $voice
  npm.cmd run bench:voice -- --synthesize
  npm.cmd run bench:voice
}
Remove-Item Env:OPENSKY_VOICE
npm.cmd run bench:desktop:window -- vendor/whisper/win-x64
npm.cmd run test:whisper
npm.cmd run check
```

### Local observations

The verified upstream 0.9.16 Windows x64 package supplied the speech components. The model matched the checksum in app/whisper.js. The benchmark used Electron 45.7.0. Audio was streamed at 16 kHz in 20 ms blocks into Speech with an English recognizer. Each voice ran eight cases once. The median covers five short commands per voice and excludes the compound, correction and busy-interruption cases.

| Voice | Correct outcomes | Short command median | Stop during simulated work |
| --- | ---: | ---: | ---: |
| Microsoft David Desktop | 8/8 | 846 ms | 839 ms |
| Microsoft Zira Desktop | 8/8 | 807 ms | 834 ms |

Timing starts at the last loud block and ends when a local transcript is classified. It excludes speech synthesis, cold launch, desktop input and rendering. The compound command was checked for intact routing to conversation. No provider executed the search. In the final hidden Electron run all 20 fixture cases passed with zero wrong actions and zero false pauses. Spoken report replay, approval, cancellation, replacement, inventory and motion checks also passed. Both speech executables passed the real server integration checks. The full automated suite passed 1,649 tests with nine skips.

The replay cannot establish microphone quality, accent or room-noise accuracy, cloud latency, general desktop task completion or equivalence to Skydive. The application installed outside this checkout was left unchanged.
