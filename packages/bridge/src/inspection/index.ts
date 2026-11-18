import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateContainer } from "./container.ts";

/** The resolver is an authorization boundary: it must only return a local,
 * digest-verified artifact after the caller has been authorized. */
export type InspectionResolver = (digest: string) => Promise<{ path: string; digest: string } | null>;
export interface FrameCoordinate { frame: number; timeSeconds: number }
export interface VideoMetadata { sourceDigest: string; width: number; height: number; frameRate: string; durationSeconds: number | null; hasAudio: boolean }
export interface InspectionOutput {
 bytes: Buffer;
 digest: string;
 sourceDigest: string;
 contentType: "image/png" | "video/mp4";
 frames: FrameCoordinate[];
 clipWindow?: { startSeconds: number; endSeconds: number; hasAudio: boolean };
}

const MAX_FRAME = 1_000_000;
const MAX_STRIP_FRAMES = 24;
const MAX_CLIP_FRAMES = 150;
const MAX_OUTPUT = 16 * 1024 * 1024;
const MAX_LOG = 1024 * 1024;

// MOV/MP4 only. Disabling data references matters even with a protocol
// whitelist: the file protocol is needed for seekable local video input.
const INPUT_OPTIONS = ["-protocol_whitelist", "file", "-format_whitelist", "mov", "-f", "mov", "-enable_drefs", "0", "-use_absolute_path", "0"];

async function run(command: "ffmpeg" | "ffprobe", args: string[]): Promise<{ stdout: Buffer; stderr: string }> {
 if (command !== "ffmpeg" && command !== "ffprobe") throw new Error("Unsupported inspection tool");
 const { promise, resolve, reject } = Promise.withResolvers<{ stdout: Buffer; stderr: string }>();
 const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
 const stdout: Buffer[] = [];
 const stderr: Buffer[] = [];
 let outSize = 0;
 let errSize = 0;
 let failure: Error | undefined;
 const timer = setTimeout(() => { failure = new Error(`${command} timed out`); child.kill("SIGKILL"); }, 120_000);
 child.stdout.on("data", (chunk: Buffer) => {
  outSize += chunk.length;
  if (outSize > MAX_LOG) { failure = new Error(`${command} output exceeded limit`); child.kill("SIGKILL"); }
  else stdout.push(chunk);
 });
 child.stderr.on("data", (chunk: Buffer) => {
  errSize += chunk.length;
  if (errSize > MAX_LOG) { failure = new Error(`${command} diagnostics exceeded limit`); child.kill("SIGKILL"); }
  else stderr.push(chunk);
 });
 child.on("error", (error) => { failure = error; });
 child.on("close", (code) => {
  clearTimeout(timer);
  const diagnostic = Buffer.concat(stderr).toString("utf8");
  if (failure) reject(failure);
  else if (code !== 0) reject(new Error(`${command} failed (${code}): ${diagnostic.slice(-4000)}`));
  else resolve({ stdout: Buffer.concat(stdout), stderr: diagnostic });
 });
 return promise;
}

function validateFrame(frame: number): void {
 if (!Number.isSafeInteger(frame) || frame < 0 || frame > MAX_FRAME) throw new Error(`Invalid frame: ${frame}`);
}

function timestamps(stderr: string): number[] {
 return [...stderr.matchAll(/\bn:\s*\d+\s+pts:\s*-?\d+\s+pts_time:\s*(-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)/gi)].map((match) => Number(match[1]));
}

async function resolveSource(resolve: InspectionResolver, digest: string): Promise<string> {
 if (!/^sha256:[0-9a-f]{64}$/.test(digest)) throw new Error("Invalid source digest");
 const artifact = await resolve(digest);
 if (!artifact || artifact.digest !== digest || !artifact.path) throw new Error("Authorized artifact not found or digest mismatch");
 const info = await stat(artifact.path).catch(() => null);
 if (!info?.isFile()) throw new Error("Authorized artifact is missing or not a file");
 await validateContainer(artifact.path, info.size);
 return artifact.path;
}

async function probePath(path: string, sourceDigest: string): Promise<VideoMetadata> {
 const result = await run("ffprobe", ["-v", "error", ...INPUT_OPTIONS, "-select_streams", "v:0", "-show_entries", "stream=width,height,avg_frame_rate,duration:format=duration", "-of", "json", path]);
 let data: { streams?: Array<{ width?: number; height?: number; avg_frame_rate?: string; duration?: string }>; format?: { duration?: string } };
 try { data = JSON.parse(result.stdout.toString("utf8")); } catch { throw new Error("Invalid ffprobe metadata"); }
 const stream = data.streams?.[0];
 if (!stream || !Number.isSafeInteger(stream.width) || !Number.isSafeInteger(stream.height) || stream.width! < 1 || stream.height! < 1 || stream.width! > 8192 || stream.height! > 8192) throw new Error("Missing or unsupported video stream");
 const duration = Number(stream.duration ?? data.format?.duration);
 const audio = await run("ffprobe", ["-v", "error", ...INPUT_OPTIONS, "-select_streams", "a:0", "-show_entries", "stream=index", "-of", "json", path]);
 let hasAudio: boolean;
 try { const streams = JSON.parse(audio.stdout.toString("utf8")).streams; if (!Array.isArray(streams)) throw new Error(); hasAudio = streams.length > 0; } catch { throw new Error("Invalid audio stream metadata"); }
 return { sourceDigest, width: stream.width!, height: stream.height!, frameRate: stream.avg_frame_rate ?? "0/0", durationSeconds: Number.isFinite(duration) && duration >= 0 ? duration : null, hasAudio };
}

/** Construct per-request inspection operations using a trusted resolver. */
export function createMediaInspector(resolve: InspectionResolver) {
 async function probe(sourceDigest: string): Promise<VideoMetadata> {
  return probePath(await resolveSource(resolve, sourceDigest), sourceDigest);
 }

 async function render(sourceDigest: string, frames: number[], kind: "frame" | "strip" | "clip"): Promise<InspectionOutput> {
  const source = await resolveSource(resolve, sourceDigest);
  const metadata = await probePath(source, sourceDigest);
  const dir = await mkdtemp(join(tmpdir(), "backlot-inspection-"));
  const output = join(dir, kind === "clip" ? "clip.mp4" : "image.png");
  try {
   let clipWindow: InspectionOutput["clipWindow"];
   if (kind === "clip") {
    const end = frames[frames.length - 1]!;
    const timing = await run("ffmpeg", ["-nostdin", "-v", "info", "-xerror", ...INPUT_OPTIONS, "-i", source, "-map", "0:v:0", "-vf", `select=between(n\\,${frames[0]}\\,${end + 1}),showinfo`, "-an", "-fps_mode", "passthrough", "-frames:v", String(frames.length + 1), "-f", "null", "-"]);
    const points = timestamps(timing.stderr);
    if (points.length !== frames.length + 1 || points.some((point, i) => !Number.isFinite(point) || point < 0 || (i > 0 && point <= points[i - 1]!))) throw new Error("Cannot determine exact clip timing including the next frame");
    clipWindow = { startSeconds: points[0]!, endSeconds: points[points.length - 1]!, hasAudio: metadata.hasAudio };
    if (clipWindow.endSeconds - clipWindow.startSeconds > 30) throw new Error("Clip duration limit exceeded");
   }
   const select = frames.map((frame) => `eq(n\\,${frame})`).join("+");
   const scale = kind === "strip" ? "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2" : `scale=1280:720:force_original_aspect_ratio=decrease${kind === "clip" ? ":force_divisible_by=2" : ""}`;
   const filter = `select=${select},showinfo,${scale}` + (kind === "strip" ? `,tile=${Math.min(frames.length, 4)}x${Math.ceil(frames.length / 4)}` : kind === "clip" ? ",setpts=PTS-STARTPTS" : "");
   const args = ["-nostdin", "-y", "-v", "info", "-xerror"];
   if (clipWindow) args.push("-t", String(clipWindow.endSeconds));
   args.push(...INPUT_OPTIONS, "-i", source);
   if (clipWindow?.hasAudio) {
    args.push("-filter_complex", `[0:v:0]${filter}[v];[0:a:0]atrim=start=${clipWindow.startSeconds}:end=${clipWindow.endSeconds},asetpts=PTS-${clipWindow.startSeconds}/TB[a]`, "-map", "[v]", "-map", "[a]", "-c:a", "aac");
   } else args.push("-map", "0:v:0", "-vf", filter, "-an");
   args.push("-fps_mode", "passthrough");
   if (clipWindow) args.push("-t", String(clipWindow.endSeconds - clipWindow.startSeconds));
   else args.push("-frames:v", "1");
   args.push("-fs", String(MAX_OUTPUT));
   if (kind === "clip") args.push("-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart");
   args.push(output);
   const { stderr } = await run("ffmpeg", args);
   const times = timestamps(stderr);
   if (times.length !== frames.length || times.some((time) => !Number.isFinite(time))) throw new Error(`Failed to decode requested frames: requested ${frames.length}, decoded ${times.length}`);
   const info = await stat(output).catch(() => null);
   if (!info || info.size <= 0 || info.size >= MAX_OUTPUT) throw new Error("Inspection output missing or exceeds size limit");
   if (kind === "clip") {
    const checked = await run("ffprobe", ["-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames", "-of", "json", output]);
    let count: number;
    try { count = Number(JSON.parse(checked.stdout.toString("utf8")).streams?.[0]?.nb_read_frames); } catch { throw new Error("Invalid clip metadata"); }
    if (count !== frames.length) throw new Error("Clip output has fewer frames than requested");
    if (clipWindow?.hasAudio) {
     const audio = await run("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "a:0", "-show_entries", "stream=nb_read_packets", "-of", "json", output]);
     let packets: number;
     try { packets = Number(JSON.parse(audio.stdout.toString("utf8")).streams?.[0]?.nb_read_packets); } catch { throw new Error("Invalid output audio metadata"); }
     if (!Number.isFinite(packets) || packets < 1) throw new Error("Clip audio could not be decoded");
    }
   }
   const bytes = await readFile(output);
   return { bytes, digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, sourceDigest, contentType: kind === "clip" ? "video/mp4" : "image/png", frames: frames.map((frame, i) => ({ frame, timeSeconds: times[i]! })), ...(clipWindow ? { clipWindow } : {}) };
  } finally { await rm(dir, { recursive: true, force: true }); }
 }

 async function frame(sourceDigest: string, frame: number): Promise<InspectionOutput> {
  validateFrame(frame);
  return render(sourceDigest, [frame], "frame");
 }
 async function strip(sourceDigest: string, fromFrame: number, toFrame: number, stride: number): Promise<InspectionOutput> {
  validateFrame(fromFrame); validateFrame(toFrame);
  if (toFrame < fromFrame || !Number.isSafeInteger(stride) || stride < 1) throw new Error("Invalid strip range or stride");
  if (Math.floor((toFrame - fromFrame) / stride) + 1 > MAX_STRIP_FRAMES) throw new Error("Strip frame limit exceeded");
  const frames: number[] = [];
  for (let i = fromFrame; i <= toFrame; i += stride) frames.push(i);
  return render(sourceDigest, frames, "strip");
 }
 async function clip(sourceDigest: string, fromFrame: number, toFrame: number): Promise<InspectionOutput> {
  validateFrame(fromFrame); validateFrame(toFrame);
  if (toFrame < fromFrame || toFrame - fromFrame + 1 > MAX_CLIP_FRAMES) throw new Error("Invalid clip range or frame limit exceeded");
  return render(sourceDigest, Array.from({ length: toFrame - fromFrame + 1 }, (_, i) => fromFrame + i), "clip");
 }
 return { probe, frame, strip, clip };
}
