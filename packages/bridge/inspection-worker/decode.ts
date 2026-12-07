import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable, Transform } from "node:stream";
import { spawn } from "node:child_process";
import { createMediaInspector } from "../src/inspection/index.ts";
import { runReviewMedia, runReviewMediaParts, probeMediaDuration, ReviewMediaError, type ReviewMediaRequest } from "../src/inspection/review-media.ts";
import { runMaster, masterOutputPath, MasterError } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";
import { runListeningRough } from "../src/inspection/listening-rough.ts";
import type { ListeningRoughRequest } from "../src/inspection/listening-rough-types.ts";
import { runTranscription, TranscribeError, type TranscribeRequest, type TranscribeResult } from "../src/inspection/transcribe.ts";
import { TRANSCRIBE_TIMEOUT_MS } from "../src/sandbox-launch.ts";
import { FramedMediaStreamParser, writeFramedMediaStream, type ConstituentFile } from "../src/media-framing.ts";
import { once } from "node:events";
import { loadStudioPack } from "../../pipeline/src/hosted/studio/pack/load.ts";
import { measureFromStream } from "./measure.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";

const MAX_SOURCE = 2 * 1024 * 1024 * 1024;

export function isArtifactDigest(value: unknown): value is ArtifactDigest {
 return typeof value === "string" && /^sha256:[0-9a-f]{64}$/.test(value);
}

export interface ContactSheetItem {
 readonly digest: string;
 readonly shotId: string;
 readonly sceneId: string;
 readonly ordinal: number;
}

interface LegacyDecoderRequest {
 readonly operation: "probe" | "probe_audio" | "image_to_video" | "frame" | "strip" | "clip" | "contact_sheet";
 readonly sourceDigest: string;
 readonly frame?: number;
 readonly fromFrame?: number;
 readonly toFrame?: number;
 readonly stride?: number;
 readonly fps?: number;
 readonly width?: number;
 readonly height?: number;
 readonly targetFrames?: number;
 readonly items?: readonly ContactSheetItem[];
 readonly columns?: number;
}

export type DecoderRequest = LegacyDecoderRequest | { readonly operation: "inspect_timeline_archive"; readonly sourceDigest: string } | (ReviewMediaRequest & { readonly operation: "review_media" }) | (MasterRequest & { readonly operation: "master" }) | (ListeningRoughRequest & { readonly operation: "listening_rough" }) | { readonly operation: "probe_media"; readonly sourceDigest: string; readonly mediaType: string } | (TranscribeRequest & { readonly operation: "transcribe" }) | { readonly operation: "measure"; readonly sourceDigest?: undefined };

function sanitizeLabel(text: string): string {
 // Strip control characters, quotes, and format injection; bounded to 64 chars
 return text
  .replace(/[^a-zA-Z0-9_\-\.\:\/ ]/g, "_")
  .trim()
  .slice(0, 64);
}

function runBinary(executable: "ffmpeg" | "ffprobe", args: readonly string[]): Promise<{ stdout: string; stderr: string; code: number | null }> {
 if (executable !== "ffmpeg" && executable !== "ffprobe") throw new Error("Unsupported decoder executable");
 const { promise, resolve } = Promise.withResolvers<{ stdout: string; stderr: string; code: number | null }>();
 const proc = spawn(executable, args as string[], { stdio: ["ignore", "pipe", "pipe"] });
 const outChunks: Buffer[] = [];
 const errChunks: Buffer[] = [];
 proc.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
 proc.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
 proc.on("error", () => resolve({ stdout: "", stderr: "process failed to spawn", code: -1 }));
 proc.on("close", (code) => {
  resolve({
   stdout: Buffer.concat(outChunks).toString("utf8"),
   stderr: Buffer.concat(errChunks).toString("utf8"),
   code,
  });
 });
 return promise;
}

/** Timeline requests carry bounded JSON before the archive, avoiding HTTP/2
 * metadata header limits without staging account data in the parent process. */
export async function readTimelineEnvelope(input: Readable, expectedOperation: "inspect_timeline_archive" | "review_media" | "master" | "listening_rough" = "inspect_timeline_archive"): Promise<{ request: DecoderRequest; source: Readable }> {
 const iterator = input[Symbol.asyncIterator]();
 let pending: Buffer<ArrayBufferLike> = Buffer.alloc(0);
 async function exact(length: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let remaining = length;
  while (remaining > 0) {
   if (pending.length === 0) {
    const next = await iterator.next();
    if (next.done) throw new Error("Truncated timeline metadata");
    pending = Buffer.from(next.value);
   }
   const count = Math.min(remaining, pending.length);
   chunks.push(pending.subarray(0, count));
   pending = pending.subarray(count);
   remaining -= count;
  }
  return Buffer.concat(chunks, length);
 }
 const size = (await exact(4)).readUInt32BE(0);
 if (size < 1 || size > 1024 * 1024) throw new Error("Invalid timeline metadata size");
 const bytes = await exact(size);
 let request: DecoderRequest;
 try { request = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
 catch { throw new Error("Invalid timeline metadata JSON"); }
 if (!request || request.operation !== expectedOperation) throw new Error("Invalid decoder envelope operation");
 const source = Readable.from((async function*() {
  if (pending.length) yield pending;
  for (; ;) {
   const next = await iterator.next();
   if (next.done) return;
   yield next.value;
  }
 })(), { objectMode: false });
 return { request, source };
}

async function main() {
 const metadata = process.argv[2];
 if (!metadata || metadata.length > 16384 || !/^[A-Za-z0-9_-]+$/.test(metadata)) throw new Error("invalid metadata parameter");
 const modelSource = process.argv[3];
 if ((modelSource !== undefined && modelSource !== "--local-models") || process.argv.length > 4 ||
  (modelSource === "--local-models" && process.env.NODE_ENV === "production")) throw new Error("invalid decoder model source");
 const stdinSource = typeof Bun !== "undefined" && Bun.stdin
  ? Readable.fromWeb(Bun.stdin.stream() as unknown as Parameters<typeof Readable.fromWeb>[0])
  : process.stdin;
 const envelope = metadata === "timeline-v1" || metadata === "review-media-v1" || metadata === "master-v1" || metadata === "listening-rough-v1"
  ? await readTimelineEnvelope(stdinSource, metadata === "timeline-v1" ? "inspect_timeline_archive" : metadata === "master-v1" ? "master" : metadata === "listening-rough-v1" ? "listening_rough" : "review_media")
  : { request: JSON.parse(Buffer.from(metadata, "base64url").toString("utf8")) as DecoderRequest, source: stdinSource };
 const { request, source } = envelope;
 // A measure request carries its own framed, per-file digests, so it does not take the single source path below.
 if (request && request.operation === "measure") {
  process.stdout.write(JSON.stringify(await measureFromStream(source, modelSource === "--local-models" ? "local" : "sandbox")));
  return;
 }
 if (!request || !isArtifactDigest(request.sourceDigest)) {
  throw new Error("invalid source digest in request");
 }

 const decoder = loadStudioPack().code.decoder;
 const validOps = ["probe", "probe_audio", "image_to_video", "frame", "strip", "clip", "contact_sheet", "review_media", "master", "listening_rough", "probe_media", "transcribe", ...Object.keys(decoder)];
 if (!validOps.includes(request.operation)) {
  throw new Error(`unsupported decoder operation: ${request.operation}`);
 }

 const dir = await mkdtemp(join(tmpdir(), "backlot-decoder-"));
 try {
  if (request.operation === "listening_rough") {
   let outcome: unknown;
   let files: readonly ConstituentFile[] = [];
   try {
    if (!request.score || !Array.isArray(request.recordings) || request.recordings.length > 200) throw new ReviewMediaError("invalid_source", "Invalid listening rough request");
    const refs = [request.score, ...request.recordings.flatMap((recording: ListeningRoughRequest["recordings"][number]) => Array.isArray(recording.lines) ? recording.lines.map((line: ListeningRoughRequest["recordings"][number]["lines"][number]) => line.file) : [])];
    if (refs.length < 2 || refs.length > 2001 || refs.some(ref => !ref || !isArtifactDigest(ref.digest))) throw new ReviewMediaError("invalid_source", "Invalid listening rough files");
    const parser = new FramedMediaStreamParser(source), inputs = new Map<string, string>();
    for (const digest of [...new Set(refs.map(ref => ref.digest))]) {
     const received = await parser.readFiles(dir, 1), path = received.get(digest);
     if (!path) throw new ReviewMediaError("source_unreadable", "A listening rough file does not match its digest");
     inputs.set(digest, path);
    }
    parser.assertNoTrailingBytes();
    for await (const chunk of source) if (Buffer.from(chunk).length) throw new ReviewMediaError("invalid_source", "Unexpected listening rough data");
    const { operation: _operation, ...input } = request;
    const response = await runListeningRough(dir, input, inputs);
    outcome = response.outcome;
    files = response.files;
   } catch (error) {
    outcome = { kind: "listening-rough-error", sourceDigest: request.sourceDigest, code: error instanceof ReviewMediaError ? error.code : "source_unreadable", detail: error instanceof Error ? error.message.slice(0, 1000) : "The listening rough could not be rendered" };
   }
   const json = Buffer.from(JSON.stringify(outcome), "utf8"), header = Buffer.alloc(4);
   header.writeUInt32BE(json.length);
   if (!process.stdout.write(header)) await once(process.stdout, "drain");
   if (!process.stdout.write(json)) await once(process.stdout, "drain");
   await writeFramedMediaStream(files, process.stdout);
   return;
  }
  if (request.operation === "review_media" && request.parts !== undefined) {
   let outcome: unknown;
   let files: readonly ConstituentFile[] = [];
   try {
    if (!Array.isArray(request.parts) || request.parts.length < 2 || request.parts.length > 500 ||
     request.parts.some(part => !part || !isArtifactDigest(part.digest) || typeof part.mediaType !== "string")) throw new ReviewMediaError("invalid_source", "Invalid sound parts");
    const digests = [...new Set(request.parts.map(part => part.digest))];
    const parser = new FramedMediaStreamParser(source);
    const inputs = new Map<string, string>();
    for (const digest of digests) {
     const received = await parser.readFiles(dir, 1);
     const file = received.get(digest);
     if (!file) throw new ReviewMediaError("source_unreadable", "A framed sound part does not match its digest");
     inputs.set(digest, file);
    }
    parser.assertNoTrailingBytes();
    for await (const chunk of source) if (Buffer.from(chunk).length) throw new ReviewMediaError("invalid_source", "Unexpected sound part data");
    const response = await runReviewMediaParts(dir, request, inputs);
    outcome = response.outcome;
    files = response.files;
   } catch (error) {
    outcome = { kind: "review-media-error", sourceDigest: request.sourceDigest, code: error instanceof ReviewMediaError ? error.code : "source_unreadable", detail: error instanceof Error ? error.message.slice(0, 1000) : "Media could not be decoded" };
   }
   const json = Buffer.from(JSON.stringify(outcome), "utf8");
   const header = Buffer.alloc(4);
   header.writeUInt32BE(json.length);
   if (!process.stdout.write(header)) await once(process.stdout, "drain");
   if (!process.stdout.write(json)) await once(process.stdout, "drain");
   await writeFramedMediaStream(files, process.stdout);
   return;
  }
  const path = join(dir, "source.bin");
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({
   transform(chunk: Buffer, _encoding, callback) {
    size += chunk.length;
    if (size > MAX_SOURCE) return callback(new Error("source too large"));
    hash.update(chunk);
    callback(null, chunk);
   },
  });

  await pipeline(source, meter, createWriteStream(path, { mode: 0o600, flags: "wx" }));
  if (!size || `sha256:${hash.digest("hex")}` !== request.sourceDigest) {
   throw new Error("source digest mismatch or empty stream");
  }

  if (request.operation === "probe_media") {
   let outcome: unknown;
   try {
    outcome = { kind: "media-probe", sourceDigest: request.sourceDigest, durationSeconds: await probeMediaDuration(path, request.mediaType, request.sourceDigest) };
   } catch (error) {
    outcome = { kind: "media-probe-error", sourceDigest: request.sourceDigest, code: error instanceof ReviewMediaError ? error.code : "source_unreadable", detail: error instanceof Error ? error.message.slice(0, 1000) : "Media could not be read" };
   }
   process.stdout.write(JSON.stringify(outcome));
   return;
  }

  if (request.operation === "master") {
   let outcome: unknown;
   let files: readonly ConstituentFile[] = [];
   try {
    const result = await runMaster(path, request);
    outcome = result;
    files = [{ digest: result.output.digest, size: result.output.bytes, path: masterOutputPath(path, request) }];
   } catch (error) {
    outcome = { kind: "master-error", sourceDigest: request.sourceDigest, code: error instanceof MasterError ? error.code : "source_unreadable", detail: error instanceof Error ? error.message.slice(0, 1000) : "Media could not be decoded" };
   }
   const json = Buffer.from(JSON.stringify(outcome), "utf8");
   const header = Buffer.alloc(4);
   header.writeUInt32BE(json.length);
   if (!process.stdout.write(header)) await once(process.stdout, "drain");
   if (!process.stdout.write(json)) await once(process.stdout, "drain");
   await writeFramedMediaStream(files, process.stdout);
   return;
  }

  if (request.operation === "review_media") {
   let outcome: unknown;
   let files: readonly ConstituentFile[] = [];
   try {
    const response = await runReviewMedia(path, request);
    outcome = response.outcome;
    files = response.files;
   } catch (error) {
    outcome = { kind: "review-media-error", sourceDigest: request.sourceDigest, code: error instanceof ReviewMediaError ? error.code : "source_unreadable", detail: error instanceof Error ? error.message.slice(0, 1000) : "Media could not be decoded" };
   }
   const json = Buffer.from(JSON.stringify(outcome), "utf8");
   const header = Buffer.alloc(4);
   header.writeUInt32BE(json.length);
   if (!process.stdout.write(header)) await once(process.stdout, "drain");
   if (!process.stdout.write(json)) await once(process.stdout, "drain");
   await writeFramedMediaStream(files, process.stdout);
   return;
  }

  if (request.operation === "transcribe") {
   let outcome: unknown;
   let response: TranscribeResult | undefined;
   try {
    response = await runTranscription(path, request, TRANSCRIBE_TIMEOUT_MS - 5000, modelSource === "--local-models" ? "local" : "sandbox");
    outcome = response.outcome;
   } catch (error) {
    outcome = { kind: "transcription-error", sourceDigest: request.sourceDigest, code: error instanceof TranscribeError ? error.code : "source_unreadable", detail: error instanceof Error ? error.message.slice(0, 1000) : "Audio could not be transcribed" };
   }
   try {
    const json = Buffer.from(JSON.stringify(outcome), "utf8");
    const header = Buffer.alloc(4);
    header.writeUInt32BE(json.length);
    if (!process.stdout.write(header)) await once(process.stdout, "drain");
    if (!process.stdout.write(json)) await once(process.stdout, "drain");
    await writeFramedMediaStream(response ? [response.file] : [], process.stdout);
   } finally {
    await response?.cleanup();
   }
   return;
  }

  let result: unknown;

  if (request.operation === "contact_sheet") {
   const rawPayload = await readFile(path, "utf8");
   const payload = JSON.parse(rawPayload) as {
    images: Array<{ digest: string; bytesBase64: string }>;
   };

   if (!Array.isArray(payload.images) || payload.images.length === 0) {
    throw new Error("contact_sheet payload requires non-empty images array");
   }

   const items = request.items ?? [];
   const imageCount = payload.images.length;
   const cols = request.columns ?? Math.min(imageCount, 4);
   const rows = Math.ceil(imageCount / cols);

   for (let i = 0; i < imageCount; i++) {
    const img = payload.images[i]!;
    const imgBytes = Buffer.from(img.bytesBase64, "base64");
    const computedDigest = `sha256:${createHash("sha256").update(imgBytes).digest("hex")}`;
    if (computedDigest !== img.digest) {
     throw new Error(`contact_sheet image ${i} digest mismatch`);
    }
    await writeFile(join(dir, `img_${i}.png`), imgBytes);
   }

   // Generate contact sheet PNG using ffmpeg tile filter on real image files
   const outSheet = join(dir, "sheet.png");
   const scaleFilter = "scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2";
   const tileFilter = `${scaleFilter},tile=${cols}x${rows}`;

   const tileRes = await runBinary("ffmpeg", [
    "-nostdin", "-v", "error",
    "-f", "image2",
    "-pattern_type", "sequence",
    "-framerate", "1",
    "-i", join(dir, "img_%d.png"),
    "-filter_complex", tileFilter,
    "-frames:v", "1",
    "-y", outSheet,
   ]);

   if (tileRes.code !== 0) throw new Error(`contact_sheet tiling failed: ${tileRes.stderr}`);

   const sheetBytes = await readFile(outSheet);
   const sheetDigest = `sha256:${createHash("sha256").update(sheetBytes).digest("hex")}`;

   const sanitizedIndex = items.map((it, idx) => ({
    digest: it.digest,
    shotId: sanitizeLabel(it.shotId),
    sceneId: sanitizeLabel(it.sceneId),
    ordinal: it.ordinal,
    tileIndex: idx,
   }));

   result = {
    sourceDigest: request.sourceDigest,
    digest: sheetDigest,
    contentType: "image/png",
    bytes: sheetBytes.toString("base64"),
    index: sanitizedIndex,
   };
  } else if (request.operation === "probe_audio") {
   const probeRes = await runBinary("ffprobe", [
    "-v", "error",
    "-show_entries", "stream=codec_type,duration:format=duration",
    "-of", "json",
    path,
   ]);
   if (probeRes.code !== 0) throw new Error("ffprobe audio duration failed");
   let parsed: { streams?: Array<{ codec_type?: string; duration?: string }>; format?: { duration?: string } };
   try { parsed = JSON.parse(probeRes.stdout); } catch { throw new Error("Invalid audio probe metadata"); }
   if (!parsed || !Array.isArray(parsed.streams)) throw new Error("Invalid audio streams");
   const audio = parsed.streams.find(stream => stream?.codec_type === "audio");
   if (!audio) throw new Error("Audio stream is missing");
   let sec = Number(audio.duration);
   // A container duration can represent longer video, so use it only for
   // audio-only inputs when the audio stream has no usable duration.
   if ((!Number.isFinite(sec) || sec <= 0) && parsed.streams.every(stream => stream?.codec_type === "audio")) sec = Number(parsed.format?.duration);
   if (!Number.isFinite(sec) || sec <= 0) throw new Error("Audio stream duration is unavailable");
   result = { sourceDigest: request.sourceDigest, durationSeconds: sec };
  } else if (request.operation === "image_to_video") {
   const fps = request.fps ?? 24;
   const width = request.width ?? 1280;
   const height = request.height ?? 720;
   const targetFrames = request.targetFrames ?? 24;
   const outPath = join(dir, "animatic.mp4");
   const scaleFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2`;
   const renderRes = await runBinary("ffmpeg", [
    "-nostdin", "-v", "error",
    "-protocol_whitelist", "file,pipe",
    "-loop", "1",
    "-framerate", String(fps),
    "-i", path,
    "-vf", scaleFilter,
    "-frames:v", String(targetFrames),
    "-an",
    "-c:v", "libx264",
    "-pix_fmt", "yuv420p",
    "-y", outPath,
   ]);
   if (renderRes.code !== 0) throw new Error(`image_to_video failed: ${renderRes.stderr}`);
   const outBytes = await readFile(outPath);
   const outDigest = `sha256:${createHash("sha256").update(outBytes).digest("hex")}`;
   result = {
    sourceDigest: request.sourceDigest,
    digest: outDigest,
    contentType: "video/mp4",
    bytes: outBytes.toString("base64"),
   };
  } else {
   const inspector = createMediaInspector(async (d) => (d === request.sourceDigest ? { path, digest: d } : null));
   switch (request.operation) {
    case "probe":
     result = await inspector.probe(request.sourceDigest);
     break;
    case "frame":
     result = await inspector.frame(request.sourceDigest, request.frame!);
     break;
    case "strip":
     result = await inspector.strip(request.sourceDigest, request.fromFrame!, request.toFrame!, request.stride!);
     break;
    case "clip":
     result = await inspector.clip(request.sourceDigest, request.fromFrame!, request.toFrame!);
     break;
    default: {
     const operation = Object.hasOwn(decoder, request.operation) ? decoder[request.operation] : undefined;
     if (!operation) throw new Error("invalid inspection operation");
     result = await operation(path, request as unknown as Readonly<Record<string, unknown>>, dir);
    }
   }
  }

  let output = result;
  if (output && typeof output === "object" && "bytes" in output && Buffer.isBuffer(output.bytes)) {
   output = { ...output, bytes: output.bytes.toString("base64") };
  }

  process.stdout.write(JSON.stringify(output));
 } finally {
  await rm(dir, { recursive: true, force: true });
 }
}

if (import.meta.main) main().catch(() => {
 console.error("isolated decoder operation failed");
 process.exitCode = 1;
});
