import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { conformDeliveryLoudness, probeFrameCount } from "../src/assemble.ts";

const FFMPEG = process.env.FFMPEG_PATH ?? "/opt/homebrew/bin/ffmpeg";
const ENVELOPE = { targetLufs: -22.5, toleranceLu: 1.5, maxLoudnessRangeLu: 3, maxTruePeakDbfs: -6 } as const;
let dir: string;

function measure(file: string): number {
  const proc = Bun.spawnSync([
    FFMPEG, "-nostats", "-i", file, "-filter_complex", "ebur128=peak=true", "-f", "null", "-",
  ]);
  const out = proc.stderr.toString();
  const tail = out.slice(out.lastIndexOf("Integrated loudness:"));
  return Number(/I:\s*(-?[\d.]+)\s*LUFS/.exec(tail)![1]);
}

function durations(file: string): { video: number; audio: number } {
  const out = execFileSync(
    FFMPEG.replace(/ffmpeg$/, "ffprobe"),
    ["-v", "error", "-show_entries", "stream=codec_type,duration", "-of", "json", file],
  ).toString();
  const streams = JSON.parse(out).streams as { codec_type: string; duration: string }[];
  return {
    video: Number(streams.find((s) => s.codec_type === "video")!.duration),
    audio: Number(streams.find((s) => s.codec_type === "audio")!.duration),
  };
}

beforeAll(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlot-conform-"));
  execFileSync(
    FFMPEG,
    [
      "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=4:r=30",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4",
      "-af", "loudnorm=I=-13:LRA=3:TP=-2",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path.join(dir, "hot.mp4"),
    ],
    { stdio: "ignore" },
  );
  execFileSync(
    FFMPEG,
    ["-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=4:r=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", path.join(dir, "silent.mp4")],
    { stdio: "ignore" },
  );
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

describe("delivery mix conformance", () => {
  test("brings a hot cut into the delivery envelope", async () => {
    const before = measure(path.join(dir, "hot.mp4"));
    expect(Math.abs(before - ENVELOPE.targetLufs)).toBeGreaterThan(ENVELOPE.toleranceLu);

    const out = await conformDeliveryLoudness(path.join(dir, "hot.mp4"), path.join(dir, "out.mp4"), ENVELOPE);
    expect(out).toBe(path.join(dir, "out.mp4"));
    expect(Math.abs(measure(out) - ENVELOPE.targetLufs)).toBeLessThanOrEqual(ENVELOPE.toleranceLu);
  });

  test("conformed audio never outlives the picture by more than a frame", async () => {
    execFileSync(
      FFMPEG,
      [
        "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=5:r=30",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
        "-af", "loudnorm=I=-13:LRA=3:TP=-2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", path.join(dir, "five.mp4"),
      ],
      { stdio: "ignore" },
    );
    const out = await conformDeliveryLoudness(path.join(dir, "five.mp4"), path.join(dir, "frame-out.mp4"), ENVELOPE);
    const { video, audio } = durations(out);
    expect(video).toBeCloseTo(5, 3);
    expect(audio - video).toBeLessThanOrEqual(1 / 30);
  });

  test("preserves complete video when audio is materially shorter than picture", async () => {
    execFileSync(
      FFMPEG,
      [
        "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=5:r=30",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-af", "loudnorm=I=-13:LRA=3:TP=-2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(dir, "short-audio.mp4"),
      ],
      { stdio: "ignore" },
    );
    const out = await conformDeliveryLoudness(
      path.join(dir, "short-audio.mp4"),
      path.join(dir, "short-out.mp4"),
      ENVELOPE,
    );
    const { video, audio } = durations(out);
    expect(video).toBeCloseTo(5, 3);
    expect(await probeFrameCount(out)).toBe(150);
    expect(audio).toBeLessThan(4);
    expect(audio).toBeGreaterThan(2.5);
  });

  test("trims excess audio when input audio overruns picture by 100ms", async () => {
    execFileSync(
      FFMPEG,
      [
        "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=5:r=30",
        "-f", "lavfi", "-i", "sine=frequency=440:duration=5.1",
        "-af", "loudnorm=I=-13:LRA=3:TP=-2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", path.join(dir, "overrun.mp4"),
      ],
      { stdio: "ignore" },
    );
    const out = await conformDeliveryLoudness(
      path.join(dir, "overrun.mp4"),
      path.join(dir, "overrun-out.mp4"),
      ENVELOPE,
    );
    const { video, audio } = durations(out);
    expect(video).toBeCloseTo(5, 3);
    expect(audio - video).toBeLessThanOrEqual(1 / 30);
  });

  test("refuses to conform when input has audio but no picture to preserve", async () => {
    execFileSync(
      FFMPEG,
      [
        "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=3",
        "-c:a", "aac", path.join(dir, "audio-only.m4a"),
      ],
      { stdio: "ignore" },
    );
    await expect(
      conformDeliveryLoudness(path.join(dir, "audio-only.m4a"), path.join(dir, "audio-only-out.m4a"), ENVELOPE),
    ).rejects.toThrow(/cannot preserve picture/);
  });

  test("leaves a silent cut untouched rather than inventing a mix", async () => {
    const out = await conformDeliveryLoudness(path.join(dir, "silent.mp4"), path.join(dir, "silent-out.mp4"), ENVELOPE);
    expect(out).toBe(path.join(dir, "silent.mp4"));
    expect(fs.existsSync(path.join(dir, "silent-out.mp4"))).toBe(false);
  });

  test("refuses an envelope it cannot reach instead of returning an off-target cut", async () => {
    await expect(
      conformDeliveryLoudness(path.join(dir, "hot.mp4"), path.join(dir, "impossible.mp4"), {
        targetLufs: -70,
        toleranceLu: 0.1,
        maxLoudnessRangeLu: 3,
        maxTruePeakDbfs: -6,
      }),
    ).rejects.toThrow(/delivery mix conformance failed/);
  });
});
