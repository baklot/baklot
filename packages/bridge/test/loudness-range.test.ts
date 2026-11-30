import { expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loudnessRangeOf, shortTermLoudnessOf } from "../src/inspection/loudness-range.ts";
import { runMaster } from "../src/inspection/master.ts";
import type { MasterRequest } from "../src/inspection/master-contract.ts";

const line = (t: number, s: number): string => `[Parsed_ebur128_0 @ 0x1] t: ${t.toFixed(6)}  TARGET:-23 LUFS    M:${s.toFixed(1)} S:${s.toFixed(1)}     I: -20.0 LUFS       LRA:   0.0 LU  FTPK: -2.0 dBFS  TPK: -2.0 dBFS`;

it("reads the short-term values ffmpeg prints and nothing else", () => {
 const log = [line(0.1, -120.7), line(3.0, -21.8), "Summary:", "  Loudness range:", "    LRA:        20.0 LU"].join("\n");
 expect(shortTermLoudnessOf(log)).toEqual([-120.7, -21.8]);
});

it("gives a steady tone no range however many short-term values it has", () => {
 for (const count of [1, 2, 3, 5, 40]) expect(loudnessRangeOf(Array.from({ length: count }, () => -21.8))).toBe(0);
});

it("gates silence and quiet passages out, and measures the spread of the rest", () => {
 expect(loudnessRangeOf([-120.7, -120.7, -120.7])).toBe(0);
 const stepped = [...Array.from({ length: 20 }, () => -20), ...Array.from({ length: 20 }, () => -30)];
 expect(loudnessRangeOf(stepped)).toBe(10);
 // A passage more than 20 LU below the rest is gated out by the relative gate.
 expect(loudnessRangeOf([...Array.from({ length: 30 }, () => -20), ...Array.from({ length: 5 }, () => -50)])).toBe(0);
});

it("measures the same range for a steady tone whether the program is just under, at or just over the 3 s window", async () => {
 const dir = await mkdtemp(join(tmpdir(), "loudness-range-"));
 try {
  for (const seconds of [2.9, 3, 3.2, 3.35, 3.5]) {
   const source = join(dir, `tone-${seconds}.m4a`);
   const made = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=440:sample_rate=48000:duration=${seconds}`, "-c:a", "aac", "-ac", "2", source]);
   if (made.status !== 0) throw new Error(made.stderr.toString());
   const request: MasterRequest = { sourceDigest: `sha256:${createHash("sha256").update(await readFile(source)).digest("hex")}`, master: { kind: "sound", container: "m4a", codec: "aac", width: null, height: null, fps: null, sampleRate: 48000, channels: 2, programFrames: 90, loudness: { targetLufs: -22, toleranceLu: 1.5, maxLoudnessRangeLu: 6, maxTruePeakDbfs: 0 } } };
   const result = await runMaster(source, request);
   expect(result.probe.loudnessRangeLu).toBe(0);
   expect(result.output.facts.loudnessRangeLu).toBe(0);
   await rm(join(dir, "master-output.m4a"), { force: true });
  }
 } finally { await rm(dir, { recursive: true, force: true }); }
}, 120000);
