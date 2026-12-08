import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAacPresentation } from "../src/inspection/container.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";
function box(bytes: Buffer, types: string[], trackIndex = 0): number {
 let start = 0, end = bytes.length;
 for (const type of types) {
  let found = -1, remaining = type === "trak" ? trackIndex : 0;
  for (let pos = start; pos + 8 <= end;) {
   const size = bytes.readUInt32BE(pos); if (size < 8 || pos + size > end) throw Error("invalid fixture box");
   if (bytes.toString("ascii", pos + 4, pos + 8) === type && remaining-- === 0) { found = pos; break; }
   pos += size;
  }
  if (found < 0) throw Error(`missing ${type}`); start = found + 8; end = found + bytes.readUInt32BE(found);
 }
 return start - 8;
}
test("legacy movie clock preserves only the exact presented AAC edit", async () => {
 const dir = await mkdtemp(join(tmpdir(), "aac-legacy-"));
 try {
  const source = join(dir, "source.mp4");
  const run = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3.333333333", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-map", "0:v:0", "-map", "1:a:0", "-frames:v", "100", "-af", "atrim=end_sample=160000", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-ar", "48000", "-ac", "2", "-movie_timescale", "1000", "-movflags", "+faststart", source]);
  if (run.status !== 0) throw Error(run.stderr.toString());
  const original = await readFile(source), tkhd = box(original, ["moov", "trak", "tkhd"], 1), mvhd = box(original, ["moov", "mvhd"]);
  expect(original[tkhd + 8]).toBe(0); expect(original[mvhd + 8]).toBe(0);
  expect(original.readUInt32BE(tkhd + 28)).toBe(3334);
  const parsed = await readAacPresentation(source, (await stat(source)).size, 2, 48000);
  expect(parsed.playableSamples).toBe(159984);
  const req: MasterRequest = { sourceDigest: `sha256:${createHash("sha256").update(original).digest("hex")}`, master: { kind: "sound", container: "wav", codec: "pcm_s24le", width: null, height: null, fps: null, sampleRate: 48000, channels: 1, programFrames: 100, loudness: { targetLufs: -22.5, toleranceLu: 50, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
  const result = await runMaster(source, req);
  expect(result.probe.sampleCount).toBe(159984); expect(result.output.facts.sampleCount).toBe(159984);
  for (const delta of [-2, 2, 500]) {
   const changed = Buffer.from(original); changed.writeUInt32BE(3333 + delta, tkhd + 28);
   if (3333 + delta > changed.readUInt32BE(mvhd + 24)) changed.writeUInt32BE(3333 + delta, mvhd + 24);
   await writeFile(source, changed);
   await expect(readAacPresentation(source, changed.length, 2, 48000)).rejects.toThrow();
  }
  const invalidMovie = Buffer.from(original); invalidMovie.writeUInt32BE(3333, mvhd + 24); await writeFile(source, invalidMovie);
  await expect(readAacPresentation(source, invalidMovie.length, 2, 48000)).rejects.toThrow("Invalid AAC track timing");
 } finally { await rm(dir, { recursive: true, force: true }); }
}, 120000);
