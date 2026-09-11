import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { conformDeliveryLoudness } from "../src/assemble.ts";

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
