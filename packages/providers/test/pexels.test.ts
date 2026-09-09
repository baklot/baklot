import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PexelsClient, PexelsVideoGenerator, PEXELS_LICENSE_TERMS } from "../src/pexels.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId, SceneId } from "../../core/src/domain.ts";

function probeMp4(bytes: Uint8Array): {
  width: number;
  height: number;
  fps: string;
  duration: number;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-px-"));
  const filePath = join(dir, "out.mp4");
  try {
    writeFileSync(filePath, bytes);
    const ffprobe = "/opt/homebrew/bin/ffprobe";
    const res = spawnSync(ffprobe, [
      "-v",
      "error",
      "-select_streams",
      "v:0",
      "-show_entries",
      "stream=width,height,duration,r_frame_rate",
      "-of",
      "json",
      filePath,
    ]);
    if (res.status !== 0) {
      throw new Error(`ffprobe failed: ${res.stderr.toString()}`);
    }
    const parsed = JSON.parse(res.stdout.toString());
    const stream = parsed.streams?.[0];
    return {
      width: Number(stream?.width || 0),
      height: Number(stream?.height || 0),
      fps: String(stream?.r_frame_rate || "0"),
      duration: Number.parseFloat(String(stream?.duration || "0")),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeMockContract(id = "S01-stock"): ShotContract {
  return {
    id: id as unknown as ShotId,
    sceneId: "scene-1" as unknown as SceneId,
    ordinal: 1,
    durationFrames: 24,
    requiredVisible: [],
    continuityWithPrevious: false,
    environmentRef: null,
    characterRefs: [],
    musicRef: null,
    technical: {
      fps: 24,
      width: 320,
      height: 240,
      allowDark: false,
      allowStatic: false,
      audioRequired: false,
    },
    lineage: {
      generationAttempts: 0,
      substitutionsUsed: [{ kind: "stock", licensedSource: "pexels" }],
      escalated: false,
    },
  };
}

describe("PexelsClient & PexelsVideoGenerator", () => {
  it("searches licensed stock videos with live credentials and records license and attribution", async () => {
    const apiKey = process.env.PEXELS_API_KEY;
    if (!apiKey) {
      throw new Error("PEXELS_API_KEY is not available in environment");
    }

    const client = new PexelsClient(apiKey);
    const results = await client.searchVideos("ocean", { perPage: 2 });

    expect(results.length).toBeGreaterThan(0);
    const asset = results[0]!;

    expect(asset.id).toMatch(/^pexels_\d+$/);
    expect(asset.provider).toBe("pexels");
    expect(asset.license).toBe(PEXELS_LICENSE_TERMS);
    expect(asset.license).toContain("free to use for commercial and non-commercial purposes");

    expect(asset.attribution.authorName).toBeDefined();
    expect(asset.attribution.sourceUrl).toContain("pexels.com");
    expect(asset.downloadUrl).toContain("http");
    expect(asset.durationSeconds).toBeGreaterThan(0);

    console.log("Pexels Stock License and Attribution verified:", {
      id: asset.id,
      author: asset.attribution.authorName,
      sourceUrl: asset.attribution.sourceUrl,
      license: asset.license,
      dimensions: `${asset.width}x${asset.height}`,
      duration: asset.durationSeconds,
    });
  });

  it("conforms live stock video to requested frames and dimensions for stock substitution", async () => {
    const apiKey = process.env.PEXELS_API_KEY;
    if (!apiKey) {
      throw new Error("PEXELS_API_KEY is not available in environment");
    }

    const client = new PexelsClient(apiKey);
    const generator = new PexelsVideoGenerator(client);

    const req: GenerationRequest = {
      shot: makeMockContract("S01-stock"),
      prompt: "ocean waves",
      negativePrompt: null,
      referenceImages: [],
      frames: 24,
      fps: 24,
      width: 320,
      height: 240,
      seed: 1,
      settings: {
        stockQuery: "ocean waves",
      },
    };

    const sub = await generator.submit("pexels/stock", req, "idemp-stock-1");
    expect(sub.providerJobId).toBeDefined();
    expect(sub.maxCents).toBe(0);

    const outcome = await generator.poll(sub.providerJobId);
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") return;

    expect(outcome.mediaType).toBe("video/mp4");
    expect(outcome.costCents).toBe(0);
    expect(outcome.bytes.length).toBeGreaterThan(0);

    // Verify stored asset attribution
    const asset = generator.getAsset(sub.providerJobId);
    expect(asset).toBeDefined();
    expect(asset?.license).toBe(PEXELS_LICENSE_TERMS);

    // Run ffprobe on conformed output
    const probe = probeMp4(outcome.bytes);
    expect(probe.width).toBe(320);
    expect(probe.height).toBe(240);
    expect(probe.fps).toBe("24/1");
    expect(probe.duration).toBeCloseTo(1.0, 1); // 24 frames / 24 fps = 1.0s
  }, 15000);
});
