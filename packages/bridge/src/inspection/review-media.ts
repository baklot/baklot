import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, mkdir, open, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ConstituentFile } from "../media-framing.ts";
import { loadStudioToolRegistry } from "../../../pipeline/src/hosted/studio/tools.ts";
import { runToolCommand, type StudioCommandInput } from "../tool-command.ts";
import { studioReviewPartsDigest } from "../../../core/src/studio/review-media.ts";
import {
 REVIEW_AUDIO_RATE, REVIEW_MAX_FRAMES, REVIEW_MAX_WINDOWS, REVIEW_MAX_WINDOW_FRAMES, MEDIA_PROBE_TIMEOUT_MS,
 reviewAudioArgs, reviewAudioConcatGraph, reviewInputOptions, reviewKeyframeInterval, reviewPictureArgs, reviewWindowArgs,
 type ReviewProgramMediaType, type ReviewWindow,
} from "../review-profile.ts";
import { validateContainer } from "./container.ts";

const MAX_BYTES = 2 * 1024 * 1024 * 1024;
const TOOL_TIMEOUT_MS = 1_800_000;

export interface ReviewMediaRequest {
 readonly sourceDigest: string;
 readonly programMediaType: string;
 readonly rate: number | null;
 readonly windows: readonly ReviewWindow[];
 readonly parts?: readonly { readonly digest: string; readonly mediaType: string }[];
}
export interface ReviewMediaOptions { readonly maxOutputBytes?: number }
export interface ReviewImage {
 readonly digest: string;
 readonly bytes: number;
 readonly mediaType: "image/jpeg";
 readonly width: number;
 readonly height: number;
}
export interface ReviewSound {
 readonly durationUs: number;
 readonly loudness: { readonly integratedLufs: number | null; readonly loudnessRangeLu: number; readonly truePeakDbtp: number | null } | null;
}
export interface ReviewMediaOutcome {
 readonly kind: "review-media";
 readonly sourceDigest: string;
 readonly probe: { readonly frames: number; readonly rate: number; readonly width: number | null; readonly height: number | null; readonly audio: boolean; readonly durationSeconds: number };
 readonly sound: ReviewSound | null;
 readonly copy: { readonly digest: string; readonly bytes: number; readonly mediaType: "video/mp4" | "audio/mp4"; readonly frames: number; readonly keyframeInterval: number | null; readonly bFrames: 0; readonly moovFirst: true };
 readonly windows: readonly { readonly digest: string; readonly bytes: number; readonly start: number; readonly duration: number }[];
 readonly preview: ReviewImage | null;
 readonly strip: (ReviewImage & { readonly frames: readonly number[] }) | null;
 readonly tool: { readonly name: "ffmpeg"; readonly version: string };
}
export interface ReviewMediaResult { readonly outcome: ReviewMediaOutcome; readonly files: readonly ConstituentFile[] }
export type ReviewMediaFailureCode = "invalid_source" | "source_missing" | "source_unreadable" | "too_long" | "worker_unavailable";
export class ReviewMediaError extends Error {
 constructor(readonly code: ReviewMediaFailureCode, message: string, readonly detail?: string) { super(message); this.name = "ReviewMediaError"; }
}

type ReviewTool = (command: "ffmpeg" | "ffprobe", args: readonly string[], timeoutMs?: number, stderrOutput?: boolean) => Promise<string>;

/** Every source and derived input is bound to its verified digest in this private decoder directory. */
function reviewRunner(source: string, digest: string, mediaType: string): { readonly run: ReviewTool; readonly bind: (file: ConstituentFile, mediaType: string) => void } {
 const directory = dirname(source);
 const inputs = new Map<string, StudioCommandInput>([[basename(source), { path: source, digest, mediaType }]]);
 const workspace = { directory, resolveInput: async (name: string) => inputs.get(name) ?? null };
 const run: ReviewTool = async (command, args, timeoutMs = TOOL_TIMEOUT_MS, stderrOutput = false) => {
  const argument = (flag: string): string => {
   const index = args.indexOf(flag);
   if (index < 0 || args[index + 1] === undefined) throw new ReviewMediaError("worker_unavailable", `Missing ${flag}`);
   return args[index + 1]!;
  };
  let id: string;
  const params: Record<string, string | number> = {};
  if (command === "ffprobe") {
   id = args.includes("-show_frames") ? "review-keyframes" : args.includes("-count_frames") ? "review-count"
    : args.includes("stream=codec_type,duration:format=duration") ? "review-duration" : "review-probe";
   params.input = basename(args.at(-1)!);
  } else if (args.length === 1 && args[0] === "-version") {
   id = "review-version";
  } else if (args.includes("-hide_banner")) {
   id = "review-loudness";
   params.input = basename(argument("-i"));
  } else {
   params.input = basename(argument("-i"));
   params.output = basename(args.at(-1)!);
   params.limit = Number(argument("-fs"));
   const filter = args.includes("-vf") ? argument("-vf") : null;
   if (args[args.lastIndexOf("-f") + 1] === "image2") {
    id = filter?.startsWith("select=") ? "review-strip" : "review-preview";
    params.filter = filter ?? "";
   } else if (filter === null) {
    id = args.includes("-ss") ? "review-audio-window" : "review-audio";
    if (id === "review-audio-window") {
     params.start = argument("-ss");
     params.duration = argument("-t");
    }
   } else {
    const window = args.includes("-ss");
    const short = args.includes("-bsf:a");
    id = `review-${window ? "window" : "picture"}${short ? "-short" : ""}`;
    params["picture-filter"] = filter;
    params["sound-filter"] = argument("-af");
    params.keyframes = Number(argument("-g"));
    if (window) {
     params.start = argument("-ss");
     params.duration = argument("-t");
     params.frames = Number(argument("-frames:v"));
    } else if (short) params.duration = argument("-t");
    if (short) params["bitstream-filter"] = argument("-bsf:a");
   }
  }
  try {
   const result = await runToolCommand(loadStudioToolRegistry(), command, id, params, { ...workspace, deadlineMs: timeoutMs });
   if (result.exitCode !== 0) throw new ReviewMediaError("source_unreadable", `${command} failed: ${result.stderr.toString("utf8").slice(-1000)}`);
   return (stderrOutput ? result.stderr : result.stdout).toString("utf8");
  } catch (error) {
   if (error instanceof ReviewMediaError) throw error;
   const detail = error instanceof Error ? error.message : "media tool failed";
   if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new ReviewMediaError("worker_unavailable", `${command} could not start`);
   throw new ReviewMediaError(detail.includes("timed out") ? "worker_unavailable" : "source_unreadable", detail);
  }
 };
 return { run, bind: (file, type) => inputs.set(basename(file.path), { path: file.path, digest: file.digest, mediaType: type }) };
}

type ProbeStream = { codec_type?: string; avg_frame_rate?: string; nb_read_frames?: string; duration?: string; width?: number; height?: number; has_b_frames?: number };
type Probe = { streams?: ProbeStream[]; format?: { duration?: string } };
async function probe(runTool: ReviewTool, path: string, mediaType: ReviewProgramMediaType, countFrames = false): Promise<Probe> {
 const raw = await runTool("ffprobe", ["-v", "error", ...reviewInputOptions(mediaType), ...(countFrames ? ["-count_frames"] : []),
  "-show_entries", "stream=codec_type,avg_frame_rate,nb_read_frames,duration,width,height,has_b_frames:format=duration", "-of", "json", path]);
 try {
  const value = JSON.parse(raw) as Probe;
  if (!value || !Array.isArray(value.streams)) throw new Error();
  return value;
 } catch { throw new ReviewMediaError("source_unreadable", "Invalid media probe"); }
}
function durationOf(stream: ProbeStream, data: Probe): number {
 for (const candidate of [stream.duration, data.format?.duration]) {
  const duration = Number(candidate);
  if (Number.isFinite(duration) && duration > 0) return duration;
 }
 throw new ReviewMediaError("source_unreadable", "Media duration unavailable");
}

async function reviewLoudness(runTool: ReviewTool, path: string, mediaType: ReviewProgramMediaType): Promise<NonNullable<ReviewSound["loudness"]>> {
 const stderr = await runTool("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-v", "info",
  ...reviewInputOptions(mediaType), "-i", path, "-map", "0:a:0", "-vn",
  "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"], TOOL_TIMEOUT_MS, true);
 const start = stderr.lastIndexOf("Summary:");
 const summary = start < 0 ? "" : stderr.slice(start);
 const integrated = /\bI:\s+(-?\d+\.\d|-inf)\s+LUFS\b/.exec(summary)?.[1];
 const range = /\bLRA:\s+(-?\d+\.\d)\s+LU\b/.exec(summary)?.[1];
 const peak = /\bPeak:\s+(-?\d+\.\d|-inf)\s+dBFS\b/.exec(summary)?.[1];
 if (integrated === undefined || range === undefined || peak === undefined) throw new ReviewMediaError("source_unreadable", "Loudness summary is unavailable");
 const integratedValue = integrated === "-inf" ? null : Number(integrated);
 const rangeValue = Number(range), peakValue = peak === "-inf" ? null : Number(peak);
 if ((integratedValue !== null && !Number.isFinite(integratedValue)) || !Number.isFinite(rangeValue) || rangeValue < 0 ||
  (peakValue !== null && !Number.isFinite(peakValue))) throw new ReviewMediaError("source_unreadable", "Invalid loudness summary");
 return {
  integratedLufs: integratedValue === null || integratedValue <= -70 ? null : integratedValue,
  loudnessRangeLu: rangeValue, truePeakDbtp: peakValue
 };
}

/** Reads only container metadata inside the decoder. No review copy is made. */
export async function probeMediaDuration(path: string, mediaType: string, sourceDigest?: string): Promise<number> {
 const normalized = typeof mediaType === "string" ? mediaType.toLowerCase() : "";
 let options: string[];
 let streamType: "video" | "audio";
 let container = false;
 switch (normalized) {
  case "video/mp4": case "video/quicktime":
   options = reviewInputOptions("video/mp4"); streamType = "video"; container = true; break;
  case "audio/mp4":
   options = reviewInputOptions("audio/mp4"); streamType = "audio"; container = true; break;
  case "audio/mpeg":
   options = reviewInputOptions("audio/mpeg"); streamType = "audio"; break;
  case "audio/wav": case "audio/x-wav":
   options = reviewInputOptions("audio/wav"); streamType = "audio"; break;
  case "audio/flac": case "audio/x-flac":
   options = ["-protocol_whitelist", "file", "-format_whitelist", "flac", "-f", "flac"]; streamType = "audio"; break;
  default:
   throw new ReviewMediaError("invalid_source", "Unsupported timed media type");
 }
 const info = await stat(path).catch(() => null);
 if (!info?.isFile() || info.size < 1) throw new ReviewMediaError("source_unreadable", "Source is missing or empty");
 if (info.size > MAX_BYTES) throw new ReviewMediaError("too_long", "Source exceeds the media limit");
 const digest = sourceDigest ?? (await outputFile(path)).digest;
 const runTool = reviewRunner(path, digest, normalized === "video/quicktime" ? "video/mp4" : normalized).run;
 try {
  if (container) await validateContainer(path, info.size);
  const raw = await runTool("ffprobe", ["-v", "error", ...options, "-show_entries", "stream=codec_type,duration:format=duration", "-of", "json", path], MEDIA_PROBE_TIMEOUT_MS);
  const value: unknown = JSON.parse(raw);
  if (!value || typeof value !== "object" || !("streams" in value) || !Array.isArray(value.streams)) throw new Error("Invalid media probe");
  const data = value as Probe;
  const stream = data.streams!.find(item => item && item.codec_type === streamType);
  if (!stream) throw new Error("Required source stream is missing");
  return durationOf(stream, data);
 } catch (error) {
  if (error instanceof ReviewMediaError) throw error;
  throw new ReviewMediaError("source_unreadable", error instanceof Error ? error.message : "Media could not be read");
 }
}
function rateOf(value: string | undefined): number {
 const match = /^(\d+)\/(\d+)$/.exec(value ?? "");
 if (!match || Number(match[2]) === 0) return NaN;
 return Number(match[1]) / Number(match[2]);
}
function validRate(rate: unknown): rate is number {
 return typeof rate === "number" && Number.isSafeInteger(rate) && rate >= 1 && rate <= 120;
}
function mediaTypeOf(value: string): ReviewProgramMediaType {
 if (["video/mp4", "audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac"].includes(value)) return value as ReviewProgramMediaType;
 throw new ReviewMediaError("invalid_source", "Unsupported review media type");
}
function validateRequest(request: ReviewMediaRequest): void {
 if (!request || typeof request.sourceDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(request.sourceDigest) || (request.rate !== null && !validRate(request.rate)) ||
  !Array.isArray(request.windows) || request.windows.length > REVIEW_MAX_WINDOWS || request.windows.some(window =>
   !window || !Number.isSafeInteger(window.start) || window.start < 0 || !Number.isSafeInteger(window.duration) || window.duration < 1 || window.duration > REVIEW_MAX_WINDOW_FRAMES)) {
  throw new ReviewMediaError("invalid_source", "Invalid review media request");
 }
}
async function moovFirst(path: string): Promise<boolean> {
 const file = await open(path, "r");
 try {
  const info = await file.stat();
  async function box(offset: number): Promise<{ type: string; size: number } | null> {
   if (offset + 8 > info.size) return null;
   const header = Buffer.alloc(16);
   const { bytesRead } = await file.read(header, 0, 16, offset);
   if (bytesRead < 8) return null;
   let size = header.readUInt32BE(0);
   if (size === 1) {
    if (bytesRead < 16 || header.readBigUInt64BE(8) > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    size = Number(header.readBigUInt64BE(8));
   } else if (size === 0) size = info.size - offset;
   if (size < 8 || offset + size > info.size) return null;
   return { type: header.toString("ascii", 4, 8), size };
  }
  const first = await box(0);
  if (!first || first.type !== "ftyp") return false;
  return (await box(first.size))?.type === "moov";
 } finally { await file.close(); }
}
async function outputFile(path: string): Promise<ConstituentFile> {
 const info = await stat(path);
 if (!info.isFile() || info.size < 1 || info.size > MAX_BYTES) throw new ReviewMediaError("source_unreadable", "Invalid encoded output");
 const hash = createHash("sha256");
 for await (const chunk of createReadStream(path)) hash.update(chunk as Buffer);
 return { digest: `sha256:${hash.digest("hex")}`, path, size: info.size };
}
async function checkPicture(runTool: ReviewTool, path: string, frames: number, rate: number): Promise<{ width: number; height: number; audio: boolean }> {
 const data = await probe(runTool, path, "video/mp4", true);
 const video = data.streams!.find(stream => stream.codec_type === "video");
 const indexFirst = await moovFirst(path);
 if (!video || Number(video.nb_read_frames) !== frames || video.has_b_frames !== 0 || rateOf(video.avg_frame_rate) !== rate ||
  !Number.isSafeInteger(video.width) || !Number.isSafeInteger(video.height) || !video.width || !video.height || video.width > 1280 || video.height > 8192 || !indexFirst) {
  throw new ReviewMediaError("source_unreadable", `Encoded picture does not match the review profile: expected ${frames} frames at ${rate}; probe ${JSON.stringify(video)}; index first ${indexFirst}`);
 }
 const raw = await runTool("ffprobe", ["-v", "error", ...reviewInputOptions("video/mp4"), "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=key_frame,best_effort_timestamp_time", "-of", "json", path]);
 let flags: unknown;
 try {
  const result: unknown = JSON.parse(raw);
  if (!result || typeof result !== "object" || !("frames" in result)) throw new Error();
  flags = result.frames;
 } catch { throw new ReviewMediaError("source_unreadable", "Invalid key frame probe"); }
 const interval = reviewKeyframeInterval(rate);
 if (!Array.isArray(flags) || flags.length !== frames || flags.some((frame: unknown, index: number) =>
  !frame || typeof frame !== "object" || !("key_frame" in frame) || frame.key_frame !== (index % interval === 0 ? 1 : 0) ||
  !("best_effort_timestamp_time" in frame) || typeof frame.best_effort_timestamp_time !== "string" ||
  !Number.isFinite(Number(frame.best_effort_timestamp_time)) || Math.abs(Number(frame.best_effort_timestamp_time) - index / rate) > 0.000002)) {
  throw new ReviewMediaError("source_unreadable", "Encoded frame timestamps or key frames do not match the review profile");
 }
 return { width: video.width, height: video.height, audio: data.streams!.some(stream => stream.codec_type === "audio") };
}
function imageArgs(source: string, output: string, filter: string): string[] {
 return ["-nostdin", "-y", "-v", "error", "-xerror", ...reviewInputOptions("video/mp4"), "-i", source,
  "-map", "0:v:0", "-an", "-vf", filter, "-frames:v", "1", "-c:v", "mjpeg", "-q:v", "6", "-update", "1", "-f", "image2", output];
}

/** The source path is digest-verified by the decoder before this function runs. */
export async function runReviewMedia(path: string, request: ReviewMediaRequest, options: ReviewMediaOptions = {}): Promise<ReviewMediaResult> {
 validateRequest(request);
 const limit = options.maxOutputBytes ?? MAX_BYTES;
 if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_BYTES) throw new ReviewMediaError("invalid_source", "Invalid review output limit");
 const mediaType = mediaTypeOf(request.programMediaType);
 const info = await stat(path).catch(() => null);
 if (!info?.isFile() || info.size < 1) throw new ReviewMediaError("source_unreadable", "Source is missing or empty");
 if (info.size > MAX_BYTES) throw new ReviewMediaError("too_long", "Source exceeds the media limit");
 const runner = reviewRunner(path, request.sourceDigest, mediaType);
 const runTool = runner.run;
 try {
  if (mediaType === "video/mp4" || mediaType === "audio/mp4") await validateContainer(path, info.size);
  const source = await probe(runTool, path, mediaType, mediaType === "video/mp4");
  const picture = mediaType === "video/mp4";
  const stream = source.streams!.find(item => item.codec_type === (picture ? "video" : "audio"));
  const audioStream = source.streams!.find(item => item.codec_type === "audio");
  if (!stream) throw new ReviewMediaError("source_unreadable", "Required source stream is missing");
  const durationSeconds = durationOf(stream, source);
  const sourceRate = picture ? rateOf(stream.avg_frame_rate) : NaN;
  const rate = request.rate ?? (picture ? sourceRate : REVIEW_AUDIO_RATE);
  if (!validRate(rate)) throw new ReviewMediaError("invalid_source", "The source rate must be a whole number from 1 to 120");
  const sourceFrames = picture ? Number(stream.nb_read_frames) : Math.round(durationSeconds * rate);
  if (!Number.isSafeInteger(sourceFrames) || sourceFrames < 1) throw new ReviewMediaError("source_unreadable", "Source frame count unavailable");
  const frames = picture && sourceRate !== rate ? Math.round(durationSeconds * rate) : sourceFrames;
  if (sourceFrames > REVIEW_MAX_FRAMES || frames > REVIEW_MAX_FRAMES) throw new ReviewMediaError("too_long", "Source has too many frames");
  if (frames < 1) throw new ReviewMediaError("source_unreadable", "Source has no frames at the review rate");
  const version = (await runTool("ffmpeg", ["-version"])).match(/^ffmpeg version\s+(\S+)/m)?.[1];
  if (!version || version.length > 200) throw new ReviewMediaError("worker_unavailable", "ffmpeg version unavailable");
  const metadataBudget = 4096 + request.windows.length * 256;
  let used = metadataBudget;
  async function encodeBounded(args: string[], output: string, fileLimit = MAX_BYTES): Promise<ConstituentFile> {
   const available = Math.min(fileLimit, limit - used - 83);
   if (available < 1) throw new ReviewMediaError("too_long", "Review output exceeds its limit");
   try {
    await runTool("ffmpeg", [...args.slice(0, -1), "-flush_packets", "1", "-fs", String(available), output]);
   } catch (error) {
    const partial = await stat(output).catch(() => null);
    if (partial && partial.size >= available) throw new ReviewMediaError("too_long", "Review output exceeds its limit");
    throw error;
   }
   const encoded = await stat(output).catch(() => null);
   if (encoded && encoded.size >= available) throw new ReviewMediaError("too_long", "Review output exceeds its limit");
   const file = await outputFile(output);
   runner.bind(file, output.endsWith(".mp4") ? "video/mp4" : output.endsWith(".m4a") ? "audio/mp4" : "image/jpeg");
   used += file.size + 83;
   return file;
  }
  const dir = dirname(path), copyPath = join(dir, picture ? "review-copy.mp4" : "review-copy.m4a");
  const copyFile = await encodeBounded(picture ? reviewPictureArgs(path, copyPath, rate, frames) : reviewAudioArgs(path, copyPath, mediaType), copyPath);
  const checked = picture ? await checkPicture(runTool, copyPath, frames, rate) : null;
  if (checked && source.streams!.some(item => item.codec_type === "audio") && !checked.audio) throw new ReviewMediaError("source_unreadable", "The review copy lost its sound track");
  if (!picture) {
   const audioCopy = await probe(runTool, copyPath, "audio/mp4");
   const audioStream = audioCopy.streams!.find(item => item.codec_type === "audio");
   if (!audioStream || !await moovFirst(copyPath)) throw new ReviewMediaError("source_unreadable", "Encoded sound does not match the review profile");
   if (durationOf(audioStream, audioCopy) + 2048 / 48000 < durationSeconds) throw new ReviewMediaError("too_long", "Encoded sound was cut short by the output limit");
  }
  const copyHasAudio = checked?.audio ?? true;
  if (copyHasAudio && !audioStream) throw new ReviewMediaError("source_unreadable", "Source sound track is missing");
  const audioDurationUs = audioStream ? Math.round(durationOf(audioStream, source) * 1_000_000) : null;
  if (audioDurationUs !== null && (!Number.isSafeInteger(audioDurationUs) || audioDurationUs < 1)) throw new ReviewMediaError("source_unreadable", "Sound duration unavailable");
  const sound: ReviewSound | null = copyHasAudio
   ? { durationUs: audioDurationUs!, loudness: picture ? null : await reviewLoudness(runTool, path, mediaType) }
   : null;
  if (used > limit) throw new ReviewMediaError("too_long", "Review output exceeds its limit");
  const files: ConstituentFile[] = [copyFile];
  const windows: Array<{ digest: string; bytes: number; start: number; duration: number }> = [];
  for (const [index, window] of request.windows.entries()) {
   if (window.start >= frames) throw new ReviewMediaError("invalid_source", "Window starts outside the program");
   const bounded = { start: window.start, duration: Math.min(window.duration, frames - window.start) };
   const windowPath = join(dir, `review-window-${index}.${picture ? "mp4" : "m4a"}`);
   const file = await encodeBounded(reviewWindowArgs(copyPath, windowPath, rate, bounded, picture ? "video/mp4" : "audio/mp4"), windowPath);
   if (picture) {
    const windowFacts = await checkPicture(runTool, windowPath, bounded.duration, rate);
    if (checked?.audio && !windowFacts.audio) throw new ReviewMediaError("source_unreadable", "The review window lost its sound track");
   } else {
    const audioWindow = await probe(runTool, windowPath, "audio/mp4");
    if (!audioWindow.streams!.some(item => item.codec_type === "audio") || audioWindow.streams!.some(item => item.codec_type === "video") || !await moovFirst(windowPath)) throw new ReviewMediaError("source_unreadable", "The sound window is unreadable");
   }
   files.push(file);
   windows.push({ digest: file.digest, bytes: file.size, ...bounded });
  }
  let preview: ReviewImage | null = null;
  let strip: (ReviewImage & { readonly frames: readonly number[] }) | null = null;
  if (checked) {
   const previewPath = join(dir, "review-preview.jpg");
   const previewScale = Math.min(1, 1024 / Math.max(checked.width, checked.height));
   const previewWidth = Math.max(2, Math.floor(checked.width * previewScale / 2) * 2);
   const previewHeight = Math.max(2, Math.floor(checked.height * previewScale / 2) * 2);
   const previewFile = await encodeBounded(imageArgs(copyPath, previewPath, `scale=${previewWidth}:${previewHeight}:flags=bicubic`), previewPath, 2 * 1024 * 1024);
   files.push(previewFile);
   preview = { digest: previewFile.digest, bytes: previewFile.size, mediaType: "image/jpeg", width: previewWidth, height: previewHeight };
   const count = Math.min(24, frames);
   const points = Array.from({ length: count }, (_, index) => count === 1 ? 0 : Math.floor(index * (frames - 1) / (count - 1)));
   const scale = Math.min(1, 256 / Math.max(checked.width, checked.height));
   const width = Math.max(2, Math.floor(checked.width * scale / 2) * 2), height = Math.max(2, Math.floor(checked.height * scale / 2) * 2);
   const columns = Math.min(6, count), rows = Math.ceil(count / columns);
   const select = points.map(frame => `eq(n\\,${frame})`).join("+");
   const stripPath = join(dir, "review-strip.jpg");
   const stripFile = await encodeBounded(imageArgs(copyPath, stripPath, `select='${select}',scale=${width}:${height}:flags=bicubic,tile=${columns}x${rows}`), stripPath, 2 * 1024 * 1024);
   files.push(stripFile);
   strip = { digest: stripFile.digest, bytes: stripFile.size, mediaType: "image/jpeg", width, height, frames: points };
  }
  const outcome: ReviewMediaOutcome = {
   kind: "review-media", sourceDigest: request.sourceDigest,
   probe: { frames, rate, width: checked?.width ?? null, height: checked?.height ?? null, audio: copyHasAudio, durationSeconds }, sound,
   copy: { digest: copyFile.digest, bytes: copyFile.size, mediaType: picture ? "video/mp4" : "audio/mp4", frames, keyframeInterval: picture ? reviewKeyframeInterval(rate) : null, bFrames: 0, moovFirst: true },
   windows, preview, strip, tool: { name: "ffmpeg", version },
  };
  const framedBytes = files.reduce((sum, file) => sum + file.size + Buffer.byteLength(file.digest) + 12, 4 + Buffer.byteLength(JSON.stringify(outcome)));
  if (framedBytes > limit) throw new ReviewMediaError("too_long", "Review output exceeds its limit");
  return { outcome, files };
 } catch (error) {
  if (error instanceof ReviewMediaError) throw error;
  throw new ReviewMediaError("source_unreadable", error instanceof Error ? error.message : "Media could not be decoded");
 }
}

/** The decoder verifies each framed file against its digest before passing it here. */
export async function runReviewMediaParts(
 directory: string, request: ReviewMediaRequest,
 files: ReadonlyMap<string, string>, options: ReviewMediaOptions = {},
): Promise<ReviewMediaResult> {
 const parts = request.parts;
 if (!parts || parts.length < 2 || parts.length > 500 || request.programMediaType !== "audio/mp4" ||
  parts.some(part => !/^sha256:[0-9a-f]{64}$/.test(part.digest) || !["audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac"].includes(part.mediaType)) ||
  studioReviewPartsDigest(parts) !== request.sourceDigest) throw new ReviewMediaError("invalid_source", "Invalid sound parts");
 let sequence: { path: string; digest: string; mediaType: string }[] = parts.map(part => {
  const path = files.get(part.digest);
  if (!path) throw new ReviewMediaError("source_missing", "A sound part is missing");
  return { path, digest: part.digest, mediaType: part.mediaType };
 });
 try {
  let level = 0;
  while (sequence.length > 1) {
   const next: typeof sequence = [];
   for (let start = 0; start < sequence.length; start += 64) {
    const group = sequence.slice(start, start + 64);
    if (group.length === 1) { next.push(group[0]!); continue; }
    const work = join(directory, `concat-${level}-${start}`);
    await mkdir(work, { mode: 0o700 });
    const inputs: typeof sequence = [];
    for (const [index, part] of group.entries()) {
     const path = join(work, `part-${index}.audio`);
     // Hard links can resolve to another link's path on macOS, outside this command's private workspace.
     await copyFile(part.path, path, constants.COPYFILE_FICLONE);
     inputs.push({ ...part, path });
    }
    const workspace = { directory: work, resolveInput: async (name: string): Promise<StudioCommandInput | null> => name === "part-%d.audio" ? { sequence: inputs } : null, deadlineMs: TOOL_TIMEOUT_MS };
    const result = await runToolCommand(loadStudioToolRegistry(), "ffmpeg", "review-audio-concat", {
     input: "part-%d.audio", graph: reviewAudioConcatGraph(inputs.length), limit: MAX_BYTES, output: "parts.wav",
    }, workspace);
    if (result.exitCode !== 0) throw new ReviewMediaError("source_unreadable", "A sound part could not be decoded");
    const rendered = await outputFile(join(work, "parts.wav"));
    if (rendered.size >= MAX_BYTES) throw new ReviewMediaError("too_long", "Concatenated sound exceeds the media limit");
    next.push({ path: rendered.path, digest: rendered.digest, mediaType: "audio/wav" });
   }
   sequence = next;
   level++;
  }
  const rendered = sequence[0]!;
  const { parts: _parts, ...single } = request;
  const review = await runReviewMedia(rendered.path, { ...single, sourceDigest: rendered.digest, programMediaType: "audio/wav" }, options);
  return { ...review, outcome: { ...review.outcome, sourceDigest: request.sourceDigest } };
 } catch (error) {
  if (error instanceof ReviewMediaError) throw error;
  throw new ReviewMediaError("source_unreadable", error instanceof Error ? error.message : "A sound part could not be decoded");
 }
}
