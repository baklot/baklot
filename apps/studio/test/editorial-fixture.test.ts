import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EDITORIAL_LINE_IDS, EDITORIAL_SHOT_IDS, makeEditorialFixture, type EditorialFixture } from "../proof/fixtures/editorial.ts";

const WIDTH = 320, HEIGHT = 180, FRAME_BYTES = WIDTH * HEIGHT * 3 / 2;

function command(executable: string, args: readonly string[]): { stdout: Buffer; stderr: string } {
  const result = spawnSync(executable, args, { maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0) throw new Error(`${executable} failed: ${result.error?.message ?? result.stderr.toString("utf8")}`);
  return { stdout: result.stdout, stderr: result.stderr.toString("utf8") };
}

function samples(path: string): Buffer {
  return command("ffmpeg", ["-nostdin", "-v", "error", "-i", path, "-ac", "1", "-ar", "48000", "-f", "f32le", "pipe:1"]).stdout;
}

function intensity(data: Buffer, frequency: number, startSecond: number): number {
  const rate = 48000, count = 12000, start = Math.round(startSecond * rate);
  let sin = 0, cos = 0;
  for (let i = 0; i < count; i++) {
    const value = data.readFloatLE((start + i) * 4);
    const angle = 2 * Math.PI * frequency * i / rate;
    sin += value * Math.sin(angle);
    cos += value * Math.cos(angle);
  }
  return Math.hypot(sin, cos) / count;
}

describe("editorial proof media", () => {
  let dir: string;
  let fixture: EditorialFixture;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "studio-editorial-fixture-"));
    fixture = await makeEditorialFixture(dir);
  }, 120_000);
  afterAll(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });

  test("all four takes have the right frame count, rate, and size", () => {
    for (const file of [...Object.values(fixture.takes), fixture.alternateSH002]) {
      const probe = JSON.parse(command("ffprobe", ["-v", "error", "-count_frames", "-show_entries", "stream=codec_type,width,height,r_frame_rate,avg_frame_rate,nb_read_frames", "-of", "json", file.path]).stdout.toString("utf8")) as { streams: Array<Record<string, unknown>> };
      expect(probe.streams).toHaveLength(1);
      expect(probe.streams[0]).toMatchObject({ codec_type: "video", width: WIDTH, height: HEIGHT, r_frame_rate: "30/1", avg_frame_rate: "30/1", nb_read_frames: "90" });
    }
  });

  test("each frame carries its counter and shot ground, including the magenta alternative", () => {
    const cases = [
      [fixture.takes.SH001, 90, 240], [fixture.takes.SH002, 54, 34],
      [fixture.takes.SH003, 240, 110], [fixture.alternateSH002, 200, 200],
    ] as const;
    for (const [file, cb, cr] of cases) {
      const frames = command("ffmpeg", ["-nostdin", "-v", "error", "-i", file.path, "-pix_fmt", "yuv420p", "-f", "rawvideo", "pipe:1"]).stdout;
      expect(frames.length).toBe(90 * FRAME_BYTES);
      for (let n = 0; n < 90; n++) {
        const at = n * FRAME_BYTES;
        expect(Math.abs(frames[at + 90 * WIDTH + 160]! - (16 + 3 * (n % 64)))).toBeLessThanOrEqual(3);
        expect(Math.abs(frames[at + 20 * WIDTH + 20]! - 16)).toBeLessThanOrEqual(3);
        const chroma = 10 * WIDTH / 2 + 10;
        expect(Math.abs(frames[at + WIDTH * HEIGHT + chroma]! - cb)).toBeLessThanOrEqual(3);
        expect(Math.abs(frames[at + WIDTH * HEIGHT * 5 / 4 + chroma]! - cr)).toBeLessThanOrEqual(3);
      }
    }
  });

  test("three 1.5 second lines and an 8 second score have their named sine frequencies", () => {
    const files = [fixture.narration.L1, fixture.narration.L2, fixture.narration.L3, fixture.score];
    const frequencies = [440, 554, 659, 220];
    for (const [index, file] of files.entries()) {
      const probe = JSON.parse(command("ffprobe", ["-v", "error", "-show_entries", "stream=codec_type,sample_rate,channels,duration", "-of", "json", file.path]).stdout.toString("utf8")) as { streams: Array<{ codec_type: string; sample_rate: string; channels: number; duration: string }> };
      expect(probe.streams[0]).toMatchObject({ codec_type: "audio", sample_rate: "48000", channels: 2 });
      expect(Number(probe.streams[0]!.duration)).toBeCloseTo(index === 3 ? 8 : 1.5, 3);
      const decoded = samples(file.path);
      const wanted = intensity(decoded, frequencies[index]!, 0.1);
      expect(wanted).toBeGreaterThan(0.04);
      for (const other of frequencies.filter((frequency) => frequency !== frequencies[index])) expect(wanted).toBeGreaterThan(intensity(decoded, other, 0.1) * 5);
    }
  });

  test("line two alone has a 0.3 second pause centred in the line", () => {
    for (const id of EDITORIAL_LINE_IDS) {
      const result = command("ffmpeg", ["-nostdin", "-v", "info", "-i", fixture.narration[id].path, "-af", "silencedetect=noise=-40dB:d=0.25", "-f", "null", "-"]);
      const starts = [...result.stderr.matchAll(/silence_start: ([\d.]+)/g)].map((match) => Number(match[1]));
      const ends = [...result.stderr.matchAll(/silence_end: ([\d.]+)/g)].map((match) => Number(match[1]));
      if (id === "L2") {
        expect(starts).toHaveLength(1);
        expect(ends).toHaveLength(1);
        expect(starts[0]!).toBeCloseTo(0.6, 2);
        expect(ends[0]!).toBeCloseTo(0.9, 2);
      } else {
        expect(starts).toEqual([]);
        expect(ends).toEqual([]);
      }
    }
  });

  test("the pink noise bed is three seconds and attenuated by 30 dB", () => {
    const decoded = samples(fixture.bed.path);
    expect(decoded.length).toBe(3 * 48000 * 4);
    let peak = 0, energy = 0;
    for (let at = 0; at < decoded.length; at += 4) {
      const sample = decoded.readFloatLE(at);
      peak = Math.max(peak, Math.abs(sample));
      energy += sample * sample;
    }
    expect(peak).toBeLessThanOrEqual(10 ** (-30 / 20) + 0.0001);
    expect(Math.sqrt(energy / (decoded.length / 4))).toBeGreaterThan(0.001);
  });

  test("every digest is computed from the bytes that were written", async () => {
    const files = [...EDITORIAL_SHOT_IDS.map((id) => fixture.takes[id]), fixture.alternateSH002, ...EDITORIAL_LINE_IDS.map((id) => fixture.narration[id]), fixture.score, fixture.bed];
    for (const file of files) {
      expect(file.bytes).toEqual(await readFile(file.path));
      expect(file.digest).toBe(`sha256:${createHash("sha256").update(file.bytes).digest("hex")}`);
    }
    expect(new Set(files.map((file) => file.digest)).size).toBe(files.length);
  });
});
