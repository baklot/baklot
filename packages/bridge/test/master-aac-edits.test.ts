import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAacPresentation } from "../src/inspection/container.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";

function ffmpeg(args: string[]): void {
 const result = spawnSync("ffmpeg", ["-v", "error", "-y", ...args]);
 if (result.status !== 0) throw new Error(result.stderr.toString());
}
async function request(source: string, rate: number): Promise<MasterRequest> {
 return { sourceDigest: `sha256:${createHash("sha256").update(await readFile(source)).digest("hex")}`, master: { kind: "sound", container: "wav", codec: "pcm_s24le", width: null, height: null, fps: null, sampleRate: rate, channels: 1, programFrames: 90, loudness: { targetLufs: -22.5, toleranceLu: 50, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
}
function box(bytes: Buffer, types: string[]): number {
 let start = 0, end = bytes.length;
 for (const type of types) {
  let found = -1;
  for (let pos = start; pos + 8 <= end;) {
   const size = bytes.readUInt32BE(pos);
   if (size < 8 || pos + size > end) throw new Error("invalid box");
   if (bytes.toString("ascii", pos + 4, pos + 8) === type) { found = pos; break; }
   pos += size;
  }
  if (found < 0) throw new Error(`missing ${type}`);
  start = found + 8; end = found + bytes.readUInt32BE(found);
 }
 return start - 8;
}

test("a 1ms empty edit uses exact 1000Hz timing at 44.1kHz", async () => {
 const dir = await mkdtemp(join(tmpdir(), "aac-clock-"));
 try {
  const source = join(dir, "source.mp4");
  ffmpeg(["-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-itsoffset", "0.025", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3", "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-c:a", "aac", "-af", "atrim=end_sample=131276", "-ac", "1", "-movie_timescale", "1000", "-movflags", "+faststart", source]);
  const bytes = await readFile(source);
  const tkhd = box(bytes, ["moov", "trak", "tkhd"]);
  // The audio track is second; find its tkhd through the movie's second trak.
  const moov = box(bytes, ["moov"]);
  let cursor = moov + 8, seen = 0, audioTrack = -1;
  while (cursor < moov + bytes.readUInt32BE(moov)) {
   const length = bytes.readUInt32BE(cursor);
   if (bytes.toString("ascii", cursor + 4, cursor + 8) === "trak" && ++seen === 2) { audioTrack = cursor; break; }
   cursor += length;
  }
  expect(tkhd).toBeGreaterThan(0);
  expect(audioTrack).toBeGreaterThan(0);
  const audioHeader = audioTrack + 8;
  expect(bytes.toString("ascii", audioHeader + 4, audioHeader + 8)).toBe("tkhd");
  expect(bytes.readUInt32BE(audioHeader + 28)).toBe(3002);
  const timing = await readAacPresentation(source, (await stat(source)).size, 2, 44100);
  expect(timing.presentationStart).toEqual({ numerator: 1n, denominator: 1000n });
  expect(timing.probeStartTicks).toBe(44n);
  const result = await runMaster(source, await request(source, 44100));
  expect(result.output.facts.sampleCount).toBe(result.probe.sampleCount);
  for (const delta of [-2, 2, 500]) {
   const changed = Buffer.from(bytes);
   changed.writeUInt32BE(3001 + delta, audioHeader + 28);
   const movie = box(changed, ["moov", "mvhd"]);
   if (3001 + delta > changed.readUInt32BE(movie + 24)) changed.writeUInt32BE(3001 + delta, movie + 24);
   await writeFile(source, changed);
   await expect(readAacPresentation(source, changed.length, 2, 44100)).rejects.toThrow();
  }
 } finally { await rm(dir, { recursive: true, force: true }); }
}, 120000);

test("rejects a track duration contradicting its edits even when another track is longer", async () => {
 const dir = await mkdtemp(join(tmpdir(), "aac-track-duration-"));
 try {
  const source = join(dir, "source.m4a");
  ffmpeg(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=3", "-f", "lavfi", "-i", "sine=frequency=880:sample_rate=48000:duration=4", "-map", "0:a:0", "-map", "1:a:0", "-c:a", "aac", "-ac", "1", "-movie_timescale", "48000", "-movflags", "+faststart", source]);
  const bytes = await readFile(source);
  const tkhd = box(bytes, ["moov", "trak", "tkhd"]);
  expect(bytes[tkhd + 8]).toBe(0);
  const duration = bytes.readUInt32BE(tkhd + 28);
  for (const delta of [1, 24000]) {
   bytes.writeUInt32BE(duration + delta, tkhd + 28);
   await writeFile(source, bytes);
   await expect(runMaster(source, await request(source, 48000))).rejects.toMatchObject({ code: "source_unreadable" });
  }
 } finally { await rm(dir, { recursive: true, force: true }); }
}, 120000);
