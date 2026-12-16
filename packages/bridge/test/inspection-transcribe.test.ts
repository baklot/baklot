import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { chmod, mkdtemp, readFile, rm, truncate, writeFile } from "node:fs/promises";
import { createServer, type Http2Server } from "node:http2";
import { once } from "node:events";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import { IsolatedMediaClient } from "../src/isolated-media.ts";
import { localInspectionRunner } from "../src/local-inspection.ts";
import { readTranscriptionResponse, runTranscribeTool, runTranscription, TRANSCRIBE_DURATION_TOLERANCE_MS, TRANSCRIBE_MAX_RESPONSE_BYTES, TRANSCRIBE_MAX_SOURCE_BYTES, type MeasuredTranscribeRequest } from "../src/inspection/transcribe.ts";
import { probeMediaDuration } from "../src/inspection/review-media.ts";
import { createInspectionServer, isServerHttp2Stream } from "../inspection-worker/server.ts";
import { SANDBOX_LAUNCHER, TRANSCRIBE_TIMEOUT_MS } from "../src/sandbox-launch.ts";

const decoder = resolve(import.meta.dir, "../inspection-worker/decode.ts");
const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
const model = join(homedir(), ".cache/whisper-models/ggml-large-v3-turbo-q5_0.bin");
const vadModel = join(homedir(), ".cache/whisper/ggml-silero-v5.1.2.bin");
const whisper = Bun.which("whisper-cli"), vad = Bun.which("whisper-vad-speech-segments");
const hasRealSpeech = existsSync(model) && existsSync(vadModel) && !!whisper && !!vad;
if (process.env["GITHUB_ACTIONS"] === "true" && process.platform === "linux" && !hasRealSpeech) {
 throw new Error("Linux CI requires both Whisper tools and the pinned speech models");
}

interface DecoderServer {
 readonly server: Http2Server;
 readonly url: string;
 readonly metadata: () => unknown;
 readonly received: () => Buffer;
}

function command(executable: string, args: string[]): Buffer {
 const result = spawnSync(executable, args, { maxBuffer: 4 * 1024 * 1024 });
 if (result.error || result.status !== 0) throw new Error(`${executable} failed: ${result.error?.message ?? result.stderr.toString("utf8")}`);
 return result.stdout;
}
async function executable(path: string, source: string): Promise<void> {
 await writeFile(path, `#!${process.execPath}\n${source}`, { mode: 0o755 });
 await chmod(path, 0o755);
}
const normalTokens = [
 { text: " Hello", offsets: { from: 100, to: 400 }, p: 0.9 }, { text: ",", offsets: { from: 400, to: 410 }, p: 0.8 },
 { text: " world", offsets: { from: 450, to: 900 }, p: 0.7 }, { text: "!", offsets: { from: 900, to: 910 }, p: 0.8 },
];
async function fakeTools(dir: string, tokens = normalTokens): Promise<void> {
 await executable(join(dir, "whisper-cli"), `
import { writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("whisper.cpp version: 1.9.5"); process.exit(0); }
if (args[args.indexOf("-m") + 1] !== "/opt/whisper/ggml-large-v3-turbo-q5_0.bin") process.exit(2);
writeFileSync(args[args.indexOf("-of") + 1] + ".json", ${JSON.stringify(JSON.stringify({ transcription: [{ tokens }] }))});
`);
 await executable(join(dir, "whisper-vad-speech-segments"), `
const args = process.argv.slice(2);
if (args[args.indexOf("-vm") + 1] !== "/opt/whisper/ggml-silero-v5.1.2.bin") process.exit(2);
console.log("Detected 1 speech segments:\\nSpeech segment 0: start = 10.00, end = 95.00");
`);
}
async function realToolWrappers(dir: string): Promise<void> {
 for (const [name, binary] of [["whisper-cli", whisper], ["whisper-vad-speech-segments", vad]] as const) {
  if (!binary) throw new Error("Host speech tool unavailable");
  await executable(join(dir, name), `
import { spawnSync } from "node:child_process";
const mapping = ${JSON.stringify({ "/opt/whisper/ggml-large-v3-turbo-q5_0.bin": model, "/opt/whisper/ggml-silero-v5.1.2.bin": vadModel })};
const args = process.argv.slice(2).map(arg => mapping[arg] ?? arg);
const result = spawnSync(${JSON.stringify(binary)}, args, { stdio: "inherit" });
process.exit(result.status ?? 1);
`);
 }
}
async function fileDigest(path: string): Promise<string> {
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
 return hash.digest("hex");
}
/** A fixed, audible synthetic phrase made with espeak-ng, not the runner's speech service. */
async function spokenFixture(dir: string): Promise<{ path: string; meanVolume: number }> {
 const encoded = await readFile(join(import.meta.dir, "fixtures/spoken-hello.mp3.b64"), "utf8");
 const bytes = Buffer.from(encoded, "base64");
 expect(String(digest(bytes))).toBe("sha256:426898047f0152573b50116b3f72e327aaad57d49193291c90b8348669e72fef");
 const path = join(dir, "spoken.mp3");
 await writeFile(path, bytes);
 const heard = spawnSync("ffmpeg", ["-nostdin", "-i", path, "-af", "volumedetect", "-f", "null", "-"], { encoding: "utf8" });
 if (heard.error || heard.status !== 0) throw new Error(`speech fixture could not be measured: ${heard.error?.message ?? heard.stderr}`);
 const meanVolume = Number(/mean_volume:\s*(-?[0-9.]+) dB/.exec(heard.stderr)?.[1] ?? "NaN");
 expect(meanVolume, `speech fixture is inaudible (mean volume ${meanVolume} dB, ${bytes.length} bytes)`).toBeGreaterThan(-45);
 return { path, meanVolume };
}

async function observeRealTranscription<T>(label: string, run: () => Promise<T>): Promise<T> {
 const started = performance.now();
 console.log(`real transcription ${label}: started`);
 try {
  const result = await run();
  console.log(`real transcription ${label}: completed in ${Math.round(performance.now() - started)} ms`);
  return result;
 } catch (error) {
  console.error(`real transcription ${label}: failed after ${Math.round(performance.now() - started)} ms: ${error instanceof Error ? error.message : String(error)}`);
  throw error;
 }
}
async function decoderServer(path: string): Promise<DecoderServer> {
 const server = createServer();
 let metadata: unknown;
 let received = Buffer.alloc(0);
 server.on("stream", (stream, headers) => {
  received = Buffer.alloc(0);
  if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
  const encoded = String(headers["x-backlot-inspection"] ?? "");
  metadata = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  const child = spawn(process.execPath, ["run", decoder, encoded], { env: { ...process.env, PATH: `${path}:${process.env.PATH ?? ""}` }, stdio: ["pipe", "pipe", "pipe"] });
  const output: Buffer[] = [], errors: Buffer[] = [];
  stream.on("data", chunk => { received = Buffer.concat([received, Buffer.from(chunk)]); });
  child.stdout.on("data", chunk => output.push(Buffer.from(chunk)));
  child.stderr.on("data", chunk => errors.push(Buffer.from(chunk)));
  void pipeline(stream, child.stdin).catch(() => { });
  child.once("close", code => {
   if (stream.destroyed || stream.closed) return;
   stream.respond({ ":status": code === 0 ? 200 : 503, "content-type": "application/octet-stream" });
   stream.end(code === 0 ? Buffer.concat(output) : Buffer.concat(errors));
  });
 });
 server.listen(0, "127.0.0.1"); await once(server, "listening");
 const address = server.address();
 if (!address || typeof address === "string") throw new Error("Loopback server has no port");
 return { server, url: `http://127.0.0.1:${address.port}`, metadata: () => metadata, received: () => received };
}
function frame(sourceDigest: string, payload: Buffer, durationMs = 1000): Buffer {
 const outputDigest = digest(payload);
 const outcome = Buffer.from(JSON.stringify({ kind: "transcription", sourceDigest, durationMs, transcript: { digest: outputDigest, bytes: payload.length, mediaType: "application/json" }, tool: { name: "whisper.cpp", version: "1.9.5" } }));
 const name = Buffer.from(outputDigest), header = Buffer.alloc(4 + name.length + 8), prefix = Buffer.alloc(4);
 prefix.writeUInt32BE(outcome.length); header.writeUInt32BE(name.length); name.copy(header, 4); header.writeBigUInt64BE(BigInt(payload.length), 4 + name.length);
 return Buffer.concat([prefix, outcome, header, payload]);
}

describe("inspection transcription", () => {
 it("transcribes a generated audio clip through the loopback decoder and stores its verified transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-loopback-"));
  let server: DecoderServer | undefined;
  try {
   await fakeTools(dir);
   const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-f", "wav", "pipe:1"]);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(wav, "audio/wav");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   const result = await client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output);
   expect(result.transcription).toEqual({
    text: "Hello, world!", words: [
     { text: "Hello,", startMs: 100, endMs: 410, probability: 0.8500000000000001, voiced: true },
     { text: "world!", startMs: 450, endMs: 910, probability: 0.75, voiced: true },
    ]
   });
   expect(result.outcome.sourceDigest).toBe(source.digest);
   expect(result.outcome.durationMs).toBe(1000);
   expect(server.metadata()).toEqual({ operation: "transcribe", sourceDigest: source.digest, mediaType: "audio/wav" });
   expect(server.received()).toEqual(wav);
   expect(await output.verify(result.outcome.transcript.digest as ArtifactDigest)).toBe(true);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("transcribes the audio from the original owned MP4 bytes through the loopback decoder", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-video-loopback-"));
  let server: DecoderServer | undefined;
  try {
   await fakeTools(dir);
   const movie = join(dir, "source.mp4");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=1",
    "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:v", "libx264", "-c:a", "aac", movie]);
   const original = await readFile(movie);
   const info = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "json", movie]).toString("utf8"));
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(original, "video/mp4");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   const result = await client.transcribe({ sourceDigest: source.digest, mediaType: "video/mp4", measuredSourceDurationMs: Number(info.streams[0].duration) * 1000 }, output);
   expect(result.outcome.sourceDigest).toBe(digest(original));
   expect(result.transcription.text).toBe("Hello, world!");
   expect(server.metadata()).toEqual({ operation: "transcribe", sourceDigest: source.digest, mediaType: "video/mp4" });
   expect(server.received()).toEqual(original);
   expect(await output.verify(result.outcome.transcript.digest as ArtifactDigest)).toBe(true);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("refuses an MP4 with a non-self-contained data reference before starting ffmpeg", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-video-reference-"));
  let server: DecoderServer | undefined;
  try {
   const movie = join(dir, "source.mp4"), marker = join(dir, "ffmpeg-called");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=1",
    "-f", "lavfi", "-i", "sine=duration=1", "-c:v", "libx264", "-c:a", "aac", movie]);
   const bytes = await readFile(movie), url = bytes.indexOf(Buffer.from("url "));
   expect(url).toBeGreaterThan(0);
   bytes.writeUInt32BE(0, url + 4);
   await executable(join(dir, "ffmpeg"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "called"); process.exit(1);`);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(bytes, "video/mp4");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "video/mp4", measuredSourceDurationMs: 1000 }, output))
    .rejects.toMatchObject({ code: "source_unreadable", detail: "External ISO-BMFF data references are not supported" });
   expect(existsSync(marker)).toBe(false);
   expect(existsSync(join(dir, "output"))).toBe(false);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("preserves recognizer words and VAD disagreement, and fails closed on invalid detection", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-no-speech-"));
  let server: DecoderServer | undefined;
  try {
   const marker = join(dir, "recognizer-called");
   await executable(join(dir, "whisper-cli"), `
import { writeFileSync } from "node:fs";
if (process.argv.includes("--version")) console.log("whisper.cpp version: 1.9.5");
else {
 writeFileSync(${JSON.stringify(marker)}, "called");
 writeFileSync(process.argv[process.argv.indexOf("-of") + 1] + ".json", JSON.stringify({ transcription: [] }));
}
`);
   await executable(join(dir, "whisper-vad-speech-segments"), `console.log("Detected 0 speech segments:");`);
   const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-f", "wav", "pipe:1"]);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(wav, "audio/wav");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   const request = { sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 };
   const result = await client.transcribe(request, output);
   expect(result.transcription).toEqual({ text: "", words: [] });
   expect(existsSync(marker)).toBe(true);
   await fakeTools(dir);
   await executable(join(dir, "whisper-vad-speech-segments"), `console.log("Detected 0 speech segments:");`);
   const discordant = await client.transcribe(request, output);
   expect(discordant.transcription.text).toBe("Hello, world!");
   expect(discordant.transcription.words.length).toBe(2);
   expect(discordant.transcription.words.every(word => !word.voiced)).toBe(true);
   await executable(join(dir, "whisper-vad-speech-segments"), `console.log("invalid detector output");`);
   await expect(client.transcribe(request, output)).rejects.toMatchObject({ code: "worker_unavailable", detail: "Voice detection returned an invalid result" });
   expect(existsSync(marker)).toBe(true);
   await executable(join(dir, "whisper-vad-speech-segments"), `console.log("Detected 0 speech segments:");`);
   await executable(join(dir, "whisper-cli"), `if (process.argv.includes("--version")) console.log("whisper.cpp version: 1.9.5"); else process.exit(1);`);
   await expect(client.transcribe(request, output)).rejects.toMatchObject({ code: "worker_unavailable", detail: "whisper-cli failed" });
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("compares VAD centiseconds to word milliseconds without inventing voiced words", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-vad-units-"));
  let server: DecoderServer | undefined;
  try {
   await fakeTools(dir, [
    { text: " before", offsets: { from: 100, to: 200 }, p: 0.9 },
    { text: " inside", offsets: { from: 2450, to: 2550 }, p: 0.9 },
    { text: " after", offsets: { from: 3900, to: 4000 }, p: 0.9 },
   ]);
   await executable(join(dir, "whisper-vad-speech-segments"), `console.log("Detected 1 speech segments:\\nSpeech segment 0: start = 200.00, end = 300.00");`);
   const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "5", "-f", "wav", "pipe:1"]);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(wav, "audio/wav");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   const result = await client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 5000 }, output);
   expect(result.transcription.text).toBe("before inside after");
   expect(result.transcription.words.map(word => [word.text, word.voiced])).toEqual([["before", false], ["inside", true], ["after", false]]);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("refuses a video with no audio instead of fabricating a transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-no-audio-"));
  let server: DecoderServer | undefined;
  try {
   await fakeTools(dir);
   const movie = join(dir, "silent-picture.mp4");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=1",
    "-an", "-c:v", "libx264", movie]);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(await readFile(movie), "video/mp4");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "video/mp4", measuredSourceDurationMs: 1000 }, output))
    .rejects.toMatchObject({ code: "source_unreadable", detail: "ffmpeg failed" });
   expect(existsSync(join(dir, "output"))).toBe(false);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("measures fractional milliseconds from decoded PCM samples", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-duration-"));
  let server: DecoderServer | undefined;
  try {
   await fakeTools(dir);
   const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-af", "atrim=end_sample=16001", "-c:a", "pcm_s16le", "-f", "wav", "pipe:1"]);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(wav, "audio/wav");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   const result = await client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000.0625 }, output);
   expect(result.outcome.durationMs).toBe(1000.0625);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("compares PCM duration to the stored probe across supported audio containers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-measured-formats-"));
  let server: DecoderServer | undefined;
  try {
   await fakeTools(dir);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   for (const [filename, mediaType, options] of [
    ["source.wav", "audio/wav", []], ["source.flac", "audio/flac", []], ["source.mp3", "audio/mpeg", []],
    ["source.m4a", "audio/mp4", []], ["low-rate.m4a", "audio/mp4", ["-ar", "7350"]],
   ] as const) {
    const path = join(dir, filename);
    command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", ...options, "-y", path]);
    const measuredSourceDurationMs = (await probeMediaDuration(path, mediaType)) * 1000;
    const source = await input.put(await readFile(path), mediaType);
    const result = await client.transcribe({ sourceDigest: source.digest, mediaType, measuredSourceDurationMs }, output);
    expect(result.outcome.durationMs).toBeLessThanOrEqual(measuredSourceDurationMs + TRANSCRIBE_DURATION_TOLERANCE_MS);
   }
   // A one-second source decodes to exactly 1000 ms of 16 kHz PCM, whatever the probe says. Decoded AAC overshoot is not a
   // property of this fixture: ffmpeg 8 decodes past the probed edit list, ffmpeg 9 trims to it, so it is not asserted here.
   const exact = await input.put(await readFile(join(dir, "source.wav")), "audio/wav");
   const transcribeWith = (measuredSourceDurationMs: number) => client.transcribe({ sourceDigest: exact.digest, mediaType: "audio/wav", measuredSourceDurationMs }, output);
   expect((await transcribeWith(1000 - 60)).outcome.durationMs).toBe(1000);
   await transcribeWith(1000 - TRANSCRIBE_DURATION_TOLERANCE_MS);
   await expect(transcribeWith(1000 - TRANSCRIBE_DURATION_TOLERANCE_MS - 1)).rejects.toThrow("exceeds measured source duration");
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("rejects recognizer word times out of order or beyond the decoded sound", async () => {
  const invalid = [
   [{ text: " late", offsets: { from: 500, to: 600 }, p: 0.9 }, { text: " early", offsets: { from: 100, to: 200 }, p: 0.9 }],
   [{ text: " first", offsets: { from: 100, to: 700 }, p: 0.9 }, { text: " second", offsets: { from: 200, to: 600 }, p: 0.9 }],
   [{ text: " late", offsets: { from: 1000, to: 1020 }, p: 0.9 }],
  ];
  const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-f", "wav", "pipe:1"]);
  for (const tokens of invalid) {
   const dir = await mkdtemp(join(tmpdir(), "transcribe-invalid-time-"));
   let server: DecoderServer | undefined;
   try {
    await fakeTools(dir, tokens);
    const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
    const source = await input.put(wav, "audio/wav");
    server = await decoderServer(dir);
    const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
    await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output)).rejects.toMatchObject({
     code: "source_unreadable", detail: "Speech recognition returned word times outside the audio or out of order",
    });
    expect(existsSync(join(dir, "output"))).toBe(false);
   } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
  }
 }, 60_000);

 it("serves framed transcription through the inspection server with its own deadline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-server-"));
  const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
  const source = await input.put(Buffer.from("audio"), "audio/wav");
  const payload = Buffer.from(JSON.stringify({ text: "hello", words: [{ text: "hello", startMs: 0, endMs: 100, probability: 0.9, voiced: true }] }));
  const wire = frame(source.digest, payload);
  const fixture = `
const [op, nonce, wire] = process.argv.slice(1);
if (op === "ready") process.stdout.write(nonce);
if (op === "exec") { for await (const _ of process.stdin) {} process.stdout.write(Buffer.from(wire, "base64")); }
`;
  let startArgs: readonly string[] = [];
  const spawnChild = ((binary: string, args: readonly string[]) => {
   if (binary !== SANDBOX_LAUNCHER) throw new Error("Unexpected launcher");
   const operation = args[0] === "exec" ? (args.includes("/bin/sh") ? "ready" : "exec") : args[0];
   if (operation === "run") startArgs = args;
   return spawn(process.execPath, ["-e", fixture, operation ?? "", args.at(-1) ?? "", wire.toString("base64")], { stdio: ["pipe", "pipe", "pipe"] });
  }) as typeof spawn;
  const server = createInspectionServer(spawnChild);
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  try {
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Loopback server has no port");
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "test" });
   const result = await client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output);
   expect(result.transcription.text).toBe("hello");
   expect(startArgs.at(-1)).toBe(String(Math.ceil(TRANSCRIBE_TIMEOUT_MS / 1000) + 60));
   expect(await output.verify(digest(payload))).toBe(true);
  } finally {
   const closed = once(server, "close"); server.close(); await closed;
   await rm(dir, { recursive: true, force: true });
  }
 });

 it("refuses a source larger than the operation limit before starting any binary", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-large-"));
  try {
   const path = join(dir, "large.wav");
   await writeFile(path, "x"); await truncate(path, TRANSCRIBE_MAX_SOURCE_BYTES + 1);
   await expect(runTranscription(path, { sourceDigest: digest(Buffer.from("x")), mediaType: "audio/wav" }, 5000)).rejects.toMatchObject({ code: "too_long" });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("refuses a playlist disguised as WAV instead of opening its referenced file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-playlist-"));
  try {
   const clip = join(dir, "clip.wav"), path = join(dir, "source.bin");
   command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-y", clip]);
   const source = Buffer.from("ffconcat version 1.0\nfile clip.wav\n");
   await writeFile(path, source);
   await expect(runTranscription(path, { sourceDigest: digest(source), mediaType: "audio/wav" }, 5000)).rejects.toMatchObject({ code: "source_unreadable" });
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("removes temporary audio after a decoder failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-cleanup-"));
  let server: DecoderServer | undefined;
  try {
   const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "sine=duration=1", "-f", "wav", "pipe:1"]);
   const marker = join(dir, "output-path");
   await executable(join(dir, "ffmpeg"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, process.argv.at(-1)); process.exit(1);`);
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(wav, "audio/wav");
   server = await decoderServer(dir);
   const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output)).rejects.toMatchObject({ code: "source_unreadable" });
   const temporaryFile = await readFile(marker, "utf8");
   expect(existsSync(dirname(temporaryFile))).toBe(false);
  } finally { server?.server.close(); await rm(dir, { recursive: true, force: true }); }
 });

 it("kills a declared binary at its deadline", async () => {
  await expect(runTranscribeTool("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc", "-f", "null", "-"], 30)).rejects.toThrow("timed out");
 }, 10_000);

 it.skipIf(process.platform === "win32")("kills a tool's subprocess group at the deadline", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-process-group-"));
  const marker = join(dir, "processes");
  const savedPath = process.env.PATH;
  const watchdog = Promise.withResolvers<never>();
  let timer: NodeJS.Timeout | undefined;
  try {
   await executable(join(dir, "ffmpeg"), `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"] });
writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ parent: process.pid, child: child.pid }));
setInterval(() => {}, 60000);
`);
   process.env.PATH = `${dir}:${savedPath ?? ""}`;
   // This is an operating-system deadline test; the watchdog bounds a failed group kill.
   timer = setTimeout(() => {
    watchdog.reject(new Error("Tool subprocess group survived its deadline"));
    try { const ids = JSON.parse(readFileSync(marker, "utf8")) as { parent: number }; process.kill(-ids.parent, "SIGKILL"); } catch { }
   }, 6000);
   await expect(Promise.race([runTranscribeTool("ffmpeg", [], 1500), watchdog.promise])).rejects.toThrow("timed out");
   expect(existsSync(marker)).toBe(true);
  } finally {
   clearTimeout(timer);
   if (savedPath === undefined) delete process.env.PATH; else process.env.PATH = savedPath;
   await rm(dir, { recursive: true, force: true });
  }
 }, 15_000);

 it("refuses an undeclared binary", async () => {
  await expect(runTranscribeTool("sh" as "ffmpeg", ["-c", "exit 0"], 1000)).rejects.toThrow("Unsupported transcription tool");
 });

 it("refuses source bytes that do not match the requested digest", async () => {
  const input = Buffer.from("wrong media");
  for (const mediaType of ["audio/wav", "video/mp4"]) {
   const metadata = Buffer.from(JSON.stringify({ operation: "transcribe", sourceDigest: digest(Buffer.from("right media")), mediaType })).toString("base64url");
   const child = spawnSync(process.execPath, ["run", decoder, metadata], { input, maxBuffer: 1024 * 1024 });
   expect(child.status).not.toBe(0);
   expect(child.stdout.length).toBe(0);
  }
 });

 it("refuses a corrupted response digest before storing the transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-digest-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("audio"), "audio/wav");
   const payload = Buffer.from(JSON.stringify({ text: "hello", words: [{ text: "hello", startMs: 0, endMs: 100, probability: 0.9, voiced: true }] }));
   const wire = frame(source.digest, payload); wire[wire.length - 1] = wire[wire.length - 1]! ^ 1;
   const client = new IsolatedMediaClient(input, { localRunner: async () => wire });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output)).rejects.toThrow("digest mismatch");
   expect(await output.get(digest(payload))).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("returns a framed decoder failure", async () => {
  const source = digest(Buffer.from("audio"));
  const body = Buffer.from(JSON.stringify({ kind: "transcription-error", sourceDigest: source, code: "source_unreadable", detail: "ffmpeg failed" }));
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(body.length);
  await expect(readTranscriptionResponse(Readable.from([Buffer.concat([prefix, body])]), source, 1000)).rejects.toMatchObject({ code: "source_unreadable" });
 });

 it("refuses a response whose declared size exceeds the bound", async () => {
  const source = digest(Buffer.from("audio"));
  const outcome = Buffer.from(JSON.stringify({ kind: "transcription", sourceDigest: source, durationMs: 1000, transcript: { digest: source, bytes: TRANSCRIBE_MAX_RESPONSE_BYTES, mediaType: "application/json" }, tool: { name: "whisper.cpp", version: "1.9.5" } }));
  const prefix = Buffer.alloc(4); prefix.writeUInt32BE(outcome.length);
  await expect(readTranscriptionResponse(Readable.from([Buffer.concat([prefix, outcome])]), source, 1000)).rejects.toThrow("Invalid transcription outcome");
 });

 it("refuses an invalid media type, a mismatched source binding and invalid word timing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-invalid-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("audio"), "audio/wav");
   let called = false;
   const client = new IsolatedMediaClient(input, { localRunner: async () => { called = true; throw new Error("decoder should not run"); } });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "text/plain", measuredSourceDurationMs: 1000 }, output)).rejects.toMatchObject({ code: "invalid_source" });
   expect(called).toBe(false);
   const good = Buffer.from(JSON.stringify({ text: "hello", words: [{ text: "hello", startMs: 0, endMs: 100, probability: 0.9, voiced: true }] }));
   await expect(readTranscriptionResponse(Readable.from([frame(digest(Buffer.from("other")), good)]), source.digest, 1000)).rejects.toThrow("Invalid transcription outcome");
   const bad = Buffer.from(JSON.stringify({ text: "hello", words: [{ text: "hello", startMs: 100, endMs: 99, probability: 0.9, voiced: true }] }));
   await expect(readTranscriptionResponse(Readable.from([frame(source.digest, bad)]), source.digest, 1000)).rejects.toThrow("Invalid transcription contents");
   await expect(readTranscriptionResponse(Readable.from([Buffer.concat([frame(source.digest, good), Buffer.from("extra")])]), source.digest, 1000)).rejects.toThrow("trailing");
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("validates the returned word sequence and its 10 ms sound boundary before storing", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-validate-time-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("audio"), "audio/wav");
   const makePayload = (words: Array<{ text: string; startMs: number; endMs: number }>) => Buffer.from(JSON.stringify({
    text: words.map(word => word.text).join(" "), words: words.map(word => ({ ...word, probability: 0.9, voiced: true })),
   }));
   for (const words of [
    [{ text: "late", startMs: 500, endMs: 600 }, { text: "early", startMs: 100, endMs: 200 }],
    [{ text: "first", startMs: 100, endMs: 700 }, { text: "second", startMs: 200, endMs: 600 }],
    [{ text: "late", startMs: 1000, endMs: 1011 }],
   ]) {
    const payload = makePayload(words);
    const client = new IsolatedMediaClient(input, { localRunner: async () => frame(source.digest, payload) });
    await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output)).rejects.toThrow("Invalid transcription contents");
    expect(await output.get(digest(payload))).toBeNull();
   }
   const within = makePayload([{ text: "edge", startMs: 1000, endMs: 1010 }]);
   expect((await readTranscriptionResponse(Readable.from([frame(source.digest, within)]), source.digest, 1000)).transcription.text).toBe("edge");
   const badDuration = frame(source.digest, within, 1000.01);
   await expect(readTranscriptionResponse(Readable.from([badDuration]), source.digest, 1000)).rejects.toThrow("Invalid transcription outcome");
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("refuses a missing or invalid measured source duration before any request", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-missing-duration-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   let attempted = false;
   const client = new IsolatedMediaClient(input, {
    decoderServiceUrl: "http://127.0.0.1:9",
    getAuthToken: async () => { attempted = true; throw new Error("unexpected token request"); },
    dialSession: () => { attempted = true; throw new Error("unexpected connection"); },
   });
   for (const measuredSourceDurationMs of [undefined, null, 0, -1, NaN, Infinity]) {
    const request = { sourceDigest: digest(Buffer.from("audio")), mediaType: "audio/wav", measuredSourceDurationMs } as unknown as MeasuredTranscribeRequest & { sourceDigest: ArtifactDigest };
    await expect(client.transcribe(request, output)).rejects.toMatchObject({ code: "duration_unavailable" });
   }
   expect(attempted).toBe(false);
   expect(existsSync(join(dir, "output"))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("refuses an inflated worker duration before storing its transcript", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-inflated-duration-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("audio"), "audio/wav");
   const payload = Buffer.from(JSON.stringify({ text: "hello", words: [{ text: "hello", startMs: 100, endMs: 200, probability: 0.9, voiced: true }] }));
   const client = new IsolatedMediaClient(input, { localRunner: async () => frame(source.digest, payload, 2000) });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output)).rejects.toThrow("Transcription duration exceeds measured source duration");
   expect(await output.get(digest(payload))).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("refuses a word past the measured bound even when the claimed duration permits it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-inflated-word-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("audio"), "audio/wav");
   const payload = Buffer.from(JSON.stringify({ text: "late", words: [{ text: "late", startMs: 1400, endMs: 1500, probability: 0.9, voiced: true }] }));
   const client = new IsolatedMediaClient(input, { localRunner: async () => frame(source.digest, payload, 2000) });
   await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: 1000 }, output)).rejects.toThrow("Invalid transcription contents");
   expect(await output.get(digest(payload))).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("allows only the decoding and timestamp tolerance and preserves a shorter worker duration", async () => {
  const source = digest(Buffer.from("audio"));
  const payload = (startMs: number, endMs: number) => Buffer.from(JSON.stringify({
   text: "word", words: [{ text: "word", startMs, endMs, probability: 0.9, voiced: true }],
  }));
  const edge = await readTranscriptionResponse(Readable.from([frame(source, payload(1140, 1150), 1140)]), source, 1000);
  expect(edge.outcome.durationMs).toBe(1140);
  await expect(readTranscriptionResponse(Readable.from([frame(source, payload(100, 200), 1140.0625)]), source, 1000)).rejects.toThrow("Transcription duration exceeds measured source duration");
  const shorter = await readTranscriptionResponse(Readable.from([frame(source, payload(900, 910), 900)]), source, 1000);
  expect(shorter.outcome.durationMs).toBe(900);
  await expect(readTranscriptionResponse(Readable.from([frame(source, payload(900, 911), 900)]), source, 1000)).rejects.toThrow("Invalid transcription contents");
 });

 it("refuses the local model selector in the production decoder", async () => {
  const bytes = Buffer.from("owned media"), sourceDigest = digest(bytes);
  const metadata = Buffer.from(JSON.stringify({ operation: "transcribe", sourceDigest, mediaType: "audio/wav" })).toString("base64url");
  const result = spawnSync(process.execPath, ["run", decoder, metadata, "--local-models"], {
   input: bytes, env: { ...process.env, NODE_ENV: "production" }, maxBuffer: 1024 * 1024,
  });
  expect(result.status).not.toBe(0);
  expect(result.stdout.length).toBe(0);
  expect(result.stderr.toString("utf8")).toContain("isolated decoder operation failed");
 });

 it.skipIf(!hasRealSpeech)("transcribes source-bound local media with the installed models and no wrappers", async () => {
  const dir = await mkdtemp(join(tmpdir(), "transcribe-local-models-"));
  try {
   expect(await fileDigest(model)).toBe("394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2");
   expect(await fileDigest(vadModel)).toBe("29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf");
   const spoken = await spokenFixture(dir), wav = join(dir, "spoken.wav");
   command("ffmpeg", ["-nostdin", "-v", "error", "-i", spoken.path, "-ar", "16000", "-ac", "1", "-y", wav]);
   const bytes = await readFile(wav), input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(bytes, "audio/wav");
   const client = new IsolatedMediaClient(input, { localRunner: localInspectionRunner() });
   const measured = (await probeMediaDuration(wav, "audio/wav")) * 1000;
   const result = await observeRealTranscription("local speech WAV", () => client.transcribe({ sourceDigest: source.digest, mediaType: "audio/wav", measuredSourceDurationMs: measured }, output));
   expect(result.outcome.sourceDigest).toBe(digest(bytes));
   expect(result.transcription.words.some(word => word.voiced && word.text.toLowerCase().includes("hello"))).toBe(true);
   expect(await output.verify(result.outcome.transcript.digest as ArtifactDigest)).toBe(true);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it.skipIf(!hasRealSpeech || existsSync("/opt/whisper/ggml-large-v3-turbo-q5_0.bin"))("keeps production decoder model selection independent of request metadata", async () => {
  const wav = command("ffmpeg", ["-nostdin", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", "-f", "wav", "pipe:1"]);
  const metadata = Buffer.from(JSON.stringify({ operation: "transcribe", sourceDigest: digest(wav), mediaType: "audio/wav", modelSource: "local" })).toString("base64url");
  const result = spawnSync(process.execPath, ["run", decoder, metadata], {
   input: wav, env: { ...process.env, NODE_ENV: "production" }, maxBuffer: 1024 * 1024,
  });
  expect(result.status).toBe(0);
  const length = result.stdout.readUInt32BE(0);
  const outcome = JSON.parse(result.stdout.subarray(4, 4 + length).toString("utf8"));
  expect(outcome).toMatchObject({ kind: "transcription-error", code: "worker_unavailable", detail: "whisper-cli failed" });
 }, 60_000);

 for (const kind of ["speech-wav", "speech-mp4", "silence-mp4", "tone-mp4"] as const) {
  it.skipIf(!hasRealSpeech)(`recognizes real-model ${kind}`, async () => {
   const dir = await mkdtemp(join(tmpdir(), `transcribe-real-${kind}-`));
   let server: DecoderServer | undefined;
   try {
    expect(await fileDigest(model)).toBe("394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2");
    expect(await fileDigest(vadModel)).toBe("29940d98d42b91fbd05ce489f3ecf7c72f0a42f027e4875919a28fb4c04ea2cf");
    await realToolWrappers(dir);
    const speech = kind === "speech-wav" || kind === "speech-mp4";
    const mediaType = kind === "speech-wav" ? "audio/wav" : "video/mp4";
    const path = join(dir, kind === "speech-wav" ? "source.wav" : "source.mp4");
    let meanVolume: number | null = null;
    if (speech) {
     const spoken = await spokenFixture(dir);
     meanVolume = spoken.meanVolume;
     if (kind === "speech-wav") {
      command("ffmpeg", ["-nostdin", "-v", "error", "-i", spoken.path, "-ar", "16000", "-ac", "1", "-y", path]);
     } else {
      command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=96x64:r=25:duration=6",
       "-i", spoken.path, "-map", "0:v:0", "-map", "1:a:0", "-shortest", "-c:v", "libx264", "-c:a", "aac", path]);
     }
    } else {
     const audioInput = kind === "silence-mp4" ? "anullsrc=r=16000:cl=mono" : "sine=frequency=440:sample_rate=16000";
     command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "color=c=black:s=96x64:r=25:duration=2",
      "-f", "lavfi", "-i", audioInput, "-t", "2", "-c:v", "libx264", "-c:a", "aac", path]);
    }
    const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
    const bytes = await readFile(path), source = await input.put(bytes, mediaType);
    const measured = mediaType === "audio/wav"
     ? (await probeMediaDuration(path, mediaType)) * 1000
     : Number(JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "json", path]).toString("utf8")).streams[0].duration) * 1000;
    server = await decoderServer(dir);
    const client = new IsolatedMediaClient(input, { decoderServiceUrl: server.url, getAuthToken: async () => "test" });
    const transcribed = await observeRealTranscription(kind, () => client.transcribe({ sourceDigest: source.digest, mediaType, measuredSourceDurationMs: measured }, output));
    expect(transcribed.outcome.sourceDigest).toBe(digest(bytes));
    expect(server.received()).toEqual(bytes);
    if (speech) {
     expect(transcribed.transcription.text.toLowerCase(), `the recognizer returned no words for an audible clip (mean volume ${meanVolume} dB, ${transcribed.transcription.words.length} words)`).toContain("hello");
     expect(transcribed.transcription.words.length).toBeGreaterThan(0);
     if (kind === "speech-wav") expect(transcribed.transcription.words.every(word => word.endMs >= word.startMs)).toBe(true);
     else expect(transcribed.transcription.words.some(word => word.voiced && word.text.toLowerCase().includes("hello"))).toBe(true);
    } else {
     expect(transcribed.transcription.words.filter(word => word.voiced)).toEqual([]);
    }
    expect(await output.verify(transcribed.outcome.transcript.digest as ArtifactDigest)).toBe(true);
   } finally {
    if (server) {
     const { promise, resolve, reject } = Promise.withResolvers<void>();
     server.server.close((error) => error ? reject(error) : resolve());
     await promise;
    }
    await rm(dir, { recursive: true, force: true });
   }
  }, 300_000);
 }
});
