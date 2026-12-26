const { spokenStop } = require("./languages");
const { Progress } = require("./controls/progress");
const { checkIntent, compound } = require("./controls/intent");
const { isDeepStrictEqual } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  validate,
  local,
  modelTool,
  modelSteps,
  oneAtATime,
} = require("./commands");
const { matchLabel, readWords } = require("./pointing");
const { isLoud } = require("./speech");
const { google, router, nextStep, spokenAgain } = require("./gemini-wire");
const { liveModels } = require("./providers");
const { googleLocationError } = require("./trouble");
const { ProxiedSocket } = require("./proxy");

const jpeg = "data:image/jpeg;base64,";
const frameInterval = 1000;
// Google can split a word as easily as it splits two words. Only restore
// a space at a transcript boundary if the visible text for this same turn
// agrees character for character. Never use it to interpret a command.
const spacingLimit = 16384;
function finalReply({ reply, written, splits }) {
  if (!written || !splits?.size || written.length <= reply.length) return reply;
  let at = 0;
  for (let i = 0; i < written.length; i++) {
    if (written[i] === reply[at]) at++;
    else if (written[i] !== " " || written[i - 1] === " " || !splits.has(at))
      return reply;
  }
  return at === reply.length ? written : reply;
}

// Before the socket opens, a transport error says nothing about the API key.
// Match only known codes. The error text can contain a credential or URL.
function openingFailure(code) {
  switch (code) {
    case "ECONNREFUSED":
      return "The Gemini Live connection was refused. Check your network or proxy settings.";
    case "ENETUNREACH":
    case "EHOSTUNREACH":
    case "ENETDOWN":
      return "Could not reach Gemini Live. Check your network or proxy settings.";
    case "CERT_NOT_YET_VALID":
    case "CERT_HAS_EXPIRED":
    case "CERT_REVOKED":
    case "CERT_UNTRUSTED":
    case "CERT_REJECTED":
    case "CERT_SIGNATURE_FAILURE":
    case "DEPTH_ZERO_SELF_SIGNED_CERT":
    case "SELF_SIGNED_CERT_IN_CHAIN":
    case "UNABLE_TO_GET_ISSUER_CERT":
    case "UNABLE_TO_GET_ISSUER_CERT_LOCALLY":
    case "UNABLE_TO_VERIFY_LEAF_SIGNATURE":
    case "ERR_TLS_CERT_ALTNAME_INVALID":
      return "Could not verify the Gemini Live server certificate. Check your device clock or contact your network administrator.";
    default:
      return "Gemini Live connection failed. Try again.";
  }
}

// One capture at a time. Skip unchanged background frames.
// A tool result must never be paired with a frame taken before the action.
class ScreenStream {
  constructor(frame, send, error, displayVersion = () => 0) {
    this.frame = frame;
    this.displayVersion = displayVersion;
    this.send = send;
    this.error = error;
    this.lastSent = -Infinity;
    this.controller = new AbortController();
  }
  close() {
    clearTimeout(this.timer);
    this.controller.abort();
    this.previous = null;
  }
  async update(inline = false) {
    const { signal } = this.controller;
    // An ordered tool response needs a new frame now. Cancel only the
    // background rate-limit wait, never a capture or a provider limit.
    if (inline) this.background?.abort();
    while (this.reading) await this.reading;
    if (signal.aborted) return;
    clearTimeout(this.timer);
    this.background = inline ? null : new AbortController();
    this.reading = this.capture(
      this.background
        ? AbortSignal.any([signal, this.background.signal])
        : signal,
      inline,
    );
    try {
      return await this.reading;
    } finally {
      this.background = null;
      this.reading = null;
      if (!signal.aborted && this.continuous)
        this.timer = setTimeout(
          () => this.update().catch(this.error),
          frameInterval,
        );
    }
  }
  async capture(signal, inline, retry = true) {
    const version = this.displayVersion();
    // followScreen may intentionally switch monitors at the start of a read.
    // Discard the ambiguous sample and allow one stable recapture.
    const changed = () => !signal.aborted && version !== this.displayVersion();
    const recapture = () => {
      if (retry) return this.capture(signal, inline, false);
      throw Error("Paused · The target changed. Ask again.");
    };
    let frame = await this.frame(this.continuous);
    if (changed()) return recapture();
    // Matching pixels on two screens don't make them the same target.
    const unchanged = () =>
      this.previous === frame && this.version === this.displayVersion();
    // Gemini's ordered content and tool responses accept an inline image.
    // This keeps a new observation tied to the exact request that needs it.
    if (inline && !signal.aborted) {
      if (!frame?.startsWith(jpeg))
        throw Error("Missing Gemini Live screen frame.");
      this.previous = frame;
      this.version = this.displayVersion();
      return frame.slice(jpeg.length);
    }
    if (signal.aborted || !frame || unchanged()) return;
    const wait = this.lastSent + frameInterval - performance.now();
    if (wait > 0) {
      // A just-completed action may still have the same view. In that case
      // we already returned above, without holding up the tool response.
      await delay(Math.ceil(wait), null, { signal }).catch(() => {});
      if (signal.aborted) return;
      frame = await this.frame(this.continuous);
      if (changed()) return recapture();
    }
    if (signal.aborted || !frame || unchanged()) return;
    if (!frame.startsWith(jpeg))
      throw Error("Gemini Live needs a JPEG screen frame.");
    this.send(frame.slice(jpeg.length));
    this.lastSent = performance.now();
    this.previous = frame;
    this.version = this.displayVersion();
  }
}

class Gemini {
  constructor(key, callbacks, Socket = ProxiedSocket) {
    Object.assign(this, callbacks);
    this.Socket = Socket;
    this.direct = this.provider === "gemini";
    if (!liveModels[this.provider]?.includes(this.model))
      throw Error("Choose a Gemini Live model in Settings.");
    if (
      !key ||
      (!this.direct && !key.startsWith("sk-or-")) ||
      (this.direct && key.startsWith("sk-"))
    )
      throw Error(
        this.direct
          ? "Add a Google Gemini API key in Settings."
          : "Add an OpenRouter API key in Settings.",
      );
    this.wire = (this.direct ? google : router)(
      key,
      this.model,
      this.preferences,
      modelTool(this),
    );
    this.rate = this.wire.rate;
    this.seen = new Set();
    this.resumes = 0;
    this.openedAt = null;
  }
  async voiceReady() {
    await this.connect();
  }
  connect() {
    if (this.closed) return Promise.resolve();
    return (this.connection ??= this.open());
  }
  open(retry = true) {
    return new Promise((resolve, reject) => {
      const { url, headers } = this.wire;
      const ws = (this.ws = new this.Socket(url, {
        headers,
        perMessageDeflate: false,
        handshakeTimeout: 10000,
      }));
      const current = () => !this.closed && ws === this.ws;
      const fail = (message) => {
        if (!current()) return;
        if (this.ready) this.fail(message);
        else {
          reject(Error(message));
          this.disconnect();
        }
      };
      const setup = () => this.send(this.wire.setup(this.handle));
      this.finishConnect = resolve;
      this.timeout = setTimeout(
        () => fail("Gemini Live connection timed out."),
        15000,
      );
      const retryHandshake = () => {
        // No session was established, so no input or action is replayed.
        this.finishConnect = null;
        this.disconnect({ keepDeadline: true });
        const retrying = delay(400).then(() =>
          this.closed || this.connection !== retrying
            ? undefined
            : this.open(false),
        );
        this.connection = retrying;
        resolve(retrying);
      };
      let opened = false;
      ws.on("open", () => {
        opened = true;
        if (current() && this.direct) setup();
      });
      ws.on("error", (error) => {
        if (!current()) return;
        // The socket URL may contain a key. Never display the raw error.
        // ws emits a code-less handshake timeout before the setup timer fires.
        if (
          !opened &&
          (error?.code === "ETIMEDOUT" ||
            error?.message === "Opening handshake has timed out")
        )
          return fail("Gemini Live connection timed out.");
        switch (error?.code) {
          case "ECONNRESET":
            if (retry && !opened) return retryHandshake();
            if (this.resumeOnDrop()) return;
            return fail(
              "Gemini Live connection was reset. Check your network and try again.",
            );
          case "ENOTFOUND":
          case "EAI_AGAIN":
            return fail(
              "Could not resolve the Gemini Live server. Check your network and DNS.",
            );
          default:
            if (!opened) {
              const message = openingFailure(error?.code);
              return fail(this.tr?.(message) ?? message);
            }
            fail(
              "Gemini Live connection failed. Check your network and API key.",
            );
        }
      });
      ws.on("unexpected-response", (_, res) => {
        res.resume();
        if (!current()) return;
        if (retry && res.statusCode === 503) return retryHandshake();
        fail(
          {
            401: "Check your Gemini Live provider key.",
            402: "OpenRouter needs more credits.",
            403: "Check your API key and access to this Live model.",
            429: "Gemini Live rate limit reached. Try again shortly.",
            503: "Gemini Live is temporarily unavailable. Try again shortly.",
          }[res.statusCode] ||
            "Gemini Live refused the connection (" + res.statusCode + ").",
        );
      });
      ws.on("close", (code, reason) => {
        if (!current()) return;
        if (this.direct && code === 1007) {
          const message = googleLocationError(reason?.toString());
          if (message) return fail(this.tr?.(message) ?? message);
        }
        if (code !== 1008 && code !== 1007 && this.resumeOnDrop()) return;
        fail(
          code === 1008 || code === 1007
            ? "Check your API key and access to " + this.model + "."
            : "Gemini Live disconnected. Start again to reconnect.",
        );
      });
      ws.on("message", (data) => {
        if (!current()) return;
        let event;
        try {
          event = this.wire.read(JSON.parse(data));
        } catch {
          return fail("Invalid Gemini Live message.");
        }
        if (event.error)
          return fail(
            "Gemini Live request failed. Check model access and quota.",
          );
        if (event.setup) return setup();
        if (event.ready && !this.ready) {
          clearTimeout(this.timeout);
          this.ready = true;
          this.liveProbe?.("google-setup-complete");
          this.openedAt = performance.now();
          this.finishConnect = null;
          this.screen = new ScreenStream(
            // Whether somebody asked for something, or it's only listening.
            (background) => this.frame(background, !!this.turn),
            (data) => this.send(this.wire.image(data)),
            (e) => fail(e.message),
            this.displayVersion,
          );
          if (this.streaming) this.startVideo();
          resolve();
          return;
        }
        if (this.ready) this.receive(event).catch((e) => fail(e.message));
      });
    });
  }
  send(message) {
    if (this.ws?.readyState === 1) this.ws.send(JSON.stringify(message));
  }
  startVideo() {
    const screen = this.screen;
    screen.continuous = true;
    screen.update().catch((e) => {
      if (screen === this.screen) this.fail(e.message);
    });
  }
  audio(bytes) {
    if (this.closed || !this.ready) return;
    const data = Buffer.from(bytes);
    if (data.length !== this.rate / 25) return;
    if (!this.streaming) {
      this.streaming = true;
      this.liveProbe?.("microphone-stream");
      this.startVideo();
    }
    // Bound the backlog on a slow uplink. Acting on seconds-old input is unsafe.
    if (this.ws.bufferedAmount > 1024 * 1024)
      return this.fail("Gemini Live upload stalled. Check your connection.");
    if (this.liveProbe && !this.detectedSound && isLoud(data)) {
      this.detectedSound = true;
      this.liveProbe("audio-level-detected");
    }
    this.send(this.wire.audio(data.toString("base64")));
    // OpenRouter can deliver speech_stopped without a speech_started event.
    // Cancel a running batch locally while the provider detects the new turn.
    if (!this.direct && this.turn) {
      this.loud = isLoud(data) ? this.loud + 1 : 0;
      if (this.loud >= 4) this.barge();
    }
  }
  begin() {
    this.turn?.controller.abort();
    const turn = (this.turn = {
      progress: new Progress(),
      rounds: 0,
      again: 0,
      reply: "",
      controller: new AbortController(),
    });
    this.loud = 0;
    this.arm();
    this.prepare?.();
    this.status("Thinking…");
    this.deadline(turn);
    return turn;
  }
  // Count only pauses after delivered characters. Reserving time for the
  // whole string would also extend approval waits and stalled actions.
  typingPause(ms) {
    if (this.turn?.pending) this.turn.pacing += ms;
  }
  deadline(turn) {
    clearTimeout(this.timer);
    turn.pacing = 0;
    const expire = () => {
      if (this.turn !== turn) return;
      if (turn.pacing) {
        this.timer = setTimeout(expire, turn.pacing);
        turn.pacing = 0;
        return;
      }
      this.fail("Gemini Live timed out. Start again to retry.");
    };
    this.timer = setTimeout(expire, 30000);
  }
  async ask(text) {
    if (this.closed) return;
    const turn = this.begin();
    turn.preparing = true;
    await this.connect();
    if (this.turn !== turn) return;
    const data = await this.screen.update(this.direct);
    if (this.turn !== turn) return;
    if (!this.screen.previous?.startsWith(jpeg))
      throw Error("Gemini Live needs a JPEG screen frame.");
    this.expect(turn, text);
    const frame = this.screen.previous;
    const hint = this.observe && (await this.observe(frame));
    if (this.turn !== turn) return;
    turn.progress.observe(frame);
    turn.invoke = this.bind?.(frame);
    turn.observed = true;
    turn.preparing = false;
    turn.asked = text;
    for (const message of this.wire.text(
      hint ? hint + "\n" + text : text,
      data,
    ))
      this.send(message);
  }
  // Partial speech can preaim. Only a completed utterance may arm local input.
  expect(turn, raw) {
    if (turn.rounds || typeof raw !== "string") return;
    const text = raw
      .trim()
      .replace(/[.!?]+$/, "")
      .trim();
    turn.request = text;
    const step = local(text, this.language);
    // On Windows, let visual tab actions (new_tab / clicking '+') run without
    // forcing a silent Ctrl+T shortcut.
    const newTab =
      process.platform !== "win32" &&
      step?.action === "press" &&
      step.text === "primary+t";
    turn.builtin =
      step?.action === "scroll" || newTab || /^press space$/i.test(text)
        ? step
        : null;
    // Skydive-like speed: start gliding the visible pointer immediately
    // (never clicks) AND dispatch exact, safe, single-step Windows commands
    // locally after a brief debounce instead of waiting 2-3 seconds for
    // Gemini's cloud tool-call round-trip.
    if (
      this.preaim &&
      step &&
      ["open", "close_tab", "new_tab", "window_action"].includes(step.action)
    ) {
      const aimKey = `${step.action}:${step.text || ""}`;
      if (turn.aimKey !== aimKey) {
        turn.aimKey = aimKey;
        Promise.resolve(this.preaim(step)).catch(() => {});
      }
    }
    const fastActions = [
      "open",
      "window_action",
      "new_tab",
      "close_tab",
      "page_action",
    ];
    const canFast =
      process.platform === "win32" &&
      this.direct &&
      this.streaming &&
      typeof this.act === "function" &&
      !turn.rounds &&
      !turn.pending &&
      !turn.answered &&
      !this.speaking &&
      step &&
      fastActions.includes(step.action) &&
      turn.speechEnded &&
      !compound(text);
    clearTimeout(turn.fastTimer);
    turn.fastTimer = null;
    if (turn.cancelFast) {
      turn.controller.signal.removeEventListener("abort", turn.cancelFast);
      turn.cancelFast = null;
    }
    if (canFast) {
      const waitMs = step.action === "open" ? 220 : 160;
      const cancelFast = () => {
        clearTimeout(turn.fastTimer);
        turn.fastTimer = null;
      };
      const runFast = () => {
        if (
          this.turn !== turn ||
          turn.controller.signal.aborted ||
          turn.rounds ||
          turn.pending ||
          turn.answered ||
          this.speaking
        )
          return;
        turn.fastTimer = null;
        if (
          !turn.requestFrame ||
          turn.requestVersion !== this.screen.displayVersion()
        )
          return;
        turn.rounds = 1;
        turn.pending = new Set(["local-fast"]);
        this.liveProbe?.("local-dispatch");
        turn.controller.signal.removeEventListener("abort", cancelFast);
        turn.cancelFast = null;
        Promise.resolve(this.act([step], true))
          .then((out) => {
            if (this.turn !== turn || turn.controller.signal.aborted) return;
            turn.controller.abort();
            this.turn = null;
            clearTimeout(this.timer);
            this.done(typeof out === "string" && out ? out : "Done");
            this.renewIfIdle();
          })
          .catch((err) => {
            if (this.turn !== turn || turn.controller.signal.aborted) return;
            turn.controller.abort();
            this.turn = null;
            clearTimeout(this.timer);
            this.done(err?.message || "Could not complete that action.");
            this.renewIfIdle();
          });
      };
      turn.cancelFast = cancelFast;
      turn.controller.signal.addEventListener("abort", cancelFast, {
        once: true,
      });
      turn.fastTimer = setTimeout(runFast, waitMs);
    }
    turn.target = /^(?:point (?:at|to)|highlight) (?:the )?(.{1,120})$/i.exec(
      text,
    )?.[1];
    const frame = turn.requestFrame ?? this.screen?.previous;
    if (turn.target && frame) {
      turn.reading = this.findLabel(
        frame,
        turn.target,
        turn.controller.signal,
        turn,
      );
    }
  }
  // Transcript fragments refine the target on one frame. Read its words once
  // per turn, so the cache ends with the turn.
  findLabel(frame, text, signal, turn = {}) {
    if (turn.ocr?.frame !== frame)
      turn.ocr = { frame, words: this.readWords(frame, signal) };
    return turn.ocr.words.then(
      (r) => r && matchLabel(r.words, text, r.width, r.height),
    );
  }
  readWords(frame, signal) {
    return readWords(frame, signal);
  }
  async receive(e) {
    if (e.resume) this.handle = e.resume.resumable ? e.resume.newHandle : null;
    if (e.renew) {
      this.renew = true;
      return this.renewIfIdle();
    }
    if (e.cost != null) this.cost?.(e.cost);
    if (e.started) this.liveProbe?.("speech-start");
    if (e.speechEnded) this.liveProbe?.("speech-end");
    if (e.calls?.length) this.liveProbe?.("google-tool-proposal");
    if (e.started) this.speaking = true;
    // The picture after a step can cut Google off in the middle of a sentence.
    // Nobody spoke then, and the answer to that picture is still to come.
    if (e.interrupted && !e.started && this.turn?.handed) {
      this.turn.reply = "";
      this.turn.written = this.turn.splits = undefined;
      return;
    }
    if (
      e.started ||
      e.interrupted ||
      e.cancelled?.some((id) => this.turn?.pending?.has(id))
    ) {
      this.barge();
      return;
    }
    if (e.spoken && this.streaming) {
      this.speaking = false;
      if (!this.turn) {
        // Video keeps arriving during recognition and planning. A newer
        // layout cannot confirm the target of the first spoken action.
        const turn = this.begin();
        turn.requestFrame = this.screen?.previous;
        turn.requestVersion = this.screen?.version;
      }
    }
    const turn = this.turn;
    // Never let a frame, a greeting or a late response initiate desktop input.
    if (!turn || turn.preparing) return;
    if (e.speechEnded) turn.speechEnded = true;
    if (e.transcript && this.streaming) {
      // Google streams input transcription in fragments; OpenRouter sends it whole.
      if (!turn.heard) this.liveProbe?.("google-transcript");
      turn.heard = this.direct
        ? (turn.heard || "") + e.transcript
        : e.transcript;
    }
    if ((e.transcript || e.speechEnded) && turn.heard) {
      if (
        this.stopListening &&
        (!this.direct || turn.speechEnded) &&
        spokenStop(turn.heard)
      ) {
        turn.controller.abort();
        clearTimeout(this.timer);
        this.turn = null;
        this.stopListening();
        return;
      }
      this.expect(turn, turn.heard);
    }
    if (e.delta || e.visible || e.calls?.length) turn.answered = true;
    if (e.visible && turn.written !== null) {
      const text = (turn.written ?? "") + e.visible;
      turn.written = text.length <= spacingLimit ? text : null;
    }
    if (e.delta) {
      if (!turn.reply) this.liveProbe?.("google-response");
      if (this.direct && turn.reply && turn.reply.length < spacingLimit)
        (turn.splits ??= new Set()).add(turn.reply.length);
      turn.reply += e.delta;
      this.status(turn.reply);
      // Audio playback can outlast the transcript by more than a second.
      if (!turn.previewed && !turn.rounds && turn.reply.trim()) {
        turn.previewed = true;
        this.preview?.(turn.reply);
      }
      this.deadline(turn);
    }
    if (e.calls?.length) return this.execute(turn, e.calls);
    if (e.done) {
      // Native NON_BLOCKING tools close the originating model turn before
      // generating a follow-up. The router folds the calls into response.done.
      if (turn.toolTurn) {
        turn.toolTurn = turn.handed = turn.answered = false;
        return;
      }
      if (turn.pending) return;
      // Google sometimes loses a whole answer, even one with a step in it.
      // It sent nothing to do then, so it can decide again on a new picture.
      const lost = this.direct && !turn.answered;
      if (turn.heard?.trim()) turn.asked ??= spokenAgain;
      if (lost && turn.asked && turn.again < 2) return this.again(turn);
      turn.controller.abort();
      this.turn = null;
      clearTimeout(this.timer);
      if (!lost) this.done(finalReply(turn).trim() || "Done");
      else if (turn.rounds) this.done("Paused. Ask to continue.");
      // Without any words it was only a noise.
      else this.missed(!turn.asked);
      this.renewIfIdle();
    }
  }
  // A new picture for the AI, with what may be shared about it.
  async look(turn) {
    const data = await this.screen.update(this.direct);
    if (this.turn !== turn) return;
    const frame = this.screen.previous;
    const hint = this.observe && (await this.observe(frame));
    if (this.turn !== turn) return;
    turn.progress.observe(frame);
    turn.invoke = this.bind?.(frame);
    return { data, hint };
  }
  async again(turn) {
    turn.again++;
    this.deadline(turn);
    const view = await this.look(turn);
    if (!view) return;
    // The next answer is about this picture, not about the one at the start.
    turn.observed = true;
    turn.requestFrame = turn.requestVersion = undefined;
    this.expect(turn, turn.heard ?? turn.asked);
    const { hint, data } = view;
    const text = hint ? hint + "\n" + turn.asked : turn.asked;
    for (const message of this.wire.text(text, data)) this.send(message);
  }
  renewIfIdle() {
    if (!this.renew || this.turn || this.speaking || this.closed) return;
    this.renew = false;
    this.resumes = 0;
    this.disconnect();
    this.connect().catch((err) => this.fail(err.message));
  }
  // Automatically resume a dropped Google Live session when we have a
  // resumption handle, capped so repeated drops never loop.
  resumeOnDrop() {
    if (!this.direct || !this.ready || !this.handle || this.closed)
      return false;
    if (this.openedAt != null && performance.now() - this.openedAt >= 30000)
      this.resumes = 0;
    if (this.resumes >= 2) return false;
    this.resumes++;
    const active = this.turn;
    if (active) {
      active.controller.abort();
      this.turn = null;
      clearTimeout(this.timer);
      this.cancel?.();
    }
    this.speaking = false;
    this.renew = false;
    this.disconnect();
    const reconnecting = new Promise((resolve, reject) => {
      this.finishConnect = resolve;
      this.resumeTimer = setTimeout(() => {
        this.resumeTimer = null;
        if (this.closed || this.connection !== reconnecting) return resolve();
        this.open(false).then(resolve, reject);
      }, 400);
    });
    this.connection = reconnecting;
    reconnecting.catch((err) => {
      if (!this.closed) this.fail(err.message);
    });
    if (active) this.done("Paused. Ask to continue.");
    return true;
  }
  async execute(turn, calls) {
    clearTimeout(turn.fastTimer);
    turn.fastTimer = null;
    if (turn.pending?.has("local-fast")) return;
    if (calls.every((c) => this.seen.has(c.id))) return;
    const single = !!(turn.builtin || turn.target);
    if (single && turn.pending) return;
    // It can also send the next call while the first one still runs. The result
    // of the first one brings the new picture.
    if (turn.pending && this.bind && turn.rounds + calls.length <= 20) {
      const early = calls.filter(({ id }) => id && !this.seen.has(id));
      turn.rounds += early.length;
      for (const { id } of early) this.seen.add(id);
      const results = early.map(({ id, name }) => ({
        id,
        name,
        response: { output: oneAtATime },
      }));
      for (const message of this.wire.results(results, null, true))
        this.send(message);
      return;
    }
    if (turn.pending || turn.rounds + calls.length > 20)
      throw Error("Paused. Ask to continue.");
    const ids = new Set();
    const batches = calls.map((c) => {
      if (
        c.name !== "desktop" ||
        typeof c.id !== "string" ||
        !c.id ||
        ids.has(c.id) ||
        this.seen.has(c.id)
      )
        throw Error("Invalid Gemini Live tool call.");
      ids.add(c.id);
      return modelSteps(c.args?.steps, this, single ? null : turn.invoke);
    });
    if (!this.screen.previous)
      throw Error("Waiting for a screen image. Retry your request.");
    if (
      turn.requestFrame &&
      turn.requestVersion !== this.screen.displayVersion()
    )
      throw Error("Paused · The target changed. Ask again.");
    if (single) {
      const first = batches[0][0];
      if (turn.builtin) {
        if (first.action !== turn.builtin.action)
          throw Error("Action did not match the spoken command.");
        // Correct the command without dropping a reason to ask for review.
        const step = { ...turn.builtin };
        if (first.effect !== "none") step.effect = first.effect;
        batches[0] = validate([step]);
      } else if (!["label", "box"].includes(first.action)) {
        throw Error("A pointing request can only draw a marker.");
      } else batches[0] = [first];
    }
    const exactRequest = checkIntent(
      turn.request,
      batches.flat(),
      this.language,
    );
    // Live providers can retry an action with a new call ID before the
    // updated screen arrives. Don't apply an identical input twice.
    const comparison = batches.map(
      (steps) => turn.invoke?.forComparison?.(steps) ?? steps,
    );
    const repeat =
      batches.flat().some((s) => s.action !== "wait") &&
      isDeepStrictEqual(turn.previous, comparison);
    if (repeat && turn.skipped) {
      this.turn = null;
      clearTimeout(this.timer);
      this.done("Paused a repeated action. Ask to continue.");
      this.renewIfIdle();
      return;
    }
    turn.previous = comparison;
    turn.skipped = repeat;
    turn.pending = ids;
    turn.toolTurn = this.direct;
    turn.rounds += calls.length;
    for (const id of ids) this.seen.add(id);
    const results = [];
    try {
      // Live audio has no initial text turn. Keep the first lookup local.
      if (!turn.observed && this.observe) {
        const frame = turn.requestFrame ?? this.screen.previous;
        turn.requestFrame = null;
        await this.observe(frame, false);
        if (this.turn !== turn) return;
        turn.progress.observe(frame);
        turn.invoke = this.bind?.(frame);
        turn.observed = true;
      }
      for (const [i, steps] of batches.entries()) {
        const later = !repeat && !single && this.bind && i > 0;
        const skip = repeat || later || (i > 0 && single);
        let input = steps;
        if (!skip && turn.target && turn.reading) {
          const point = await turn.reading;
          if (this.turn !== turn) return;
          if (point)
            input = validate([
              { action: "label", text: turn.target, ...point },
            ]);
        }
        const already = turn.partly
          ? "The first part of this already ran, so nothing was sent now. Send only the rest."
          : "This action already ran. The duplicate was skipped. Stop and wait for a new request.";
        if (!skip && !single && turn.progress.check(comparison[i])) {
          this.turn = null;
          turn.controller.abort();
          clearTimeout(this.timer);
          this.done("Paused a repeated action. Ask to continue.");
          this.renewIfIdle();
          return;
        }
        const output = later
          ? oneAtATime
          : skip
            ? already
            : await (this.bind ? turn.invoke(input) : this.act(input)).catch(
                (err) => {
                  if (single || !this.bind || this.turn !== turn) throw err;
                  const recovery = turn.progress.recover(err);
                  turn.previous = null;
                  turn.requestFrame = null;
                  return recovery;
                },
              );
        if (this.turn !== turn) return;
        if (turn.invoke?.unsent?.()) {
          // Nothing ran, so it isn't done, and the same call isn't a repeat.
          if (single) throw Error("Paused · The target changed. Ask again.");
          turn.previous = null;
        } else if (!skip && !single && turn.previous)
          turn.progress.record(comparison[i]);
        results.push({
          id: calls[i].id,
          name: "desktop",
          response: { output: output || "Executed" },
        });
      }
      // It can send the same again because it heard that the rest is missing.
      turn.partly = results.some(({ response }) =>
        /\bnot sent\b/i.test(response.output),
      );
      // Skip the redundant screenshot round-trip only for standalone
      // single-step window/tab actions. Compound requests must continue to
      // the next screen and next step.
      const onlyAction =
        batches.length === 1 && batches[0].length === 1
          ? batches[0][0].action
          : null;
      // A click alone does not prove that the tab or page changed. Only
      // skip the next observation for a confirmed Windows result.
      const output = results[0]?.response?.output || "";
      const closed =
        onlyAction === "close" &&
        /^Clicked Close on .+ and closed it\.$/.test(output);
      const changedWindow =
        onlyAction === "window_action" &&
        /^(?:Visually clicked (?:minimize|maximize|restore) on .+|Restored .+|.+ is already (?:minimized|maximized|restored))\.$/.test(
          output,
        );
      const localVerified =
        turn.rounds === 1 &&
        !repeat &&
        !turn.partly &&
        !turn.invoke?.unsent?.() &&
        ((closed && (!turn.request || exactRequest)) ||
          (changedWindow && exactRequest));
      if (single || localVerified) {
        for (const message of this.wire.results(results, null, true))
          this.send(message);
        this.turn = null;
        turn.controller.abort();
        clearTimeout(this.timer);
        this.done(
          turn.target
            ? "Marked · " + turn.target
            : localVerified
              ? results[0].response.output
              : "Done",
        );
        this.renewIfIdle();
        return;
      }
      this.arm();
      const view = await this.look(turn);
      if (!view) return;
      const guidance = turn.progress.guidance(turn.request);
      if (guidance) results.at(-1).response.output += "\n" + guidance;
      if (view.hint) results.at(-1).response.output += "\n" + view.hint;
      turn.pending = null;
      this.deadline(turn);
      turn.answered = false;
      turn.again = 0;
      turn.asked = nextStep;
      // The answer that asked for these steps may still be going on.
      turn.handed = turn.toolTurn;
      for (const message of this.wire.results(results, view.data))
        this.send(message);
    } catch (e) {
      if (this.turn === turn) throw e;
    }
  }
  barge() {
    if (!this.turn) return;
    this.turn.controller.abort();
    this.turn = null;
    clearTimeout(this.timer);
    this.cancel();
    this.done("Listening…");
  }
  interrupt() {
    this.turn?.controller.abort();
    this.cancel();
    if (this.turn || this.speaking) {
      this.turn = null;
      this.speaking = false;
      this.handle = null;
      this.disconnect();
      if (this.streaming) this.connect().catch((e) => this.fail(e.message));
    }
  }
  disconnect({ keepDeadline = false } = {}) {
    clearTimeout(this.timeout);
    clearTimeout(this.resumeTimer);
    this.resumeTimer = null;
    if (!keepDeadline) clearTimeout(this.timer);
    this.screen?.close();
    this.screen = null;
    this.ready = false;
    this.connection = null;
    const ws = this.ws;
    this.ws = null;
    ws?.close();
    this.finishConnect?.();
    this.finishConnect = null;
  }
  close() {
    this.turn?.controller.abort();
    this.closed = true;
    this.turn = null;
    this.disconnect();
    this.handle = null;
  }
  fail(message) {
    if (this.closed) return;
    this.close();
    this.error(message);
  }
}
module.exports = { Gemini };
