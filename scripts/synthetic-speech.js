const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { tmpdir } = require("node:os");

// Generate PCM in memory. Pass text as data, never as PowerShell source.
function windowsSpeech(rate, prompt, voice) {
  const source = `$ErrorActionPreference='Stop'
 Add-Type -AssemblyName System.Speech
 $s=New-Object System.Speech.Synthesis.SpeechSynthesizer
 $buffer=New-Object System.IO.MemoryStream
 try {
  if ($env:OSKY_VOICE) { $s.SelectVoice($env:OSKY_VOICE) }
  $fmt=[System.Speech.AudioFormat.SpeechAudioFormatInfo]::new([int]$env:OSKY_RATE,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
  $s.SetOutputToAudioStream($buffer,$fmt)
  $s.Speak($env:OSKY_SAMPLE)
  [Console]::Write([Convert]::ToBase64String($buffer.ToArray()))
 } finally {$s.Dispose(); $buffer.Dispose()}`;
  return Buffer.from(
    execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-Command", source],
      {
        windowsHide: true,
        encoding: "ascii",
        maxBuffer: 4000000,
        timeout: 20000,
        env: {
          ...process.env,
          OSKY_VOICE: voice || "",
          OSKY_SAMPLE: prompt,
          OSKY_RATE: String(rate),
        },
      },
    ),
    "base64",
  );
}

function speech(rate, prompt, voice) {
  if (process.platform === "win32") return windowsSpeech(rate, prompt, voice);
  const dir = fs.mkdtempSync(path.join(tmpdir(), "opensky-speech-"));
  try {
    const raw = path.join(dir, "voice.aiff"),
      wav = path.join(dir, "voice.wav");
    execFileSync("/usr/bin/say", [
      ...(voice ? ["-v", voice] : []),
      "-o",
      raw,
      prompt,
    ]);
    execFileSync("/usr/bin/afconvert", [
      raw,
      "-f",
      "WAVE",
      "-d",
      "LEI16@" + rate,
      "-c",
      "1",
      wav,
    ]);
    const bytes = fs.readFileSync(wav);
    return bytes.subarray(bytes.indexOf("data") + 8);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
module.exports = speech;
