import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FalFluxImageGenerator } from "../src/fal.ts";

function probeImageDimensions(bytes: Uint8Array): { width: number; height: number } {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-img-"));
  const filePath = join(dir, "image.jpg");
  try {
    writeFileSync(filePath, bytes);
    const ffprobe = process.env.FFPROBE_PATH || (fs.existsSync("/opt/homebrew/bin/ffprobe") ? "/opt/homebrew/bin/ffprobe" : "ffprobe");
    const res = spawnSync(ffprobe, [
      "-v", "error",
      "-select_streams", "v:0",
      "-show_entries", "stream=width,height",
      "-of", "json",
      filePath,
    ]);
    if (res.status !== 0) {
      throw new Error(`ffprobe failed: ${res.stderr.toString()}`);
    }
    const parsed = JSON.parse(res.stdout.toString()) as { streams?: Array<{ width: number; height: number }> };
    const stream = parsed.streams?.[0];
    if (!stream) throw new Error("No video/image stream found");
    return { width: stream.width, height: stream.height };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("FalFluxImageGenerator Live", () => {
  const liveKey = process.env.FAL_KEY;
  const isLive = Boolean(liveKey && liveKey.trim() !== "");

  it.skipIf(!isLive)("generates a live image and verifies dimensions from real bytes", async () => {
    const generator = new FalFluxImageGenerator({ apiKey: liveKey });

    const result = await generator.generate({
      prompt: "A minimalist ceramic vase on a wooden pedestal, studio lighting",
      width: 512,
      height: 512,
    });

    expect(result.bytes.byteLength).toBeGreaterThan(1000);
    expect(result.mediaType).toBe("image/jpeg");
    expect(result.costCents).toBeLessThanOrEqual(0.5);

    const dims = probeImageDimensions(result.bytes);
    expect(dims.width).toBe(512);
    expect(dims.height).toBe(512);
  }, 30000);
});
