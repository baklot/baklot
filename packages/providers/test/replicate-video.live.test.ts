import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ReplicateVideoGenerator,
  replicateVideoMaxCostCents,
} from "../src/replicate-video.ts";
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
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-rep-"));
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

function makeMockContract(): ShotContract {
  return {
    id: "S01-rep-live" as ShotId,
    sceneId: "scene-1" as SceneId,
    ordinal: 1,
    narrativePurpose: "Live replicate video generation proof",
    requiredVisible: [],
    prohibited: [],
    canonRefs: [],
    targetFrames: 144,
    handleFrames: 0,
    requiredDepartments: [],
    waivedDepartments: [],
    permittedSubstitutions: [],
    narrationCueId: null,
  };
}

describe("ReplicateVideoGenerator Live", () => {
  it("proves reachability of Replicate API and authenticated user account", async () => {
    const apiToken = process.env.REPLICATE_API_TOKEN;
    if (!apiToken || apiToken.trim() === "") {
      throw new Error("REPLICATE_API_TOKEN is not set. Live tests require REPLICATE_API_TOKEN.");
    }

    const res = await fetch("https://api.replicate.com/v1/account", {
      headers: {
        Authorization: `Bearer ${apiToken}`,
      },
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { username?: string; type?: string };
    expect(body.username).toBeDefined();
    console.log("Replicate API reachable. Authenticated user:", body.username);
  });

  it("verifies live prediction polling and video output with ffprobe", async () => {
    const apiToken = process.env.REPLICATE_API_TOKEN;
    if (!apiToken || apiToken.trim() === "") {
      throw new Error("REPLICATE_API_TOKEN is not set. Live tests require REPLICATE_API_TOKEN.");
    }

    const generator = new ReplicateVideoGenerator({ apiToken });
    // Known completed prediction on minimax/video-01 from earlier live generation
    const knownJobId = "replicate:05avdq4h1drmt0d173z9cz1vhc";
    console.log("Polling completed Replicate prediction:", knownJobId);

    const outcome = await generator.poll(knownJobId);
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") return;

    expect(outcome.bytes.length).toBeGreaterThan(1000);
    expect(outcome.mediaType).toContain("video");
    expect(outcome.costCents).toBe(25);

    const probe = probeMp4(outcome.bytes);
    console.log("Replicate live generation ffprobe results:", {
      jobId: knownJobId,
      width: probe.width,
      height: probe.height,
      fps: probe.fps,
      duration: probe.duration,
      nbFrames: probe.nbFrames,
      costCents: outcome.costCents,
    });

    expect(probe.width).toBe(1280);
    expect(probe.height).toBe(720);
    expect(probe.nbFrames).toBeGreaterThanOrEqual(140);
  });
});
