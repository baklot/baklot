import { spawn } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

/**
 * A deterministic recognizer for tests that need a transcript but are not about recognition. The real recognizer (whisper.cpp
 * with the large model) takes tens of seconds a clip on a CPU-only runner; tests of the review media, the player and the
 * stage's calls make dozens of clips. Only the recognizer and the voice-activity tool are replaced: the decoder, ffmpeg, the
 * framing, the digests and the word-time checks all run for real, so the transcript still goes through the production path.
 * The tests that are about recognition (inspection-transcribe.test.ts) keep the real models.
 */
const TOKENS = [
  { text: " Hello", offsets: { from: 100, to: 400 }, p: 0.9 },
  { text: ",", offsets: { from: 400, to: 410 }, p: 0.8 },
  { text: " world", offsets: { from: 450, to: 900 }, p: 0.7 },
  { text: "!", offsets: { from: 900, to: 910 }, p: 0.8 },
];
/** Synthetic sine cues used by the editorial lane, not speech recognition. */
export type FakeToneCue = { readonly frequency: number; readonly fromMs: number; readonly toMs: number; readonly text: string };


export interface FakeSpeech {
  /** Pass to startStudioLocalStack as `inspectionSpawn`. */
  readonly spawn: typeof spawn;
  setToneCues(cues: readonly FakeToneCue[] | null): void;
  dispose(): Promise<void>;
}

async function executable(path: string, source: string): Promise<void> {
  await writeFile(path, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  await chmod(path, 0o755);
}

export async function fakeSpeech(): Promise<FakeSpeech> {
  const dir = await mkdtemp(join(tmpdir(), "studio-fake-speech-"));
  await executable(join(dir, "whisper-cli"), `
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("whisper.cpp version: 1.9.5"); process.exit(0); }
const cues = process.env.STUDIO_FAKE_TONE_CUES === undefined ? null : JSON.parse(process.env.STUDIO_FAKE_TONE_CUES);
let tokens = ${JSON.stringify(TOKENS)};
if (cues !== null) {
  const wav = readFileSync(args[args.indexOf("-f") + 1]);
  let offset = 12, data = null, format = null;
  while (offset + 8 <= wav.length) {
    const id = wav.toString("ascii", offset, offset + 4), length = wav.readUInt32LE(offset + 4);
    if (offset + 8 + length > wav.length) throw new Error("truncated fake speech input");
    if (id === "fmt ") format = { encoding: wav.readUInt16LE(offset + 8), channels: wav.readUInt16LE(offset + 10), rate: wav.readUInt32LE(offset + 12), bits: wav.readUInt16LE(offset + 22) };
    if (id === "data") data = wav.subarray(offset + 8, offset + 8 + length);
    offset += 8 + length + (length % 2);
  }
  if (!data || !format || format.encoding !== 1 || format.channels !== 1 || format.bits !== 16) throw new Error("fake speech needs mono PCM");
  const samples = data.length / 2, durationMs = samples * 1000 / format.rate;
  tokens = [];
  for (const cue of cues) {
    const endMs = Math.min(cue.toMs, durationMs);
    if (endMs - cue.fromMs < 250) continue;
    const words = cue.text.trim().split(/\\s+/).filter(Boolean), step = (endMs - cue.fromMs - 200) / words.length;
    words.forEach((word, index) => {
      const from = Math.round(cue.fromMs + 100 + index * step), to = Math.round(cue.fromMs + 100 + (index + 1) * step);
      const middle = (from + to) / 2;
      const start = Math.max(0, Math.floor((middle - 30) * format.rate / 1000));
      const end = Math.min(samples, Math.floor((middle + 30) * format.rate / 1000));
      if (end <= start) return;
      let real = 0, imaginary = 0;
      for (let i = start; i < end; i++) {
        const value = data.readInt16LE(i * 2) / 32768, angle = 2 * Math.PI * cue.frequency * i / format.rate;
        real += value * Math.cos(angle); imaginary += value * Math.sin(angle);
      }
      if (Math.hypot(real, imaginary) / (end - start) >= 0.001) tokens.push({ text: " " + word, offsets: { from, to }, p: 0.9 });
    });
  }
}
writeFileSync(args[args.indexOf("-of") + 1] + ".json", JSON.stringify({ transcription: [{ tokens }] }));
`);
  await executable(join(dir, "whisper-vad-speech-segments"), `
console.log("Detected 1 speech segments:\\nSpeech segment 0: start = 0.10, end = 0.95");
`);
  let toneCues: readonly FakeToneCue[] | null = null;
  const withFakeTools = ((command: string, args: readonly string[], options?: object) => {
    const env = { ...(options as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? process.env };
    if (toneCues !== null) env.STUDIO_FAKE_TONE_CUES = JSON.stringify(toneCues);
    env.PATH = `${dir}${delimiter}${env.PATH ?? ""}`;
    return spawn(command, args as string[], { ...options, env } as Parameters<typeof spawn>[2]);
  }) as typeof spawn;
  return { spawn: withFakeTools, setToneCues: (cues) => { toneCues = cues; }, dispose: () => rm(dir, { recursive: true, force: true }) };
}
