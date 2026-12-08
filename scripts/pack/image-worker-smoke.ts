// Runs inside the image with cwd set to the installed /sandbox-root/app.
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = process.cwd();
const dir = mkdtempSync(join(tmpdir(), "pack-image-worker-"));
const digest = (bytes: Buffer) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
function command(args: string[], input?: Buffer): Buffer {
 const result = spawnSync(args[0]!, args.slice(1), { cwd: root, input, maxBuffer: 32 * 1024 * 1024, timeout: 300_000 });
 if (result.status !== 0) throw new Error(`${args[0]} failed (${result.status}): ${result.stderr.toString().slice(-4000)}`);
 return result.stdout;
}
function frame(bytes: Buffer): Buffer {
 const d = Buffer.from(digest(bytes)); const prefix = Buffer.alloc(4 + d.length + 8);
 prefix.writeUInt32BE(d.length); d.copy(prefix, 4); prefix.writeBigUInt64BE(BigInt(bytes.length), 4 + d.length);
 return Buffer.concat([prefix, bytes]);
}
function response(bytes: Buffer) {
 let offset = 0;
 function take(n: number): Buffer {
  if (!Number.isSafeInteger(n) || n < 0 || offset + n > bytes.length) throw new Error("truncated worker response");
  const result = bytes.subarray(offset, offset + n); offset += n; return result;
 }
 function uint32() { return take(4).readUInt32BE(); }
 const outcome = JSON.parse(take(uint32()).toString());
 const files = new Map<string, Buffer>();
 while (offset < bytes.length) {
  const d = take(uint32()).toString(); const size = Number(take(8).readBigUInt64BE()); const content = take(size);
  if (digest(content) !== d || files.has(d)) throw new Error("invalid output digest");
  files.set(d, content);
 }
 return { outcome, files };
}
function probe(bytes: Buffer, expectedFrames: number): void {
 const path = join(dir, "output.mp4"); writeFileSync(path, bytes);
 const result = JSON.parse(command(["ffprobe", "-v", "error", "-count_frames", "-select_streams", "v:0", "-show_entries", "stream=nb_read_frames,width,height", "-of", "json", path]).toString());
 const video = result.streams?.[0];
 if (Number(video?.nb_read_frames) !== expectedFrames || video.width !== 320 || video.height !== 240) throw new Error(`unexpected output video: ${JSON.stringify(video)}`);
}
try {
 const kind = process.argv[2];
  // The installed root is selected at runtime to test the sandbox copy, not this source checkout.
 if (kind === "render") {
  const still = join(dir, "still.png");
  command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=red:s=320x240", "-frames:v", "1", "-threads", "1", "-y", still]);
  const input = readFileSync(still);
  const { studioStillHoldGraph } = await import(`${root}/packages/pipeline/src/hosted/studio/l-prod-graphs.ts`);
  const job = { schemaVersion: 1, jobId: "image-smoke", command: "ffmpeg/still-hold", params: { input: "still.png", output: "hold.mp4", graph: studioStillHoldGraph({ width: 320, height: 240, fps: 24, frames: 24 }) }, inputs: [{ name: "still.png", digest: digest(input), bytes: input.length, mediaType: "image/png" }], deadlineMs: 120000 };
  const header = Buffer.from(JSON.stringify(job)).toString("base64url");
  const result = response(command(["bun", "run", `${root}/packages/bridge/render-worker/worker.ts`, header], frame(input)));
  const output = result.outcome.outputs?.[0];
  if (result.outcome.status !== "ok" || result.outcome.outputs.length !== 1 || output.name !== "hold.mp4" || output.mediaType !== "video/mp4") throw new Error(`unexpected render outcome: ${JSON.stringify(result.outcome)}`);
  const video = result.files.get(output.digest);
  if (!video || video.length !== output.bytes || result.files.size !== 1) throw new Error("render output missing");
  probe(video, 24);
 } else if (kind === "assembly") {
  const clip = join(dir, "clip.mp4"), music = join(dir, "music.wav");
  command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=blue:s=320x240:r=24:d=2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-y", clip]);
  command(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=220:duration=2", "-c:a", "pcm_s16le", "-y", music]);
  const picture = readFileSync(clip), sound = readFileSync(music);
  const request = { productionId: "image-smoke", shots: [{ shotId: "shot-01", digest: digest(picture), inFrame: 0, outFrame: 48 }], narration: [], music: digest(sound), captionsDigest: null, fps: 24, width: 320, height: 240 };
  const constituents = [{ digest: digest(picture), size: picture.length, mediaType: "video/mp4" }, { digest: digest(sound), size: sound.length, mediaType: "audio/wav" }];
  const header = Buffer.from(JSON.stringify({ request, constituentCount: constituents.length, constituents })).toString("base64url");
  const result = response(command(["bun", "run", `${root}/packages/bridge/assembly-worker/assemble.ts`, header], Buffer.concat([frame(picture), frame(sound)])));
  if (result.outcome.kind !== "rendered" || result.outcome.frames !== 48) throw new Error(`unexpected assembly outcome: ${JSON.stringify(result.outcome)}`);
  const video = result.files.get(result.outcome.digest);
  if (!video) throw new Error("assembly video missing");
  if (result.outcome.timelineBundle?.archiveDigest && !result.files.has(result.outcome.timelineBundle.archiveDigest)) throw new Error("assembly timeline missing");
  probe(video, 48);
 } else throw new Error("usage: image-worker-smoke.ts render|assembly");
 console.log(`${kind} sandbox worker rendered verified frames`);
} finally { rmSync(dir, { recursive: true, force: true }); }
