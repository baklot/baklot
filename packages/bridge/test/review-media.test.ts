import { describe, expect, it } from "bun:test";
import { spawn, spawnSync, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { connect, createServer, type ClientHttp2Session } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import { studioReviewPartsDigest } from "../../core/src/studio/review-media.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../src/isolated-media.ts";
import { localInspectionRunner, localStudioMediaProbe } from "../src/local-inspection.ts";
import { ReviewMediaError, runReviewMedia, runReviewMediaParts, type ReviewMediaOutcome } from "../src/inspection/review-media.ts";
import { isServerHttp2Stream } from "../inspection-worker/server.ts";
import { REVIEW_MEDIA_TIMEOUT_MS } from "../src/sandbox-launch.ts";
import { MEDIA_PROBE_TIMEOUT_MS, reviewPictureArgs, reviewWindowArgs } from "../src/review-profile.ts";

const digest = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}` as ArtifactDigest;
function command(executable: string, args: string[]): Buffer {
 const result = spawnSync(executable, args, { maxBuffer: 32 * 1024 * 1024 });
 if (result.error || result.status !== 0) throw new Error(`${executable} failed: ${result.error?.message ?? result.stderr.toString("utf8")}`);
 return result.stdout;
}
function createVideo(path: string, rate = "30"): void {
 command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
  `color=c=black:s=320x180:r=${rate}:d=6,format=yuv420p,geq=lum='16+3*mod(N\\,64)':cb=128:cr=128`,
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=6", "-c:v", "libx264", "-g", "250", "-bf", "3",
  "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", "-f", "mp4", path]);
}
function createShortVideo(path: string, rate: number, frames: number): void {
 const seconds = (frames / rate).toFixed(9);
 command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", `testsrc2=size=96x64:rate=${rate}:duration=${seconds}`,
  "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`, "-c:v", "libx264", "-bf", "0",
  "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-t", seconds, "-f", "mov", path]);
}
function firstLuma(path: string): number {
 const frame = command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
 return frame[90 * 320 + 160]!;
}
function clickOffset(path: string): number {
 const pictures = command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-map", "0:v:0", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]);
 const video = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", path]).toString("utf8"));
 let brightest = -1, frameIndex = -1;
 for (let index = 0; index < video.frames.length; index++) {
  const level = pictures[index * 320 * 180 + 90 * 320 + 160]!;
  if (level > brightest) { brightest = level; frameIndex = index; }
 }
 if (brightest < 200 || frameIndex < 0) throw new Error("White sync frame missing");
 const audioInfo = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=start_time", "-of", "json", path]).toString("utf8"));
 const start = Number(audioInfo.streams[0]?.start_time ?? 0);
 const audio = command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
 let loudest = 0, sampleIndex = -1;
 for (let index = 0; index + 4 <= audio.length; index += 4) {
  const amplitude = Math.abs(audio.readFloatLE(index));
  if (amplitude > loudest) { loudest = amplitude; sampleIndex = index / 4; }
 }
 if (loudest < 0.1 || sampleIndex < 0 || !Number.isFinite(start)) throw new Error("Sync click missing");
 return (start + sampleIndex / 48000 - Number(video.frames[frameIndex].best_effort_timestamp_time)) * 1000;
}
function decodedAudio(path: string): Float32Array {
 const raw = command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-map", "0:a:0", "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]);
 const samples = new Float32Array(raw.length / 4);
 for (let index = 0; index < samples.length; index++) samples[index] = raw.readFloatLE(index * 4);
 return samples;
}
function audioPeak(samples: Float32Array, start: number, end: number): number {
 let peak = 0;
 for (let index = start; index < Math.min(end, samples.length); index++) peak = Math.max(peak, Math.abs(samples[index]!));
 return peak;
}
function expectShortTrackDurations(audioValue: unknown, videoValue: unknown, rate: number): void {
 const audio = Number(audioValue), video = Number(videoValue);
 const nearestSample = Math.round(48000 / rate) / 48000;
 expect(Math.abs(audio - nearestSample)).toBeLessThan(0.000001);
 if (48000 % rate === 0) expect(audio).toBe(video);
 else expect(Math.abs(audio - video)).toBeLessThanOrEqual(1 / 48000);
}
function audioAlignment(source: Float32Array, copy: Float32Array, sourceStart: number, copyStart: number, count: number): { lag: number; correlation: number } {
 let bestLag = 0, best = -1;
 for (let lag = -96; lag <= 96; lag++) {
  let product = 0, leftEnergy = 0, rightEnergy = 0;
  for (let offset = 0; offset < count; offset += 8) {
   const left = source[sourceStart + offset] ?? 0, right = copy[copyStart + offset + lag] ?? 0;
   product += left * right; leftEnergy += left * left; rightEnergy += right * right;
  }
  const correlation = product / Math.sqrt(leftEnergy * rightEnergy);
  if (correlation > best) { best = correlation; bestLag = lag; }
 }
 return { lag: bestLag, correlation: best };
}
function audioOutcome(sourceDigest: string, bytes: Buffer): ReviewMediaOutcome {
 return {
  kind: "review-media", sourceDigest,
  probe: { frames: 25, rate: 25, width: null, height: null, audio: true, durationSeconds: 1 },
  sound: { durationUs: 1_000_000, loudness: { integratedLufs: -23.5, loudnessRangeLu: 2.1, truePeakDbtp: -6.2 } },
  copy: { digest: digest(bytes), bytes: bytes.length, mediaType: "audio/mp4", frames: 25, keyframeInterval: null, bFrames: 0, moovFirst: true },
  windows: [], preview: null, strip: null, tool: { name: "ffmpeg", version: "test" },
 };
}
function frame(outcome: ReviewMediaOutcome, payload: Buffer, extra = Buffer.alloc(0)): Buffer {
 const json = Buffer.from(JSON.stringify(outcome)), prefix = Buffer.alloc(4);
 prefix.writeUInt32BE(json.length);
 const name = Buffer.from(outcome.copy.digest), header = Buffer.alloc(4 + name.length + 8);
 header.writeUInt32BE(name.length); name.copy(header, 4); header.writeBigUInt64BE(BigInt(payload.length), 4 + name.length);
 return Buffer.concat([prefix, json, header, payload, extra]);
}

function framedError(sourceDigest: string, code: string): Buffer {
 const json = Buffer.from(JSON.stringify({ kind: "review-media-error", sourceDigest, code, detail: "fixture refusal" }));
 const prefix = Buffer.alloc(4);
 prefix.writeUInt32BE(json.length);
 return Buffer.concat([prefix, json]);
}

async function refusalWithin(promise: Promise<unknown>, timeoutMs: number): Promise<unknown> {
 const deadline = Promise.withResolvers<never>();
 // This integration test measures a real HTTP/2 response deadline.
 const timer = setTimeout(() => deadline.reject(new Error("Timed out waiting for the decoder refusal")), timeoutMs);
 try {
  return await Promise.race([promise.then(() => { throw new Error("Expected a decoder refusal"); }, error => error), deadline.promise]);
 } finally { clearTimeout(timer); }
}

function sessionWithObservedReader(origin: string, observe: (attached: boolean) => void): ClientHttp2Session {
 const session = connect(origin);
 const request = session.request.bind(session);
 session.request = (headers, options) => {
  const stream = request(headers, options);
  stream.once("response", () => observe(stream.readableFlowing === true));
  return stream;
 };
 return session;
}

describe("review media decoder", () => {
 it("makes frame-exact copies, windows and bounded agent images from long-GOP video", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-media-test-"));
  try {
   const source = join(dir, "source.mp4"); createVideo(source);
   const store = new FileSystemArtifactStore(dir), stored = await store.put(source, "video/mp4");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const outcome = await client.reviewMedia({
    sourceDigest: stored.digest, programMediaType: "video/mp4", rate: 30,
    windows: [{ start: 0, duration: 120 }, { start: 60, duration: 120 }, { start: 170, duration: 20 }]
   }, store);
   expect(outcome.probe.frames).toBe(180);
   expect(outcome.copy.frames).toBe(180);
   expect(outcome.copy.keyframeInterval).toBe(15);
   expect(outcome.copy.bFrames).toBe(0);
   expect(outcome.copy.moovFirst).toBe(true);
   const audioProbe = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "json", source]).toString("utf8"));
   expect(outcome.sound).toEqual({ durationUs: Math.round(Number(audioProbe.streams[0].duration) * 1_000_000), loudness: null });
   expect(outcome.windows.map(window => [window.start, window.duration])).toEqual([[0, 120], [60, 120], [170, 10]]);
   const copy = await store.get(outcome.copy.digest as ArtifactDigest);
   if (!copy) throw new Error("Review copy missing");
   const probe = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames,has_b_frames", "-of", "json", copy.path]).toString("utf8"));
   expect(probe.streams[0].nb_read_frames).toBe("180");
   expect(probe.streams[0].has_b_frames).toBe(0);
   const frameFacts = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=key_frame,best_effort_timestamp_time", "-of", "json", copy.path]).toString("utf8"));
   expect(frameFacts.frames.map((value: { key_frame: number }, index: number) => value.key_frame ? index : -1).filter((index: number) => index >= 0)).toEqual(Array.from({ length: 12 }, (_, index) => index * 15));
   for (const [index, value] of frameFacts.frames.entries()) expect(Math.abs(Number(value.best_effort_timestamp_time) - index / 30)).toBeLessThan(0.000002);
   const bytes = await readFile(copy.path);
   expect(bytes.indexOf(Buffer.from("moov"))).toBeGreaterThan(0);
   expect(bytes.indexOf(Buffer.from("mdat"))).toBeGreaterThan(bytes.indexOf(Buffer.from("moov")));
   const first = await store.get(outcome.windows[0]!.digest as ArtifactDigest), second = await store.get(outcome.windows[1]!.digest as ArtifactDigest);
   if (!first || !second) throw new Error("Review windows missing");
   expect(Math.abs(firstLuma(first.path) - 16)).toBeLessThanOrEqual(3);
   expect(Math.abs(firstLuma(second.path) - (16 + 3 * (60 % 64)))).toBeLessThanOrEqual(3);
   expect(outcome.preview?.mediaType).toBe("image/jpeg");
   expect(Math.max(outcome.preview!.width, outcome.preview!.height)).toBeLessThanOrEqual(1536);
   expect(outcome.strip?.frames.length).toBe(24);
   expect(outcome.strip?.frames[0]).toBe(0);
   expect(outcome.strip?.frames.at(-1)).toBe(179);
   expect(Math.max(outcome.strip!.width, outcome.strip!.height)).toBeLessThanOrEqual(1536);
   expect(await store.verify(outcome.preview!.digest as ArtifactDigest)).toBe(true);
   expect(await store.verify(outcome.strip!.digest as ArtifactDigest)).toBe(true);
   const version = command("ffmpeg", ["-version"]).toString("utf8").match(/^ffmpeg version\s+(\S+)/m)?.[1];
   if (!version) throw new Error("ffmpeg version unavailable");
   expect(outcome.tool.version).toBe(version);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("keeps a white-frame click aligned in the review copy and a cut window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-sync-test-"));
  try {
   const source = join(dir, "sync.mov");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i",
    "color=c=black:s=320x180:r=30:d=6,format=yuv420p,geq=lum='if(eq(N\\,90)\\,235\\,16)':cb=128:cr=128",
    "-f", "lavfi", "-i", "aevalsrc='0.15*sin(2*PI*(300*t+40*t*t))+if(eq(n\\,144000)\\,0.8\\,0)':s=48000:d=6",
    "-c:v", "libx264", "-crf", "0", "-bf", "0", "-c:a", "pcm_s16le", "-shortest", "-f", "mov", source]);
   const beforeCopy = join(dir, "before-copy.mp4"), beforeWindow = join(dir, "before-window.mp4");
   const beforeCopyArgs = reviewPictureArgs(source, beforeCopy, 30, 180);
   beforeCopyArgs[beforeCopyArgs.indexOf("-af") + 1] = "aresample=async=1:first_pts=0";
   command("ffmpeg", beforeCopyArgs);
   const beforeWindowArgs = reviewWindowArgs(beforeCopy, beforeWindow, 30, { start: 60, duration: 90 });
   beforeWindowArgs[beforeWindowArgs.indexOf("-af") + 1] = "aresample=async=1:first_pts=0";
   command("ffmpeg", beforeWindowArgs);
   const store = new FileSystemArtifactStore(dir), input = await store.put(source, "video/mp4");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const result = await client.reviewMedia({ sourceDigest: input.digest, programMediaType: "video/mp4", rate: 30, windows: [{ start: 60, duration: 90 }] }, store);
   const copy = await store.get(result.copy.digest as ArtifactDigest), window = await store.get(result.windows[0]!.digest as ArtifactDigest);
   if (!copy || !window) throw new Error("Review outputs missing");
   const offsets = { source: clickOffset(source), beforeCopy: clickOffset(beforeCopy), beforeWindow: clickOffset(beforeWindow), copy: clickOffset(copy.path), window: clickOffset(window.path) };
   console.log(`REVIEW_SYNC_MS source=${offsets.source.toFixed(3)} before_copy=${offsets.beforeCopy.toFixed(3)} before_window=${offsets.beforeWindow.toFixed(3)} copy=${offsets.copy.toFixed(3)} window=${offsets.window.toFixed(3)}`);
   expect(Math.abs(offsets.beforeCopy)).toBeGreaterThan(1000 / 60);
   expect(Math.abs(offsets.beforeWindow)).toBeGreaterThan(1000 / 60);
   expect(Math.abs(offsets.copy)).toBeLessThan(1000 / 60);
   expect(Math.abs(offsets.window)).toBeLessThan(1000 / 60);
   const originalAudio = decodedAudio(source), copyAudio = decodedAudio(copy.path), windowAudio = decodedAudio(window.path);
   expect(copyAudio.length).toBeGreaterThanOrEqual(originalAudio.length);
   let copyMaxLag = 0, windowMaxLag = 0, lowestCorrelation = 1;
   for (let start = 1024; start < originalAudio.length; start += 12000) {
    const count = Math.min(12000, originalAudio.length - start);
    if (count < 1000) break;
    const alignment = audioAlignment(originalAudio, copyAudio, start, start, count);
    copyMaxLag = Math.max(copyMaxLag, Math.abs(alignment.lag));
    lowestCorrelation = Math.min(lowestCorrelation, alignment.correlation);
    expect(Math.abs(alignment.lag)).toBeLessThanOrEqual(4);
    expect(alignment.correlation).toBeGreaterThan(0.8);
   }
   for (let start = 1024; start + 1000 < windowAudio.length && start < 144000 && start + 96000 < originalAudio.length; start += 12000) {
    const count = Math.min(12000, 144000 - start, windowAudio.length - start, originalAudio.length - start - 96000);
    const alignment = audioAlignment(originalAudio, windowAudio, start + 96000, start, count);
    windowMaxLag = Math.max(windowMaxLag, Math.abs(alignment.lag));
    lowestCorrelation = Math.min(lowestCorrelation, alignment.correlation);
    expect(Math.abs(alignment.lag)).toBeLessThanOrEqual(4);
    expect(alignment.correlation).toBeGreaterThan(0.8);
   }
   const durationDifferences: number[] = [];
   for (const path of [copy.path, window.path]) {
    const durations = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", path]).toString("utf8"));
    const videoDuration = Number(durations.streams.find((stream: { codec_type: string }) => stream.codec_type === "video").duration);
    const audioDuration = Number(durations.streams.find((stream: { codec_type: string }) => stream.codec_type === "audio").duration);
    const difference = Math.abs(audioDuration - videoDuration);
    durationDifferences.push(difference);
    expect(difference).toBeLessThanOrEqual(1024 / 48000 + 0.000001);
   }
   console.log(`REVIEW_ALIGNMENT max_copy_lag_samples=${copyMaxLag} max_window_lag_samples=${windowMaxLag} min_correlation=${lowestCorrelation.toFixed(3)} duration_differences_ms=${durationDifferences.map(value => (value * 1000).toFixed(3)).join(",")}`);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("excludes sound beyond picture and window ends and bounds priming at both ends", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-boundary-test-"));
  try {
   const source = join(dir, "boundaries.mov");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=6",
    "-f", "lavfi", "-i",
    "aevalsrc='if(lt(n\\,24000)\\,0.5*sin(2*PI*440*t)\\,0)+if(between(n\\,96000\\,119999)\\,0.5*sin(2*PI*550*t)\\,0)+if(between(n\\,192000\\,215999)\\,0.7*cos(2*PI*1200*t)\\,0)+if(gte(n\\,288000)\\,0.7*cos(2*PI*2000*t)\\,0)':s=48000:d=6.5",
    "-c:v", "libx264", "-bf", "0", "-pix_fmt", "yuv420p", "-c:a", "pcm_s16le", "-f", "mov", source]);
   const store = new FileSystemArtifactStore(dir), input = await store.put(source, "video/mp4");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const result = await client.reviewMedia({ sourceDigest: input.digest, programMediaType: "video/mp4", rate: 30, windows: [{ start: 60, duration: 60 }] }, store);
   const copy = await store.get(result.copy.digest as ArtifactDigest), window = await store.get(result.windows[0]!.digest as ArtifactDigest);
   if (!copy || !window) throw new Error("Review outputs missing");
   const sourceSamples = decodedAudio(source), copySamples = decodedAudio(copy.path), windowSamples = decodedAudio(window.path);
   const copyPictureSamples = 6 * 48000, windowPictureSamples = 2 * 48000;
   expect(audioPeak(sourceSamples, 0, 1024)).toBeGreaterThan(0.4);
   expect(audioPeak(sourceSamples, 96000, 97024)).toBeGreaterThan(0.4);
   expect(Math.abs(sourceSamples[192000]!)).toBeGreaterThan(0.5);
   expect(Math.abs(sourceSamples[288000]!)).toBeGreaterThan(0.5);
   expect(audioPeak(sourceSamples, 192000, 192000 + 1024)).toBeGreaterThan(0.5);
   expect(audioPeak(sourceSamples, 288000, 288000 + 1024)).toBeGreaterThan(0.5);
   expect(audioPeak(copySamples, 192000, 192000 + 1024)).toBeGreaterThan(0.4);
   const unboundedPath = join(dir, "unbounded-window.mp4");
   const unboundedArgs = reviewWindowArgs(copy.path, unboundedPath, 30, { start: 60, duration: 60 });
   const audioFilterIndex = unboundedArgs.indexOf("-af") + 1;
   const boundedFilter = unboundedArgs[audioFilterIndex]!;
   unboundedArgs[audioFilterIndex] = boundedFilter.replace(/atrim=end_sample=\d+,/, "");
   expect(unboundedArgs[audioFilterIndex]).not.toBe(boundedFilter);
   command("ffmpeg", unboundedArgs);
   const unboundedSamples = decodedAudio(unboundedPath);
   const unboundedTail = audioPeak(unboundedSamples, windowPictureSamples - 1024, unboundedSamples.length);
   const unboundedAfterPicture = audioPeak(unboundedSamples, windowPictureSamples, unboundedSamples.length);
   const markerPeak = audioPeak(sourceSamples, 192000, 193024);
   const peaks = {
    copyStart: audioPeak(copySamples, 0, 1024),
    windowStart: audioPeak(windowSamples, 0, 1024),
    copyBeforeWindowEnd: audioPeak(copySamples, 192000 - 1024, 192000),
    copyAfterPicture: audioPeak(copySamples, copyPictureSamples, copySamples.length),
    windowInPictureEnd: audioPeak(windowSamples, windowPictureSamples - 1024, windowPictureSamples),
    windowAfterPicture: audioPeak(windowSamples, windowPictureSamples, windowSamples.length),
   };
   const extraSamples = { copy: copySamples.length - copyPictureSamples, window: windowSamples.length - windowPictureSamples };
   console.log(`REVIEW_BOUNDARY_PEAKS ffmpeg=${result.tool.version} peaks=${JSON.stringify(peaks)} marker=${markerPeak} unbounded_tail=${unboundedTail} unbounded_after=${unboundedAfterPicture} extra_samples=${JSON.stringify(extraSamples)}`);
   const declaredOverhangMs: number[] = [];
   for (const path of [copy.path, window.path]) {
    const info = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", path]).toString("utf8"));
    const videoDuration = Number(info.streams.find((stream: { codec_type: string }) => stream.codec_type === "video").duration);
    const audioDuration = Number(info.streams.find((stream: { codec_type: string }) => stream.codec_type === "audio").duration);
    declaredOverhangMs.push((audioDuration - videoDuration) * 1000);
    expect(audioDuration).toBe(videoDuration);
   }
   console.log(`REVIEW_BOUNDARY_DECLARED_OVERHANG_MS ${declaredOverhangMs.map(value => value.toFixed(3)).join(",")}`);
   expect(peaks.copyStart).toBeLessThan(0.1);
   expect(peaks.windowStart).toBeLessThan(0.1);
   expect(peaks.copyAfterPicture).toBe(0);
   // 0.01 FS is the margin over the copy's peak; 10% of the marker is about twice the measured after-end residue.
   expect(peaks.windowInPictureEnd).toBeLessThanOrEqual(peaks.copyBeforeWindowEnd + 0.01);
   expect(peaks.windowAfterPicture).toBeLessThan(markerPeak * 0.1);
   expect(unboundedTail).toBeGreaterThan(0.4);
   expect(unboundedAfterPicture).toBeGreaterThan(markerPeak * 0.1);
   expect(extraSamples.copy).toBeLessThanOrEqual(1024);
   expect(extraSamples.window).toBeLessThanOrEqual(1024);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("keeps every silent 30 fps frame at its exact presentation time", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-silent-test-"));
  try {
   const source = join(dir, "silent.mp4");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=30:duration=3", "-an", "-c:v", "libx264", "-bf", "3", source]);
   const store = new FileSystemArtifactStore(dir), input = await store.put(source, "video/mp4");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const result = await client.reviewMedia({ sourceDigest: input.digest, programMediaType: "video/mp4", rate: 30, windows: [] }, store);
   const copy = await store.get(result.copy.digest as ArtifactDigest);
   if (!copy) throw new Error("Silent copy missing");
   const facts = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_frames", "-show_entries", "frame=best_effort_timestamp_time", "-of", "json", copy.path]).toString("utf8"));
   expect(facts.frames.length).toBe(90);
   for (const [index, frame] of facts.frames.entries()) expect(Math.abs(Number(frame.best_effort_timestamp_time) - index / 30)).toBeLessThan(0.000002);
   expect(result.probe.audio).toBe(false);
   expect(result.sound).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 120_000);

 for (const rate of [47, 60, 119, 120]) {
  it(`keeps silent sound on first, middle and last one-frame windows at ${rate} fps`, async () => {
   const dir = await mkdtemp(join(tmpdir(), "review-short-windows-"));
   try {
    const source = join(dir, "source.mov"); createShortVideo(source, rate, 30);
    expect(audioPeak(decodedAudio(source), 0, 4800)).toBeGreaterThan(0.05);
    const store = new FileSystemArtifactStore(dir), input = await store.put(source, "video/mp4");
    const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
    const result = await client.reviewMedia({
     sourceDigest: input.digest, programMediaType: "video/mp4", rate,
     windows: [{ start: 0, duration: 1 }, { start: 15, duration: 1 }, { start: 29, duration: 1 }]
    }, store);
    expect(result.windows.length).toBe(3);
    for (const window of result.windows) {
     const stored = await store.get(window.digest as ArtifactDigest);
     if (!stored) throw new Error("Short window missing");
     const info = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", stored.path]).toString("utf8"));
     const video = info.streams.find((stream: { codec_type: string }) => stream.codec_type === "video");
     const audio = info.streams.find((stream: { codec_type: string }) => stream.codec_type === "audio");
     const samples = audio ? decodedAudio(stored.path) : new Float32Array();
     const peak = audioPeak(samples, 0, samples.length);
     console.log(`REVIEW_SHORT_WINDOW rate=${rate} start=${window.start} video=${video?.duration} audio=${audio?.duration} samples=${samples.length} peak=${peak}`);
     expect(audio).toBeDefined();
     expectShortTrackDurations(audio?.duration, video?.duration, rate);
     expect(samples.length).toBeGreaterThan(0);
     expect(peak).toBe(0);
    }
   } finally { await rm(dir, { recursive: true, force: true }); }
  }, 120_000);

  it(`keeps silent sound on a one-frame whole copy at ${rate} fps`, async () => {
   const dir = await mkdtemp(join(tmpdir(), "review-short-copy-"));
   try {
    const source = join(dir, "source.mov"); createShortVideo(source, rate, 1);
    expect(audioPeak(decodedAudio(source), 0, 1024)).toBeGreaterThan(0.05);
    const store = new FileSystemArtifactStore(dir), input = await store.put(source, "video/mp4");
    const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
    const result = await client.reviewMedia({ sourceDigest: input.digest, programMediaType: "video/mp4", rate, windows: [] }, store);
    const copy = await store.get(result.copy.digest as ArtifactDigest);
    if (!copy) throw new Error("Short review copy missing");
    const info = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", copy.path]).toString("utf8"));
    const video = info.streams.find((stream: { codec_type: string }) => stream.codec_type === "video");
    const audio = info.streams.find((stream: { codec_type: string }) => stream.codec_type === "audio");
    const samples = audio ? decodedAudio(copy.path) : new Float32Array();
    const peak = audioPeak(samples, 0, samples.length);
    console.log(`REVIEW_SHORT_COPY rate=${rate} video=${video?.duration} audio=${audio?.duration} samples=${samples.length} peak=${peak}`);
    expect(audio).toBeDefined();
    expectShortTrackDurations(audio?.duration, video?.duration, rate);
    expect(samples.length).toBeGreaterThan(0);
    expect(peak).toBe(0);
   } finally { await rm(dir, { recursive: true, force: true }); }
  }, 120_000);
 }

 it("bounds the long side of a portrait preview and records its real dimensions", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-portrait-test-"));
  try {
   const source = join(dir, "portrait.mp4");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "color=red:s=180x1920:r=4:d=1", "-c:v", "libx264", "-pix_fmt", "yuv420p", source]);
   const store = new FileSystemArtifactStore(dir), input = await store.put(source, "video/mp4");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const outcome = await client.reviewMedia({ sourceDigest: input.digest, programMediaType: "video/mp4", rate: 4, windows: [] }, store);
   if (!outcome.preview) throw new Error("Preview missing");
   const image = await store.get(outcome.preview.digest as ArtifactDigest);
   if (!image) throw new Error("Preview file missing");
   const result = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "json", image.path]).toString("utf8"));
   expect([result.streams[0].width, result.streams[0].height]).toEqual([outcome.preview.width, outcome.preview.height]);
   expect(Math.max(outcome.preview.width, outcome.preview.height)).toBeLessThanOrEqual(1536);
   expect(outcome.preview.bytes).toBeLessThanOrEqual(2 * 1024 * 1024);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 120_000);

 it("makes an audio copy and measures audio and video without making a copy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-sound-test-"));
  try {
   const audio = join(dir, "sound.mp3"), video = join(dir, "picture.mp4");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-c:a", "libmp3lame", audio]);
   createVideo(video);
   const store = new FileSystemArtifactStore(dir), stored = await store.put(audio, "audio/mpeg");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const outcome = await client.reviewMedia({ sourceDigest: stored.digest, programMediaType: "audio/mpeg", rate: null, windows: [] }, store);
   expect(outcome.copy.mediaType).toBe("audio/mp4");
   expect(outcome.probe.rate).toBe(25);
   expect(outcome.probe.audio).toBe(true);
   expect(outcome.sound?.durationUs).toBe(Math.round(outcome.probe.durationSeconds * 1_000_000));
   expect(outcome.sound?.loudness?.integratedLufs).toEqual(expect.any(Number));
   expect(outcome.sound?.loudness?.loudnessRangeLu).toBeGreaterThanOrEqual(0);
   expect(outcome.sound?.loudness?.truePeakDbtp).toEqual(expect.any(Number));
   const measured = spawnSync("ffmpeg", ["-nostdin", "-hide_banner", "-nostats", "-v", "info", "-i", audio,
    "-map", "0:a:0", "-vn", "-af", "ebur128=peak=true:framelog=quiet", "-f", "null", "-"]);
   expect(measured.status).toBe(0);
   const log = measured.stderr.toString("utf8"), summary = log.slice(log.lastIndexOf("Summary:"));
   const integrated = /I:\s+(-?\d+\.\d)\s+LUFS/.exec(summary)?.[1];
   const range = /LRA:\s+(-?\d+\.\d)\s+LU/.exec(summary)?.[1];
   const peak = /Peak:\s+(-?\d+\.\d)\s+dBFS/.exec(summary)?.[1];
   if (integrated === undefined || range === undefined || peak === undefined) throw new Error("Native loudness summary missing");
   expect(outcome.sound?.loudness).toEqual({ integratedLufs: Number(integrated), loudnessRangeLu: Number(range), truePeakDbtp: Number(peak) });
   expect(outcome.windows).toEqual([]);
   expect(outcome.preview).toBeNull();
   expect(outcome.strip).toBeNull();
   const soundCopy = await store.get(outcome.copy.digest as ArtifactDigest);
   if (!soundCopy) throw new Error("Sound-only copy missing");
   const alignment = audioAlignment(decodedAudio(audio), decodedAudio(soundCopy.path), 2048, 2048, 12000);
   expect(Math.abs(alignment.lag)).toBeLessThanOrEqual(4);
   expect(alignment.correlation).toBeGreaterThan(0.8);
   const probe = localStudioMediaProbe(store);
   expect((await probe({ path: audio }, "AUDIO/MPEG")).durationSeconds).toBeGreaterThan(1.9);
   expect((await probe({ path: video }, "video/mp4")).durationSeconds).toBeCloseTo(6, 1);
   await expect(isolatedStudioMediaProbe(client)({ path: audio }, "audio/unknown")).rejects.toThrow("isolated media operation failed");
   const broken = join(dir, "broken.mp3"); await Bun.write(broken, "not an mp3");
   await expect(probe({ path: broken }, "audio/mpeg")).rejects.toThrow("isolated media operation failed");
   expect(MEDIA_PROBE_TIMEOUT_MS).toBe(120_000);
   expect(REVIEW_MEDIA_TIMEOUT_MS).toBe(1_800_000);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);
 it("cuts a sound window with no picture and keeps the requested audio interval", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-audio-window-"));
  try {
   const audio = join(dir, "sound.wav");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-c:a", "pcm_s16le", audio]);
   const store = new FileSystemArtifactStore(dir), stored = await store.put(audio, "audio/wav");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const outcome = await client.reviewMedia({ sourceDigest: stored.digest, programMediaType: "audio/wav", rate: 25, windows: [{ start: 25, duration: 50 }] }, store);
   expect(outcome.windows).toHaveLength(1);
   expect(outcome.windows[0]).toMatchObject({ start: 25, duration: 50 });
   const window = await store.get(outcome.windows[0]!.digest as ArtifactDigest);
   if (!window) throw new Error("Sound window missing");
   const result = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,sample_rate,channels:format=duration", "-of", "json", window.path]).toString("utf8")) as { streams: { codec_type: string; sample_rate: string; channels: number }[]; format: { duration: string } };
   expect(result.streams).toEqual([{ codec_type: "audio", sample_rate: "48000", channels: 2 }]);
   expect(Number(result.format.duration)).toBeCloseTo(2, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);
 it("concatenates sound parts in order, resamples them and makes a sound window", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-parts-"));
  try {
   const one = join(dir, "one.wav"), two = join(dir, "two.mp3");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=2", "-c:a", "pcm_s16le", one]);
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=32000:duration=2", "-c:a", "libmp3lame", two]);
   const store = new FileSystemArtifactStore(dir), a = await store.put(one, "audio/wav"), b = await store.put(two, "audio/mpeg");
   const parts = [{ digest: a.digest, mediaType: a.mediaType }, { digest: b.digest, mediaType: b.mediaType }];
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const outcome = await client.reviewMedia({ sourceDigest: studioReviewPartsDigest(parts) as ArtifactDigest, programMediaType: "audio/mp4", rate: 25, windows: [{ start: 40, duration: 20 }], parts }, store);
   expect(outcome.probe.durationSeconds).toBeCloseTo(4, 1);
   expect(outcome.probe.rate).toBe(25);
   expect(outcome.windows).toHaveLength(1);
   const copy = await store.get(outcome.copy.digest as ArtifactDigest);
   if (!copy) throw new Error("Review copy missing");
   const samples = decodedAudio(copy.path);
   const crossings = (start: number) => {
    let count = 0;
    for (let i = start + 1; i < start + 24000; i++) if (samples[i - 1]! <= 0 && samples[i]! > 0) count++;
    return count;
   };
   expect(crossings(24000)).toBeGreaterThan(200);
   expect(crossings(120000)).toBeGreaterThan(crossings(24000) * 1.8);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);
 it("stages repeated source parts as distinct files before checking the tool workspace", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-parts-inodes-"));
  try {
   const source = join(dir, "source.wav");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.1", "-c:a", "pcm_s16le", source]);
   const sourceDigest = digest(await readFile(source));
   const parts = [{ digest: sourceDigest, mediaType: "audio/wav" }, { digest: sourceDigest, mediaType: "audio/wav" }];
   const request = { sourceDigest: studioReviewPartsDigest(parts), programMediaType: "audio/mp4" as const, rate: 25, windows: [], parts };
   await runReviewMediaParts(dir, request, new Map([[sourceDigest, source]]));
   const original = await stat(source);
   for (const name of ["part-0.audio", "part-1.audio"]) {
    expect((await stat(join(dir, "concat-0-0", name))).ino).not.toBe(original.ino);
   }
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 30_000);

 it("rejects an unreadable sound part without storing review outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-bad-part-"));
  try {
   const audio = join(dir, "one.wav");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "pcm_s16le", audio]);
   const store = new FileSystemArtifactStore(dir), a = await store.put(audio, "audio/wav"), b = await store.put(Buffer.from("not audio"), "audio/mpeg");
   const parts = [{ digest: a.digest, mediaType: a.mediaType }, { digest: b.digest, mediaType: b.mediaType }];
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   let writes = 0;
   const output = { ...store, get: store.get.bind(store), verify: store.verify.bind(store), put: async (...args: Parameters<typeof store.put>) => { writes++; return store.put(...args); } };
   await expect(client.reviewMedia({ sourceDigest: studioReviewPartsDigest(parts) as ArtifactDigest, programMediaType: "audio/mp4", rate: 25, windows: [], parts }, output)).rejects.toMatchObject({ code: "source_unreadable" });
   expect(writes).toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("accepts 500 ordered sound parts without truncating the program", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-500-parts-"));
  try {
   const path = join(dir, "part.wav");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=0.02", "-c:a", "pcm_s16le", path]);
   const store = new FileSystemArtifactStore(dir), source = await store.put(path, "audio/wav");
   const parts = Array.from({ length: 500 }, () => ({ digest: source.digest, mediaType: source.mediaType }));
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const result = await client.reviewMedia({ sourceDigest: studioReviewPartsDigest(parts) as ArtifactDigest, programMediaType: "audio/mp4", rate: 25, windows: [], parts }, store);
   expect(result.probe.durationSeconds).toBeCloseTo(10, 1);
   expect(result.copy.frames).toBe(250);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("measures the first source audio stream independently of video and retains microsecond precision", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-sound-duration-"));
  try {
   const video = join(dir, "source.mp4"), silence = join(dir, "silence.wav");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=2",
    "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=1.234", "-map", "0:v:0", "-map", "1:a:0",
    "-c:v", "libx264", "-c:a", "aac", video]);
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=48000:cl=mono",
    "-af", "atrim=end_sample=102592", "-t", "2.137333333", "-c:a", "pcm_s16le", silence]);
   const store = new FileSystemArtifactStore(dir), client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   const videoSource = await store.put(video, "video/mp4"), silentSource = await store.put(silence, "audio/wav");
   const videoResult = await client.reviewMedia({ sourceDigest: videoSource.digest, programMediaType: "video/mp4", rate: 25, windows: [] }, store);
   const audioProbe = JSON.parse(command("ffprobe", ["-v", "error", "-select_streams", "a:0", "-show_entries", "stream=duration", "-of", "json", video]).toString("utf8"));
   expect(videoResult.sound).toEqual({ durationUs: Math.round(Number(audioProbe.streams[0].duration) * 1_000_000), loudness: null });
   expect(videoResult.sound!.durationUs).not.toBe(Math.round(videoResult.probe.durationSeconds * 1_000_000));
   const request = { sourceDigest: silentSource.digest, programMediaType: "audio/wav", rate: null, windows: [] };
   const first = await client.reviewMedia(request, store), second = await client.reviewMedia(request, store);
   expect(first.sound).toEqual(second.sound);
   expect(first.sound).toEqual({
    durationUs: Math.round(first.probe.durationSeconds * 1_000_000),
    loudness: { integratedLufs: null, loudnessRangeLu: 0, truePeakDbtp: null }
   });
   expect(first.sound!.durationUs % 1000).not.toBe(0);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("reads the last loudness summary from the bounded stderr tail and rejects incomplete summaries", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-loudness-summary-"));
  try {
   const actualFfmpeg = Bun.which("ffmpeg");
   if (!actualFfmpeg) throw new Error("ffmpeg unavailable");
   const source = join(dir, "tone.wav");
   command(actualFfmpeg, ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", source]);
   const store = new FileSystemArtifactStore(join(dir, "store")), input = await store.put(source, "audio/wav");
   const tools = join(dir, "tools"); await mkdir(tools);
   const tool = join(tools, "ffmpeg");
   const spawnChild = ((binary: string, args: readonly string[], options: SpawnOptions) => spawn(binary, args, {
    ...options, env: { ...options.env, PATH: `${tools}:${process.env.PATH ?? ""}` },
   })) as typeof spawn;
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner({ spawnChild }) });
   const request = { sourceDigest: input.digest, programMediaType: "audio/wav", rate: null, windows: [] };
   for (const [summary, expected] of [
    ["Summary:\\n I: -23.4 LUFS\\n LRA: 3.2 LU\\n Peak: -6.7 dBFS\\n", { integratedLufs: -23.4, loudnessRangeLu: 3.2, truePeakDbtp: -6.7 }],
    ["Summary:\\n I: -70.0 LUFS\\n LRA: 0.0 LU\\n Peak: -inf dBFS\\n", { integratedLufs: null, loudnessRangeLu: 0, truePeakDbtp: null }],
    ["Summary:\\n I: -21.0 LUFS\\n LRA: 0.0 LU\\n", null],
   ] as const) {
    await writeFile(tool, `#!${process.execPath}
import { spawnSync } from "node:child_process";
const args = process.argv.slice(2);
if (args.includes("ebur128=peak=true:framelog=quiet")) {
 process.stderr.write("x".repeat(70000) + "\\nSummary:\\n I: -1.0 LUFS\\n LRA: 1.0 LU\\n Peak: -1.0 dBFS\\n" + ${JSON.stringify(summary)});
} else {
 const child = spawnSync(${JSON.stringify(actualFfmpeg)}, args, { stdio: "inherit" });
 process.exit(child.status ?? 1);
}
`, { mode: 0o755 });
    await chmod(tool, 0o755);
    if (expected) expect((await client.reviewMedia(request, store)).sound?.loudness).toEqual(expected);
    else await expect(client.reviewMedia(request, store)).rejects.toMatchObject({ code: "source_unreadable", detail: "Loudness summary is unavailable" });
   }
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("reports a missing media tool as unavailable rather than inventing loudness", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-missing-tool-"));
  try {
   const ffprobe = Bun.which("ffprobe");
   if (!ffprobe) throw new Error("ffprobe unavailable");
   const source = join(dir, "source.wav"), tools = join(dir, "tools");
   command("ffmpeg", ["-nostdin", "-y", "-v", "error", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono", "-t", "1", source]);
   await mkdir(tools); await symlink(ffprobe, join(tools, "ffprobe"));
   const store = new FileSystemArtifactStore(join(dir, "store")), input = await store.put(source, "audio/wav");
   const spawnChild = ((binary: string, args: readonly string[], options: SpawnOptions) => spawn(binary, args, {
    ...options, env: { ...options.env, PATH: tools },
   })) as typeof spawn;
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner({ spawnChild }) });
   await expect(client.reviewMedia({ sourceDigest: input.digest, programMediaType: "audio/wav", rate: null, windows: [] }, store))
    .rejects.toMatchObject({ code: "worker_unavailable", detail: "ffmpeg could not start" });
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 60_000);

 it("validates sound presence, duration, loudness and gated silence before storing framed media", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-sound-wire-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const accepted = new FileSystemArtifactStore(join(dir, "accepted"));
   const source = await input.put(Buffer.from("source"), "audio/mpeg"), payload = Buffer.from("encoded");
   const valid = audioOutcome(source.digest, payload), sound = valid.sound!;
   const request = { sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] };
   const silent = { ...valid, sound: { durationUs: 1_000_000, loudness: { integratedLufs: null, loudnessRangeLu: 0, truePeakDbtp: null } } };
   const good = new IsolatedMediaClient(input, { localRunner: async () => frame(silent, payload) });
   expect((await good.reviewMedia(request, accepted)).sound).toEqual(silent.sound);
   for (const bad of [
    null, undefined, { ...sound, durationUs: 0 }, { ...sound, durationUs: 999_999 },
    { ...sound, durationUs: 1.5 }, { ...sound, loudness: null }, { ...sound, extra: true },
    { ...sound, loudness: { ...sound.loudness, integratedLufs: -70 } },
    { ...sound, loudness: { ...sound.loudness, loudnessRangeLu: -1 } },
    { ...sound, loudness: { ...sound.loudness, truePeakDbtp: "-inf" } },
    { ...sound, loudness: { integratedLufs: -23, loudnessRangeLu: 0 } },
   ]) {
    const invalid = { ...valid, sound: bad } as unknown as ReviewMediaOutcome;
    const client = new IsolatedMediaClient(input, { localRunner: async () => frame(invalid, payload) });
    await expect(client.reviewMedia(request, output)).rejects.toThrow("Invalid review");
   }
   const picture = {
    ...valid, probe: { ...valid.probe, audio: false, width: 100, height: 100 },
    copy: { ...valid.copy, mediaType: "video/mp4", keyframeInterval: 13 }, sound: { durationUs: 1, loudness: null }
   } as ReviewMediaOutcome;
   const client = new IsolatedMediaClient(input, { localRunner: async () => frame(picture, payload) });
   await expect(client.reviewMedia({ ...request, programMediaType: "video/mp4" }, output)).rejects.toThrow("Invalid review sound facts");
   const withAudio = { ...picture, probe: { ...picture.probe, audio: true }, sound: { durationUs: 1_000_000, loudness: sound.loudness } } as ReviewMediaOutcome;
   const videoClient = new IsolatedMediaClient(input, { localRunner: async () => frame(withAudio, payload) });
   await expect(videoClient.reviewMedia({ ...request, programMediaType: "video/mp4" }, output)).rejects.toThrow("Invalid review picture loudness");
   expect(await output.get(valid.copy.digest as ArtifactDigest)).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("distinguishes missing review sources from storage and transcription failures", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-source-failures-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("source"), "audio/mpeg");
   const put = input.put.bind(input);
   const cases = [
    { store: { put, get: async () => null, verify: async () => false }, review: "source_missing" },
    { store: { put, get: async () => { throw new Error("storage unavailable"); }, verify: async () => false }, review: "worker_unavailable" },
    { store: { put, get: async () => source, verify: async () => false }, review: "worker_unavailable" },
    { store: { put, get: async () => source, verify: async () => { throw new Error("verification unavailable"); } }, review: "worker_unavailable" },
    { store: { put, get: async () => ({ ...source, bytes: source.bytes + 1 }), verify: async () => true }, review: "worker_unavailable" },
   ];
   let called = false;
   for (const { store, review } of cases) {
    const client = new IsolatedMediaClient(store, { localRunner: async () => { called = true; throw new Error("decoder should not run"); } });
    await expect(client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, output)).rejects.toMatchObject({ code: review });
    await expect(client.transcribe({ sourceDigest: source.digest, mediaType: "audio/mpeg", measuredSourceDurationMs: 1000 }, output)).rejects.toMatchObject({ code: "worker_unavailable" });
   }
   expect(called).toBe(false);
   expect(existsSync(join(dir, "output"))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("refuses a fractional declared or probed rate", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-rate-test-"));
  try {
   const path = join(dir, "source.mp4"); createVideo(path, "30000/1001");
   const store = new FileSystemArtifactStore(dir), source = await store.put(path, "video/mp4");
   const client = new IsolatedMediaClient(store, { localRunner: localInspectionRunner() });
   for (const rate of [29.97, null]) {
    try { await client.reviewMedia({ sourceDigest: source.digest, programMediaType: "video/mp4", rate, windows: [] }, store); throw new Error("Fractional rate was accepted"); }
    catch (error) { expect(error instanceof ReviewMediaError && error.code).toBe("invalid_source"); }
   }
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 120_000);

 it("bounds each encode and stops before the next output when the aggregate budget is spent", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-budget-test-"));
  try {
   const baselineDir = join(dir, "baseline"), singleDir = join(dir, "single"), windowsDir = join(dir, "windows");
   await Promise.all([mkdir(baselineDir, { mode: 0o700 }), mkdir(singleDir, { mode: 0o700 }), mkdir(windowsDir, { mode: 0o700 })]);
   const source = join(baselineDir, "source.mp4"); createVideo(source);
   const request = { sourceDigest: digest(await readFile(source)), programMediaType: "video/mp4", rate: 30, windows: [{ start: 0, duration: 90 }, { start: 60, duration: 90 }] };
   const baseline = await runReviewMedia(source, request);
   const metadataReserve = 4096 + request.windows.length * 256, frameHeader = 83;
   const singleSource = join(singleDir, "source.mp4"); await copyFile(source, singleSource);
   const singleCapacity = 8192;
   expect(baseline.outcome.copy.bytes).toBeGreaterThan(singleCapacity * 2);
   await expect(runReviewMedia(singleSource, request, { maxOutputBytes: metadataReserve + frameHeader + singleCapacity })).rejects.toMatchObject({ code: "too_long" });
   expect(existsSync(join(singleDir, "review-copy.mp4"))).toBe(true);
   expect((await stat(join(singleDir, "review-copy.mp4"))).size).toBeLessThan(baseline.outcome.copy.bytes);
   expect(existsSync(join(singleDir, "review-window-0.mp4"))).toBe(false);
   const windowsSource = join(windowsDir, "source.mp4"); await copyFile(source, windowsSource);
   const firstWindowBudget = Math.floor(baseline.outcome.windows[0]!.bytes / 2);
   const aggregateLimit = metadataReserve + frameHeader + baseline.outcome.copy.bytes + frameHeader + firstWindowBudget;
   await expect(runReviewMedia(windowsSource, request, { maxOutputBytes: aggregateLimit })).rejects.toMatchObject({ code: "too_long" });
   expect(existsSync(join(windowsDir, "review-copy.mp4"))).toBe(true);
   expect(existsSync(join(windowsDir, "review-window-0.mp4"))).toBe(true);
   expect((await stat(join(windowsDir, "review-window-0.mp4"))).size).toBeLessThan(baseline.outcome.windows[0]!.bytes);
   expect(existsSync(join(windowsDir, "review-window-1.mp4"))).toBe(false);
   expect(existsSync(join(windowsDir, "review-preview.jpg"))).toBe(false);
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 180_000);

 it("refuses more than 200 windows or a window over 150 frames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-window-test-"));
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.from("source"), "audio/mpeg");
   const client = new IsolatedMediaClient(store, { localRunner: async () => { throw new Error("The decoder must not run"); } });
   for (const windows of [[{ start: 0, duration: 151 }], Array.from({ length: 201 }, () => ({ start: 0, duration: 1 }))]) {
    await expect(client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows }, store)).rejects.toThrow("Invalid review media request");
   }
   for (const request of [null, {}, { sourceDigest: 1, programMediaType: "audio/mpeg", rate: 25, windows: [] }]) {
    const invalid = request as unknown as Parameters<typeof client.reviewMedia>[0];
    await expect(client.reviewMedia(invalid, store)).rejects.toMatchObject({ code: "invalid_source" });
    await expect(runReviewMedia("unused", invalid)).rejects.toMatchObject({ code: "invalid_source" });
   }
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("refuses corrupted framed payloads and trailing bytes before storing outputs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-frame-test-"));
  try {
   const input = new FileSystemArtifactStore(join(dir, "input")), output = new FileSystemArtifactStore(join(dir, "output"));
   const source = await input.put(Buffer.from("source"), "audio/mpeg"), payload = Buffer.from("valid"), outcome = audioOutcome(source.digest, payload);
   for (const [wire, message] of [[frame(outcome, Buffer.from("wrong")), "digest mismatch"], [frame(outcome, payload, Buffer.from("extra")), "trailing"]] as const) {
    const client = new IsolatedMediaClient(input, { localRunner: async () => wire });
    await expect(client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, output)).rejects.toThrow(message);
    expect(await output.get(outcome.copy.digest as ArtifactDigest)).toBeNull();
   }
  } finally { await rm(dir, { recursive: true, force: true }); }
 });

 it("streams the framed response over the loopback decoder and binds its source", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-http-test-"));
  const server = createServer();
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.from("local source"), "audio/mpeg");
   const payload = Buffer.from("encoded audio");
   const windows = Array.from({ length: 200 }, () => ({ start: 0, duration: 150 }));
   const base = audioOutcome(source.digest, payload);
   const outcome: ReviewMediaOutcome = { ...base, windows: windows.map(({ start, duration }) => ({
    digest: base.copy.digest, bytes: payload.length, start, duration: Math.min(duration, base.probe.frames - start),
   })) };
   const firstFrame = frame(outcome, payload);
   const frameStart = 4 + firstFrame.readUInt32BE(0);
   const wire = Buffer.concat([firstFrame, ...windows.map(() => firstFrame.subarray(frameStart))]);
   let metadata: unknown, received: Buffer<ArrayBufferLike> = Buffer.alloc(0), header = "", metadataHeader = "";
   server.on("stream", (stream, headers) => {
    if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
    metadataHeader = String(headers["x-backlot-inspection"] ?? "");
    stream.on("data", chunk => { received = Buffer.concat([received, Buffer.from(chunk)]); });
    stream.on("end", () => {
     const size = received.readUInt32BE(0);
     metadata = JSON.parse(received.subarray(4, 4 + size).toString("utf8"));
     header = received.subarray(4 + size).toString("utf8");
     stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
     stream.write(wire.subarray(0, 7)); stream.end(wire.subarray(7));
    });
   });
   server.listen(0, "127.0.0.1"); await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Loopback server has no port");
   const client = new IsolatedMediaClient(store, { decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "test" });
   const got = await client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows }, store);
   expect(got).toEqual(outcome);
   expect(metadata).toEqual({ operation: "review_media", sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows });
   expect(metadataHeader).toBe("review-media-v1");
   expect(received.readUInt32BE(0)).toBeGreaterThan(4096);
   expect(header).toBe("local source");
   expect(await store.verify(outcome.copy.digest as ArtifactDigest)).toBe(true);
  } finally {
   server.close();
   await rm(dir, { recursive: true, force: true });
  }
 }, 30_000);

 it("returns a complete immediate review refusal before the upload finishes", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-fast-refusal-"));
  const server = createServer();
  let connection: ClientHttp2Session | undefined, requestFinished = false, finishedAtResponse = true, readerAtHeaders = false;
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.alloc(4 * 1024 * 1024, 65), "audio/mpeg");
   server.on("stream", stream => {
    if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
    stream.on("error", () => { });
    stream.once("end", () => { requestFinished = true; });
    finishedAtResponse = requestFinished;
    stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
    stream.end(framedError(source.digest, "invalid_source"));
   });
   server.listen(0, "127.0.0.1"); await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Loopback server has no port");
   const client = new IsolatedMediaClient(store, {
    decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "test",
    dialSession: origin => { connection = sessionWithObservedReader(origin, attached => { readerAtHeaders = attached; }); return connection; },
   });
   const start = performance.now();
   const error = await refusalWithin(client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, store), 3000);
   const elapsed = performance.now() - start;
   console.log(`REVIEW_FAST_REFUSAL_MS ${elapsed.toFixed(1)}`);
   expect(finishedAtResponse).toBe(false);
   expect(readerAtHeaders).toBe(true);
   expect(error).toBeInstanceOf(ReviewMediaError);
   if (!(error instanceof ReviewMediaError)) throw new Error("Expected a typed review refusal");
   expect(error.code).toBe("invalid_source");
   expect(elapsed).toBeLessThan(3000);
  } finally {
   connection?.destroy(); server.close(); await rm(dir, { recursive: true, force: true });
  }
 }, 10_000);

 it("returns an immediate duration-probe refusal without waiting for the upload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "probe-fast-refusal-"));
  const server = createServer();
  let connection: ClientHttp2Session | undefined, requestFinished = false, finishedAtResponse = true, readerAtHeaders = false;
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.alloc(4 * 1024 * 1024, 66), "audio/mpeg");
   server.on("stream", stream => {
    if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
    stream.on("error", () => { });
    stream.once("end", () => { requestFinished = true; });
    finishedAtResponse = requestFinished;
    stream.respond({ ":status": 200, "content-type": "application/json" });
    stream.end(JSON.stringify({ kind: "media-probe-error", sourceDigest: source.digest, code: "source_unreadable", detail: "fixture refusal" }));
   });
   server.listen(0, "127.0.0.1"); await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Loopback server has no port");
   const client = new IsolatedMediaClient(store, {
    decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "test",
    dialSession: origin => { connection = sessionWithObservedReader(origin, attached => { readerAtHeaders = attached; }); return connection; },
   });
   const start = performance.now();
   const error = await refusalWithin(client.probeMedia({ path: source.path }, "audio/mpeg"), 3000);
   const elapsed = performance.now() - start;
   console.log(`PROBE_FAST_REFUSAL_MS ${elapsed.toFixed(1)}`);
   expect(finishedAtResponse).toBe(false);
   expect(readerAtHeaders).toBe(true);
   expect(error).toBeInstanceOf(ReviewMediaError);
   if (!(error instanceof ReviewMediaError)) throw new Error("Expected a typed probe refusal");
   expect(error.code).toBe("source_unreadable");
   expect(elapsed).toBeLessThan(3000);
  } finally {
   connection?.destroy(); server.close(); await rm(dir, { recursive: true, force: true });
  }
 }, 10_000);

 it("returns a review refusal after the worker finishes reading the upload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-slow-refusal-"));
  const server = createServer();
  let connection: ClientHttp2Session | undefined, requestFinished = false;
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.from("local source"), "audio/mpeg");
   server.on("stream", stream => {
    if (!isServerHttp2Stream(stream)) throw new Error("Not an HTTP/2 server stream");
    stream.on("error", () => { });
    stream.on("data", () => { });
    stream.once("end", () => {
     requestFinished = true;
     stream.respond({ ":status": 200, "content-type": "application/octet-stream" });
     stream.end(framedError(source.digest, "too_long"));
    });
   });
   server.listen(0, "127.0.0.1"); await once(server, "listening");
   const address = server.address();
   if (!address || typeof address === "string") throw new Error("Loopback server has no port");
   const client = new IsolatedMediaClient(store, {
    decoderServiceUrl: `http://127.0.0.1:${address.port}`, getAuthToken: async () => "test",
    dialSession: origin => { connection = connect(origin); return connection; },
   });
   const error = await refusalWithin(client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows: [] }, store), 3000);
   expect(requestFinished).toBe(true);
   expect(error).toBeInstanceOf(ReviewMediaError);
   if (!(error instanceof ReviewMediaError)) throw new Error("Expected a typed review refusal");
   expect(error.code).toBe("too_long");
  } finally {
   connection?.destroy(); server.close(); await rm(dir, { recursive: true, force: true });
  }
 }, 10_000);

 it("kills the local decoder process group and removes its spool on timeout", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-timeout-test-"));
  let spool = "", group = 0;
  try {
   const marker = join(dir, "grandchild-pid");
   const script = `const {spawn}=require("node:child_process");const {mkdtempSync,writeFileSync}=require("node:fs");const {join}=require("node:path");const spool=mkdtempSync(join(process.env.TMPDIR,"backlot-decoder-"));writeFileSync(join(spool,"source.bin"),"occupied");const child=spawn(process.execPath,["-e","setInterval(()=>{},1000)"],{stdio:"ignore"});writeFileSync(${JSON.stringify(marker)},JSON.stringify({pid:child.pid,spool}));setInterval(()=>{},1000)`;
   const fakeSpawn = ((binary: string, _args: readonly string[], options?: SpawnOptions) => {
    spool = String(options?.env?.TMPDIR ?? "");
    const child = spawn(binary, ["-e", script], { ...options, stdio: ["pipe", "pipe", "pipe"] });
    group = child.pid ?? 0;
    return child;
   }) as typeof spawn;
   const run = localInspectionRunner({ timeoutMs: 1000, spawnChild: fakeSpawn });
   await expect(run("review_media", { operation: "review_media" }, Buffer.from("source"))).rejects.toThrow("timed out");
   const recorded: { pid: number; spool: string } = JSON.parse(await readFile(marker, "utf8"));
   const grandchild = recorded.pid;
   expect(recorded.spool.startsWith(`${spool}/`)).toBe(true);
   expect(group).toBeGreaterThan(0);
   expect(grandchild).toBeGreaterThan(0);
   let childAlive = true, groupAlive = true;
   // The OS must reap real processes; fake timers cannot drive process-group exit.
   for (let attempt = 0; attempt < 100 && (childAlive || groupAlive); attempt++) {
    try { process.kill(grandchild, 0); } catch { childAlive = false; }
    try { process.kill(-group, 0); } catch { groupAlive = false; }
    if (childAlive || groupAlive) await Bun.sleep(10);
   }
   expect(childAlive).toBe(false);
   expect(groupAlive).toBe(false);
   expect(spool).not.toBe("");
   expect(existsSync(spool)).toBe(false);
   expect(existsSync(recorded.spool)).toBe(false);
  } finally {
   if (group > 0) { try { process.kill(-group, "SIGKILL"); } catch { } }
   if (spool) await rm(spool, { recursive: true, force: true });
   await rm(dir, { recursive: true, force: true });
  }
 }, 15_000);

 it("refuses an unsandboxed local runner in production", () => {
  const saved = process.env.NODE_ENV;
  try { process.env.NODE_ENV = "production"; expect(() => localInspectionRunner()).toThrow("unavailable in production"); }
  finally { if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved; }
 });
});
