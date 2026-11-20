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

export interface FakeSpeech {
  /** Pass to startStudioLocalStack as `inspectionSpawn`. */
  readonly spawn: typeof spawn;
  dispose(): Promise<void>;
}

async function executable(path: string, source: string): Promise<void> {
  await writeFile(path, `#!${process.execPath}\n${source}`, { mode: 0o755 });
  await chmod(path, 0o755);
}

export async function fakeSpeech(): Promise<FakeSpeech> {
  const dir = await mkdtemp(join(tmpdir(), "studio-fake-speech-"));
  await executable(join(dir, "whisper-cli"), `
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("whisper.cpp version: 1.9.5"); process.exit(0); }
writeFileSync(args[args.indexOf("-of") + 1] + ".json", ${JSON.stringify(JSON.stringify({ transcription: [{ tokens: TOKENS }] }))});
`);
  await executable(join(dir, "whisper-vad-speech-segments"), `
console.log("Detected 1 speech segments:\\nSpeech segment 0: start = 0.10, end = 0.95");
`);
  const withFakeTools = ((command: string, args: readonly string[], options?: object) => {
    const env = { ...(options as { env?: NodeJS.ProcessEnv } | undefined)?.env ?? process.env };
    env.PATH = `${dir}${delimiter}${env.PATH ?? ""}`;
    return spawn(command, args as string[], { ...options, env } as Parameters<typeof spawn>[2]);
  }) as typeof spawn;
  return { spawn: withFakeTools, dispose: () => rm(dir, { recursive: true, force: true }) };
}
