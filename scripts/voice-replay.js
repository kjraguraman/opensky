// Stream synthetic speech into the production local pipeline at 20 ms cadence.
// No microphone, screen capture, desktop driver, or external model connection.
const { readFileSync, writeFileSync, mkdirSync } = require("node:fs");
const { resolve, join } = require("node:path");
const { setTimeout: wait } = require("node:timers/promises");
const { Speech, isLoud } = require("../app/speech");
const { WhisperServer } = require("../app/whisper");
const { usePackagedWhisper, transcribe } = require("../app/local-services");
const { complete } = require("../app/complete");
const { LocalCommands } = require("../app/commands");
const { spokenStop } = require("../app/languages");
const say = require("./synthetic-speech");
const samples = [
  ["Scroll down", "scroll"],
  ["Open a new tab", "new_tab"],
  ["Minimize the window", "window_action"],
  ["Stop listening", "stop"],
  ["Could you please scroll down", "scroll"],
  ["Open a new tab and then search for blue flowers", "conversation"],
  ["Scroll down, no, scroll up", "corrected"],
  ["Stop listening", "interrupt"],
];
const voice = process.env.OPENSKY_VOICE || "default";
const cache = resolve(
  __dirname,
  "../node_modules/.cache/opensky-voice",
  voice.replace(/[^a-z0-9_-]/gi, "_"),
);
const file = (i) => join(cache, i + ".pcm");
async function replay(pcm, expected) {
  const local = new LocalCommands();
  const { promise, resolve: finish } = Promise.withResolvers();
  let last,
    starts = 0,
    submissions = 0;
  const speech = new Speech(
    () => {
      starts++;
    },
    async (audio, pending) => {
      try {
        submissions++;
        const text = await speech.transcript(
          audio,
          pending?.controller.signal ?? new AbortController().signal,
          pending,
        );
        const step = local.match(text, "en");
        const action = spokenStop(text)
          ? "stop"
          : (step?.action ?? "conversation");
        const ok =
          expected === "corrected"
            ? action === "scroll" && step.dy < 0
            : expected === "interrupt"
              ? action === "stop"
              : expected === "conversation"
                ? action === "conversation" && /blue flowers/i.test(text)
                : action === expected &&
                  (action !== "scroll" || step.dy > 0) &&
                  (action !== "window_action" || step.text === "minimize");
        finish({
          text,
          action,
          ms: Math.round(performance.now() - last),
          inferenceMs: Math.round(speech.took || 0),
          starts,
          ok: ok && !!text && starts === 1,
        });
      } catch (error) {
        finish({ error });
      }
    },
    undefined,
    16000,
    () => expected === "interrupt" && !starts,
  );
  speech.useLocalTranscription(
    (audio, signal) => transcribe(audio, fetch, signal, "en"),
    () => {},
    (text) => complete(text, local, "en"),
  );
  const data = Buffer.concat([Buffer.alloc(9600), pcm, Buffer.alloc(48000)]);
  const start = performance.now();
  for (let i = 0; i + 640 <= data.length; i += 640) {
    const block = data.subarray(i, i + 640);
    if (isLoud(block)) last = performance.now();
    speech.push(block);
    await wait(Math.max(1, start + i / 32 + 20 - performance.now()));
  }
  const timeout = setTimeout(
    () => finish({ error: Error("No utterance detected") }),
    4000,
  );
  try {
    const result = await promise;
    if (result.error) throw result.error;
    result.ok &&=
      submissions === 1 && starts === 1 && Number.isFinite(result.ms);
    return result;
  } finally {
    clearTimeout(timeout);
    speech.reset();
  }
}
async function main() {
  if (process.argv[2] === "--synthesize") {
    mkdirSync(cache, { recursive: true });
    samples.forEach(([text], i) =>
      writeFileSync(file(i), say(16000, text, process.env.OPENSKY_VOICE)),
    );
    return;
  }
  const server = new WhisperServer(
    resolve(process.argv[2] || "vendor/whisper/win-" + process.arch),
  );
  usePackagedWhisper(server);
  try {
    await server.start();
    const timings = [];
    for (const [i, [prompt, expected]] of samples.entries()) {
      const result = await replay(readFileSync(file(i)), expected);
      console.log(JSON.stringify({ voice, prompt, ...result }));
      if (i < 5 && result.ok) timings.push(result.ms);
      if (!result.ok) process.exitCode = 1;
    }
    timings.sort((a, b) => a - b);
    if (timings.length === 5)
      console.log(JSON.stringify({ voice, shortCommandMedianMs: timings[2] }));
  } finally {
    server.close();
  }
}
main().catch((e) => {
  console.error(e.message);
  process.exitCode = 1;
});
