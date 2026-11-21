import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { FramedMediaStreamParser, type ConstituentFile } from "../media-framing.ts";
import { validateContainer } from "./container.ts";

export const TRANSCRIBE_MAX_SOURCE_BYTES = 2 * 1024 * 1024 * 1024;
export const TRANSCRIBE_MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
export const TRANSCRIBE_MAX_WAV_BYTES = 512 * 1024 * 1024;
// whisper.cpp's full JSON offsets are centiseconds, multiplied by 10 for milliseconds.
const WORD_TIME_RESOLUTION_MS = 10;
// AAC can decode one padded 1024-sample frame beyond its probed duration.
// At 7350 Hz that is 139.32 ms; 140 ms also covers 16 kHz sample rounding.
export const TRANSCRIBE_DURATION_TOLERANCE_MS = 140;
const MAX_NATIVE_JSON_BYTES = 32 * 1024 * 1024;
const MAX_TOOL_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_WORDS = 200_000;
const MAX_TEXT = 2_000_000;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const AUDIO_FORMATS: Readonly<Record<string, string>> = {
 "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/mp4": "mov", "video/mp4": "mov", "audio/flac": "flac", "audio/x-flac": "flac",
};
const MODEL = "/opt/whisper/ggml-large-v3-turbo-q5_0.bin";
const VAD_MODEL = "/opt/whisper/ggml-silero-v5.1.2.bin";

export interface TranscribeRequest {
 readonly sourceDigest: string;
 readonly mediaType: string;
}
/** The duration comes from the stored media record for sourceDigest, not the worker. */
export interface MeasuredTranscribeRequest extends TranscribeRequest {
 readonly measuredSourceDurationMs: number;
}
export interface TranscribedWord {
 readonly text: string;
 readonly startMs: number;
 readonly endMs: number;
 readonly probability: number | null;
 readonly voiced: boolean;
}
export interface Transcription {
 readonly words: readonly TranscribedWord[];
 readonly text: string;
}
export interface TranscribeOutcome {
 readonly kind: "transcription";
 readonly sourceDigest: string;
 readonly durationMs: number;
 readonly transcript: { readonly digest: string; readonly bytes: number; readonly mediaType: "application/json" };
 readonly tool: { readonly name: "whisper.cpp"; readonly version: string };
}
export interface TranscribeResult {
 readonly outcome: TranscribeOutcome;
 readonly file: ConstituentFile;
 readonly cleanup: () => Promise<void>;
}
export type TranscribeFailureCode = "invalid_source" | "source_unreadable" | "too_long" | "worker_unavailable" | "duration_unavailable";
export class TranscribeError extends Error {
 constructor(readonly code: TranscribeFailureCode, message: string, readonly detail?: string) { super(message); this.name = "TranscribeError"; }
}

export function validTranscribeRequest(request: TranscribeRequest): boolean {
 return !!request && typeof request.sourceDigest === "string" && DIGEST.test(request.sourceDigest) &&
  typeof request.mediaType === "string" && Object.hasOwn(AUDIO_FORMATS, request.mediaType);
}

export function validMeasuredSourceDuration(value: unknown): value is number {
 return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** The operation declares these executables and supplies every argument itself. */
export async function runTranscribeTool(command: "ffmpeg" | "whisper-cli" | "whisper-vad-speech-segments", args: readonly string[], timeoutMs: number): Promise<{ stdout: string; stderr: string }> {
 if (command !== "ffmpeg" && command !== "whisper-cli" && command !== "whisper-vad-speech-segments") {
  throw new TranscribeError("worker_unavailable", "Unsupported transcription tool");
 }
 if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new TranscribeError("worker_unavailable", "Transcription timed out");
 const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
 const stdout: Buffer[] = [], stderr: Buffer[] = [];
 let size = 0;
 let failure: TranscribeError | undefined;
 const fail = (error: TranscribeError) => {
  if (!failure) failure = error;
  if (process.platform !== "win32" && child.pid !== undefined) {
   try { process.kill(-child.pid, "SIGKILL"); return; } catch { /* The group may already have exited. */ }
  }
  child.kill("SIGKILL");
 };
 const timer = setTimeout(() => fail(new TranscribeError("worker_unavailable", `${command} timed out`)), timeoutMs);
 const collect = (target: Buffer[]) => (chunk: Buffer) => {
  size += chunk.length;
  if (size > MAX_TOOL_OUTPUT_BYTES) fail(new TranscribeError("source_unreadable", `${command} output exceeded its limit`));
  else target.push(chunk);
 };
 child.stdout.on("data", collect(stdout));
 child.stderr.on("data", collect(stderr));
 const { promise, resolve, reject } = Promise.withResolvers<{ stdout: string; stderr: string }>();
 child.once("error", () => { failure = failure ?? new TranscribeError("worker_unavailable", `${command} could not start`); });
 child.once("close", code => {
  clearTimeout(timer);
  if (failure) reject(failure);
  else if (code !== 0) reject(new TranscribeError(command === "ffmpeg" ? "source_unreadable" : "worker_unavailable", `${command} failed`, Buffer.concat(stderr).toString("utf8").slice(-1000)));
  else resolve({ stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") });
 });
 return promise;
}

function record(value: unknown): value is Record<string, unknown> {
 return !!value && typeof value === "object" && !Array.isArray(value);
}
function speechSegments(output: string): Array<{ start: number; end: number }> {
 const count = output.match(/Detected (\d+) speech segments:/);
 if (!count) throw new TranscribeError("worker_unavailable", "Voice detection returned an invalid result");
 // The VAD CLI emits centiseconds; word timestamps below are milliseconds.
 const found = [...output.matchAll(/Speech segment \d+: start = ([0-9.]+), end = ([0-9.]+)/g)].map(match => ({ start: Number(match[1]) / 100, end: Number(match[2]) / 100 }));
 if (found.length !== Number(count[1]) || found.some(segment => !Number.isFinite(segment.start) || !Number.isFinite(segment.end) || segment.start < 0 || segment.end < segment.start)) {
  throw new TranscribeError("worker_unavailable", "Voice detection returned invalid segments");
 }
 return found;
}

/** Measures the PCM data produced by ffmpeg, without loading the audio into memory. */
async function decodedDurationMs(path: string, size: number): Promise<number> {
 const file = await open(path, "r");
 try {
  const exact = async (position: number, length: number) => {
   const bytes = Buffer.alloc(length);
   if ((await file.read(bytes, 0, length, position)).bytesRead !== length) throw new Error("Truncated decoded WAV");
   return bytes;
  };
  const header = await exact(0, 12);
  if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE" || header.readUInt32LE(4) + 8 !== size) throw new Error("Invalid decoded WAV header");
  let position = 12, chunks = 0, format = false, dataBytes: number | undefined;
  while (position < size) {
   if (++chunks > 1000 || position + 8 > size) throw new Error("Invalid decoded WAV chunks");
   const chunk = await exact(position, 8);
   const name = chunk.toString("ascii", 0, 4), length = chunk.readUInt32LE(4);
   const content = position + 8, next = content + length + (length % 2);
   if (next > size) throw new Error("Truncated decoded WAV chunk");
   if (name === "fmt ") {
    if (format || length < 16) throw new Error("Invalid decoded WAV format");
    const fmt = await exact(content, 16);
    if (fmt.readUInt16LE(0) !== 1 || fmt.readUInt16LE(2) !== 1 || fmt.readUInt32LE(4) !== 16000 ||
     fmt.readUInt32LE(8) !== 32000 || fmt.readUInt16LE(12) !== 2 || fmt.readUInt16LE(14) !== 16) throw new Error("Unexpected decoded WAV format");
    format = true;
   } else if (name === "data") {
    if (!format || dataBytes !== undefined || length === 0 || length % 2 !== 0) throw new Error("Invalid decoded WAV data");
    dataBytes = length;
   }
   position = next;
  }
  if (!format || dataBytes === undefined) throw new Error("Decoded WAV has no audio");
  return dataBytes / 32;
 } finally {
  await file.close();
 }
}

function wordTimesValid(words: readonly { readonly startMs: number; readonly endMs: number }[], durationMs: number): boolean {
 let previousStart = 0, previousEnd = 0;
 for (const word of words) {
  if (word.startMs < previousStart || word.endMs < previousEnd || word.endMs > durationMs + WORD_TIME_RESOLUTION_MS) return false;
  previousStart = word.startMs;
  previousEnd = word.endMs;
 }
 return true;
}

function wordsFromWhisper(value: unknown, voiced: readonly { start: number; end: number }[], durationMs: number): Transcription {
 if (!record(value) || !Array.isArray(value.transcription)) throw new TranscribeError("source_unreadable", "Speech recognition returned invalid JSON");
 const words: TranscribedWord[] = [];
 let current: { text: string; startMs: number; endMs: number; probabilitySum: number; probabilityCount: number } | undefined;
 const finish = () => {
  if (!current) return;
  const mid = (current.startMs + current.endMs) / 2000;
  words.push({ text: current.text, startMs: current.startMs, endMs: current.endMs,
   probability: current.probabilityCount ? current.probabilitySum / current.probabilityCount : null,
   voiced: voiced.some(segment => mid >= segment.start - 0.5 && mid <= segment.end + 0.5) });
  current = undefined;
  if (words.length > MAX_WORDS) throw new TranscribeError("too_long", "Transcript has too many words");
 };
 for (const segment of value.transcription) {
  if (!record(segment) || !Array.isArray(segment.tokens)) throw new TranscribeError("source_unreadable", "Speech recognition omitted word timing");
  finish();
  for (const token of segment.tokens) {
   if (!record(token) || typeof token.text !== "string") throw new TranscribeError("source_unreadable", "Speech recognition returned an invalid token");
   const raw = token.text.replace(/\[_.*?\]/g, "");
   const text = raw.trim();
   if (!text) continue;
   if (/\s/u.test(text) || !record(token.offsets) || !Number.isSafeInteger(token.offsets.from) || !Number.isSafeInteger(token.offsets.to) ||
    Number(token.offsets.from) < 0 || Number(token.offsets.to) < Number(token.offsets.from) ||
    (token.p !== undefined && (typeof token.p !== "number" || !Number.isFinite(token.p) || token.p < 0 || token.p > 1))) {
    throw new TranscribeError("source_unreadable", "Speech recognition returned invalid word timing");
   }
   const probability = typeof token.p === "number" ? token.p : null;
   if (!current || /^\s/u.test(raw)) {
    finish();
    current = { text, startMs: Number(token.offsets.from), endMs: Number(token.offsets.to), probabilitySum: probability ?? 0, probabilityCount: probability === null ? 0 : 1 };
   } else {
    current.text += text;
    current.endMs = Math.max(current.endMs, Number(token.offsets.to));
    if (probability !== null) { current.probabilitySum += probability; current.probabilityCount++; }
   }
   if (current.text.length > 100) throw new TranscribeError("too_long", "A transcript word exceeds its limit");
  }
 }
 finish();
 if (!wordTimesValid(words, durationMs)) throw new TranscribeError("source_unreadable", "Speech recognition returned word times outside the audio or out of order");
 const text = words.map(word => word.text).join(" ");
 if (text.length > MAX_TEXT) throw new TranscribeError("too_long", "Transcript text exceeds its limit");
 return { words, text };
}

/** The decoder has already checked the source bytes against sourceDigest. */
export async function runTranscription(path: string, request: TranscribeRequest, timeoutMs: number, modelSource: "sandbox" | "local" = "sandbox"): Promise<TranscribeResult> {
 if ((modelSource !== "sandbox" && modelSource !== "local") || (modelSource === "local" && process.env.NODE_ENV === "production")) {
  throw new TranscribeError("worker_unavailable", "Local speech models are unavailable");
 }
 const model = modelSource === "local" ? join(homedir(), ".cache/whisper-models/ggml-large-v3-turbo-q5_0.bin") : MODEL;
 const vadModel = modelSource === "local" ? join(homedir(), ".cache/whisper/ggml-silero-v5.1.2.bin") : VAD_MODEL;
 if (!validTranscribeRequest(request)) throw new TranscribeError("invalid_source", "Invalid transcription request");
 const info = await stat(path).catch(() => null);
 if (!info?.isFile() || info.size < 1) throw new TranscribeError("source_unreadable", "Source is missing or empty");
 if (info.size > TRANSCRIBE_MAX_SOURCE_BYTES) throw new TranscribeError("too_long", "Source exceeds the media limit");
 const deadline = performance.now() + timeoutMs;
 const remaining = () => {
  const value = deadline - performance.now();
  if (!Number.isFinite(value) || value <= 0) throw new TranscribeError("worker_unavailable", "Transcription timed out");
  return value;
 };
 const dir = await mkdtemp(join(tmpdir(), "backlot-transcribe-"));
 let complete = false;
 try {
  if (request.mediaType === "audio/mp4" || request.mediaType === "video/mp4") await validateContainer(path, info.size);
  const wav = join(dir, "audio.wav"), native = join(dir, "native"), transcriptPath = join(dir, "transcript.json");
  await runTranscribeTool("ffmpeg", ["-nostdin", "-v", "error", "-protocol_whitelist", "file,pipe", "-f", AUDIO_FORMATS[request.mediaType]!, "-i", path, "-map", "0:a:0", "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", "-fs", String(TRANSCRIBE_MAX_WAV_BYTES), "-f", "wav", "-y", wav], remaining());
  const wavSize = (await stat(wav)).size;
  if (wavSize < 45) throw new TranscribeError("source_unreadable", "Decoded audio is empty");
  if (wavSize >= TRANSCRIBE_MAX_WAV_BYTES) throw new TranscribeError("too_long", "Decoded audio exceeds its limit");
  const durationMs = await decodedDurationMs(wav, wavSize);
  const versionOutput = await runTranscribeTool("whisper-cli", ["--version"], remaining());
  const version = `${versionOutput.stdout}\n${versionOutput.stderr}`.match(/whisper\.cpp version:\s*([^\s]+)/)?.[1];
  if (!version || version.length > 100) throw new TranscribeError("worker_unavailable", "Speech recognition version is unavailable");
  await runTranscribeTool("whisper-cli", ["-m", model, "-f", wav, "-ojf", "-of", native, "-np", "--suppress-nst", "-mc", "0", "-l", "auto"], remaining());
  const vad = await runTranscribeTool("whisper-vad-speech-segments", ["-vm", vadModel, "-f", wav, "-np"], remaining());
  const nativePath = `${native}.json`, nativeInfo = await stat(nativePath).catch(() => null);
  if (!nativeInfo?.isFile() || nativeInfo.size < 1 || nativeInfo.size > MAX_NATIVE_JSON_BYTES) throw new TranscribeError("source_unreadable", "Speech recognition output has an invalid size");
  let parsed: unknown;
  try { parsed = JSON.parse(await readFile(nativePath, "utf8")); } catch { throw new TranscribeError("source_unreadable", "Speech recognition returned invalid JSON"); }
  const transcription = wordsFromWhisper(parsed, speechSegments(`${vad.stdout}\n${vad.stderr}`), durationMs);
  const bytes = Buffer.from(JSON.stringify(transcription), "utf8");
  if (bytes.length > TRANSCRIBE_MAX_RESPONSE_BYTES - 4096) throw new TranscribeError("too_long", "Transcript exceeds its output limit");
  await writeFile(transcriptPath, bytes, { mode: 0o600, flag: "wx" });
  const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
  const file = { path: transcriptPath, digest, size: bytes.length };
  const outcome: TranscribeOutcome = { kind: "transcription", sourceDigest: request.sourceDigest, durationMs,
   transcript: { digest, bytes: bytes.length, mediaType: "application/json" }, tool: { name: "whisper.cpp", version } };
  complete = true;
  return { outcome, file, cleanup: () => rm(dir, { recursive: true, force: true }) };
 } catch (error) {
  if (error instanceof TranscribeError) throw error;
  throw new TranscribeError("source_unreadable", error instanceof Error ? error.message : "Audio could not be transcribed");
 } finally {
  if (!complete) await rm(dir, { recursive: true, force: true });
 }
}

/** Parse a framed transcript, verify its source and payload before returning it. */
export async function readTranscriptionResponse(source: Readable, sourceDigest: string, measuredSourceDurationMs: number): Promise<{ outcome: TranscribeOutcome; transcription: Transcription; bytes: Buffer }> {
 if (!validMeasuredSourceDuration(measuredSourceDurationMs)) throw new TranscribeError("duration_unavailable", "Measured source duration is unavailable");
 if (!DIGEST.test(sourceDigest)) throw new Error("Invalid transcription source digest");
 const parser = new FramedMediaStreamParser(source);
 const size = (await parser.getExactBytes(4)).readUInt32BE(0);
 if (size < 1 || size > 64 * 1024) throw new Error("Invalid transcription outcome size");
 const value: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await parser.getExactBytes(size)));
 if (record(value) && value.kind === "transcription-error") {
  const codes: readonly string[] = ["invalid_source", "source_unreadable", "too_long", "worker_unavailable", "duration_unavailable"];
  if (value.sourceDigest !== sourceDigest || typeof value.code !== "string" || !codes.includes(value.code) ||
   (value.detail !== undefined && (typeof value.detail !== "string" || value.detail.length > 1000))) throw new Error("Invalid transcription failure");
  throw new TranscribeError(value.code as TranscribeFailureCode, "The isolated transcription failed", value.detail as string | undefined);
 }
 if (!record(value) || value.kind !== "transcription" || value.sourceDigest !== sourceDigest || !record(value.transcript) || !record(value.tool) ||
  typeof value.durationMs !== "number" || !Number.isSafeInteger(value.durationMs * 16) || value.durationMs <= 0 || value.durationMs > TRANSCRIBE_MAX_WAV_BYTES / 32 ||
  typeof value.transcript.digest !== "string" || !DIGEST.test(value.transcript.digest) || !Number.isSafeInteger(value.transcript.bytes) ||
  Number(value.transcript.bytes) < 1 || Number(value.transcript.bytes) > TRANSCRIBE_MAX_RESPONSE_BYTES - 4096 || value.transcript.mediaType !== "application/json" ||
  value.tool.name !== "whisper.cpp" || typeof value.tool.version !== "string" || !value.tool.version || value.tool.version.length > 100) throw new Error("Invalid transcription outcome");
 const digestLength = (await parser.getExactBytes(4)).readUInt32BE(0);
 if (digestLength !== 71) throw new Error("Invalid transcription frame digest");
 const digest = (await parser.getExactBytes(digestLength)).toString("utf8");
 const payloadSize = (await parser.getExactBytes(8)).readBigUInt64BE(0);
 if (digest !== value.transcript.digest || payloadSize !== BigInt(Number(value.transcript.bytes))) throw new Error("Transcription frame does not match the outcome");
 const bytes = await parser.getExactBytes(Number(payloadSize));
 if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest) throw new Error("Transcription frame digest mismatch");
 parser.assertNoTrailingBytes();
 for await (const chunk of source) if (Buffer.from(chunk).length) throw new Error("Unexpected trailing transcription data");
 const data: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
 if (!record(data) || typeof data.text !== "string" || data.text.length > MAX_TEXT || !Array.isArray(data.words) || data.words.length > MAX_WORDS ||
  data.words.some((word: unknown) => !record(word) || typeof word.text !== "string" || word.text.length < 1 || word.text.length > 100 ||
   !Number.isSafeInteger(word.startMs) || !Number.isSafeInteger(word.endMs) || Number(word.startMs) < 0 || Number(word.endMs) < Number(word.startMs) ||
   (word.probability !== null && (typeof word.probability !== "number" || !Number.isFinite(word.probability) || word.probability < 0 || word.probability > 1)) || typeof word.voiced !== "boolean") ||
  !wordTimesValid(data.words, Math.min(value.durationMs, measuredSourceDurationMs + TRANSCRIBE_DURATION_TOLERANCE_MS)) ||
  data.text !== data.words.map((word: { text: string }) => word.text).join(" ")) throw new Error("Invalid transcription contents");
 // A shorter worker measurement only tightens the bound and is retained in the outcome.
 if (value.durationMs > measuredSourceDurationMs + TRANSCRIBE_DURATION_TOLERANCE_MS) {
  throw new Error(`Transcription duration exceeds measured source duration (${value.durationMs} ms, measured ${measuredSourceDurationMs} ms)`);
 }
 return { outcome: value as unknown as TranscribeOutcome, transcription: data as unknown as Transcription, bytes };
}
