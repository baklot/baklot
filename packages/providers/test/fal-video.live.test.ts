import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FalVideoGenerator, falVideoMaxCostCents } from "../src/fal-video.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";

function realSleep(ms: number): Promise<void> {
  // Live vendor integration test requires wall-clock poll interval for remote GPU processing
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, ms);
  return promise;
}

function probeMp4(bytes: Uint8Array): {
  width: number;
  height: number;
  fps: string;
  duration: number;
  nbFrames: number;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-fal-"));
  const filePath = join(dir, "out.mp4");
  try {
    writeFileSync(filePath, bytes);
    const ffprobe = process.env.FFPROBE_PATH || "ffprobe";
    const res = spawnSync(ffprobe, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,r_frame_rate,duration,nb_frames",
      "-of",
      "json",
      filePath,
    ]);
    if (res.status !== 0) {
      throw new Error(`ffprobe failed: ${res.stderr.toString()}`);
    }
    const parsed = JSON.parse(res.stdout.toString()) as {
      streams?: Array<{
        width?: number;
        height?: number;
        r_frame_rate?: string;
        duration?: string;
        nb_frames?: string;
      }>;
    };
    const stream = parsed.streams?.[0];
    return {
      width: Number(stream?.width || 0),
      height: Number(stream?.height || 0),
      fps: String(stream?.r_frame_rate || "0/0"),
      duration: Number.parseFloat(String(stream?.duration || "0")),
      nbFrames: Number.parseInt(String(stream?.nb_frames || "0"), 10),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("FalVideoGenerator Live", () => {
  it("verifies live generation polling, download, and ffprobe dimensions", async () => {
    const apiKey = process.env.FAL_KEY;
    if (!apiKey || apiKey.trim() === "") {
      throw new Error("FAL_KEY is not set. Live tests require FAL_KEY.");
    }

    const generator = new FalVideoGenerator({ apiKey });
    // Known completed generation on fal-ai/ltx-video from earlier live generation
    const knownJobId = "fal:fal-ai/ltx-video:01a138fb-ac35-7d91-9948-21cc7bf204aa";
    console.log("Polling completed Fal generation:", knownJobId);

    const outcome = await generator.poll(knownJobId);
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") return;

    expect(outcome.bytes.length).toBeGreaterThan(1000);
    expect(outcome.mediaType).toBe("video/mp4");
    expect(outcome.costCents).toBe(10);

    const probe = probeMp4(outcome.bytes);
    console.log("Fal live generation ffprobe results:", {
      jobId: knownJobId,
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      duration: probe.duration,
      nbFrames: probe.nbFrames,
      costCents: outcome.costCents,
    });

    expect(probe.width).toBe(768);
    expect(probe.height).toBe(512);
    expect(probe.nbFrames).toBe(121);
    expect(probe.fps).toBe("24/1");
  });
});
