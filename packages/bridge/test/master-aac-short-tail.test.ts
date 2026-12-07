import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readAacPresentation } from "../src/inspection/container.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";

function box(bytes: Buffer, types: string[], audioIndex = 1): number {
 let start = 0, end = bytes.length;
 for (const type of types) {
  let found = -1, remaining = type === "trak" ? audioIndex : 0;
  for (let pos = start; pos + 8 <= end;) {
   const size = bytes.readUInt32BE(pos); if (size < 8 || pos + size > end) throw Error("invalid box");
   if (bytes.toString("ascii", pos + 4, pos + 8) === type && remaining-- === 0) { found = pos; break; }
   pos += size;
  }
  if (found < 0) throw Error(`missing ${type}`); start = found + 8; end = found + bytes.readUInt32BE(found);
 }
 return start - 8;
}

for (const rate of [48000, 44100]) {
 test(`short final AAC timing from an old ${rate}Hz mux remains bounded`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "aac-short-tail-"));
  try {
   const source = join(dir, "source.mp4");
   const input = rate === 48000
    ? ["-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3.333333333", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=4", "-frames:v", "100", "-af", "atrim=end_sample=160000", "-ac", "2"]
    : ["-f", "lavfi", "-i", "color=black:s=320x180:r=30:d=3", "-itsoffset", "0.025", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=44100:duration=3", "-af", "atrim=end_sample=131276", "-ac", "1"];
   const made = spawnSync("ffmpeg", ["-v", "error", "-y", ...input, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "libx264", "-c:a", "aac", "-movie_timescale", "1000", source]);
   if (made.status !== 0) throw Error(made.stderr.toString());
   const original = await readFile(source);
   const ancestors = [["moov"], ["moov", "trak"], ["moov", "trak", "mdia"], ["moov", "trak", "mdia", "minf"], ["moov", "trak", "mdia", "minf", "stbl"], ["moov", "trak", "mdia", "minf", "stbl", "stts"]].map(path => box(original, path));
   const stts = ancestors.at(-1)!;
   const entries = original.readUInt32BE(stts + 12);
   expect([1, 2]).toContain(entries);
   expect(original.readUInt32BE(stts)).toBe(16 + entries * 8);
   const firstCount = original.readUInt32BE(stts + 16);
   expect(firstCount).toBeGreaterThan(0);
   expect(original.readUInt32BE(stts + 20)).toBe(1024);
   if (entries === 2) {
    expect(original.readUInt32BE(stts + 24)).toBe(1);
    expect(original.readUInt32BE(stts + 28)).toBeGreaterThan(0);
    expect(original.readUInt32BE(stts + 28)).toBeLessThan(1024);
   }
   const count = firstCount + (entries === 2 ? 1 : 0);
   const originalStsz = box(original, ["moov", "trak", "mdia", "minf", "stbl", "stsz"]);
   expect(original.readUInt32BE(originalStsz + 16)).toBe(count);
   const oldEnd = stts + original.readUInt32BE(stts);
   let bytes: Buffer;
   if (entries === 1) {
    const mdat = box(original, ["mdat"]), moov = ancestors[0]!;
    expect(mdat + original.readUInt32BE(mdat)).toBeLessThanOrEqual(moov);
    bytes = Buffer.concat([original.subarray(0, oldEnd), Buffer.alloc(8), original.subarray(oldEnd)]);
    for (const pos of ancestors) bytes.writeUInt32BE(bytes.readUInt32BE(pos) + 8, pos);
   } else bytes = Buffer.from(original);
   const tail = rate === 48000 ? 256 : 204;
   bytes.writeUInt32BE(2, stts + 12);
   bytes.writeUInt32BE(count - 1, stts + 16);
   bytes.writeUInt32BE(1, stts + 24);
   bytes.writeUInt32BE(tail, stts + 28);
   const mdhd = box(bytes, ["moov", "trak", "mdia", "mdhd"]);
   expect(bytes[mdhd + 8]).toBe(0);
   expect(bytes.readUInt32BE(mdhd + 20)).toBe(rate);
   bytes.writeUInt32BE((count - 1) * 1024 + tail, mdhd + 24);
   await writeFile(source, bytes);
   const timing = await readAacPresentation(source, bytes.length, 2, rate); const expected = rate === 48000 ? 159984 : 132300; expect(timing.playableSamples).toBe(expected);
   const request: MasterRequest = { sourceDigest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`, master: { kind: "sound", container: "wav", codec: "pcm_s24le", width: null, height: null, fps: null, sampleRate: rate, channels: 1, programFrames: 100, loudness: { targetLufs: -22.5, toleranceLu: 50, maxLoudnessRangeLu: null, maxTruePeakDbfs: 0 } } };
   try {
    const result = await runMaster(source, request);
    expect(result.probe.sampleCount).toBe(expected); expect(result.output.facts.sampleCount).toBe(expected);
   } catch (error) {
    if (rate !== 44100) throw error;
    expect(error).toMatchObject({ code: "source_unreadable", detail: "AAC decoding did not cover the presentation" });
   }
   const stsz = box(bytes, ["moov", "trak", "mdia", "minf", "stbl", "stsz"]), tkhd = box(bytes, ["moov", "trak", "tkhd"]), mvhd = box(bytes, ["moov", "mvhd"]);
   const equalHeader = Buffer.from(bytes); equalHeader.writeUInt32BE(equalHeader.readUInt32BE(tkhd + 28) - 1, tkhd + 28);
   await writeFile(source, equalHeader);
   const equalTiming = await readAacPresentation(source, equalHeader.length, 2, rate);
   expect(equalTiming.playableSamples).toBe(timing.playableSamples);
   expect(equalTiming.presentationStart).toEqual(timing.presentationStart);
   for (const change of [
    (b: Buffer) => b.writeUInt32BE(0, stts + 28),
    (b: Buffer) => b.writeUInt32BE(1025, stts + 28),
    (b: Buffer) => b.writeUInt32BE(b.readUInt32BE(stsz + 16) + 1, stsz + 16),
    (b: Buffer) => b.writeUInt32BE(b.readUInt32BE(mdhd + 24) + 1, mdhd + 24),
    (b: Buffer) => b.writeUInt32BE(b.readUInt32BE(stts + 16) + 1, stts + 16),
    (b: Buffer) => { b.writeUInt32BE(b.readUInt32BE(tkhd + 28) + 1, tkhd + 28); b.writeUInt32BE(b.readUInt32BE(mvhd + 24) + 1, mvhd + 24); },
   ]) { const mutated = Buffer.from(bytes); change(mutated); await writeFile(source, mutated); await expect(readAacPresentation(source, mutated.length, 2, rate)).rejects.toThrow(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
 }, 120000);
}
