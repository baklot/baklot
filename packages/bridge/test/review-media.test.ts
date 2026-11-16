import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../src/isolated-media.ts";
import { localInspectionRunner, localStudioMediaProbe } from "../src/local-inspection.ts";
import { ReviewMediaError, type ReviewMediaOutcome } from "../src/inspection/review-media.ts";
import { isServerHttp2Stream } from "../inspection-worker/server.ts";
import { REVIEW_MEDIA_TIMEOUT_MS } from "../src/sandbox-launch.ts";
import { MEDIA_PROBE_TIMEOUT_MS } from "../src/review-profile.ts";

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
function firstLuma(path: string): number {
 const frame = command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-frames:v", "1", "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]);
 return frame[90 * 320 + 160]!;
}
function audioOutcome(sourceDigest: string, bytes: Buffer): ReviewMediaOutcome {
 return {
  kind: "review-media", sourceDigest,
  probe: { frames: 25, rate: 25, width: null, height: null, audio: true, durationSeconds: 1 },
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
   expect(outcome.windows).toEqual([]);
   expect(outcome.preview).toBeNull();
   expect(outcome.strip).toBeNull();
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

 it("refuses more than 200 windows or a window over 150 frames", async () => {
  const dir = await mkdtemp(join(tmpdir(), "review-window-test-"));
  try {
   const store = new FileSystemArtifactStore(dir), source = await store.put(Buffer.from("source"), "audio/mpeg");
   const client = new IsolatedMediaClient(store, { localRunner: async () => { throw new Error("The decoder must not run"); } });
   for (const windows of [[{ start: 0, duration: 151 }], Array.from({ length: 201 }, () => ({ start: 0, duration: 1 }))]) {
    await expect(client.reviewMedia({ sourceDigest: source.digest, programMediaType: "audio/mpeg", rate: 25, windows }, store)).rejects.toThrow("Invalid review media request");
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
   const payload = Buffer.from("encoded audio"), outcome = audioOutcome(source.digest, payload), wire = frame(outcome, payload);
   const windows = Array.from({ length: 200 }, () => ({ start: 0, duration: 150 }));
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

 it("refuses an unsandboxed local runner in production", () => {
  const saved = process.env.NODE_ENV;
  try { process.env.NODE_ENV = "production"; expect(() => localInspectionRunner()).toThrow("unavailable in production"); }
  finally { if (saved === undefined) delete process.env.NODE_ENV; else process.env.NODE_ENV = saved; }
 });
});
