import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import {
  DEPICTIONS,
  FixtureMusicGenerator,
  FixtureSpeechGenerator,
  FixtureVideoGenerator,
} from "../src/fixture.ts";
import type { GenerationRequest } from "../../core/src/ports.ts";
import type { ShotContract, ShotId } from "../../core/src/domain.ts";

function probeMedia(bytes: Uint8Array, ext: "mp4" | "mp3"): {
  streams: Array<Record<string, unknown>>;
  format?: Record<string, unknown>;
} {
  const dir = mkdtempSync(join(tmpdir(), "ffprobe-test-"));
  const filePath = join(dir, `file.${ext}`);
  try {
    writeFileSync(filePath, bytes);
    const ffprobe = "/opt/homebrew/bin/ffprobe";
    const res = spawnSync(ffprobe, [
      "-v",
      "error",
      "-show_entries",
      "stream=width,height,duration,nb_frames,r_frame_rate,sample_rate,channels",
      "-show_entries",
      "format=duration",
      "-of",
      "json",
      filePath,
    ]);
    if (res.status !== 0) {
      throw new Error(`ffprobe failed: ${res.stderr.toString()}`);
    }
    return JSON.parse(res.stdout.toString());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function makeMockContract(id = "S01"): ShotContract {
  return {
    id: id as unknown as ShotId,
    sceneId: "scene-1" as unknown as SceneId,
    ordinal: 1,
    durationFrames: 48,
    requiredVisible: [],
    continuityWithPrevious: false,
    environmentRef: null,
    characterRefs: [],
    musicRef: null,
    technical: {
      fps: 24,
      width: 640,
      height: 360,
      allowDark: false,
      allowStatic: false,
      audioRequired: false,
    },
    lineage: {
      generationAttempts: 0,
      substitutionsUsed: [],
      escalated: false,
    },
  };
}

describe("FixtureVideoGenerator", () => {
  it("generates valid MP4 video matching exact requested frames, fps, and dimensions", async () => {
    const generator = new FixtureVideoGenerator();
    const req: GenerationRequest = {
      shot: makeMockContract("S01"),
      prompt: "A moving shape in studio",
      negativePrompt: null,
      referenceImages: [],
      frames: 48,
      fps: 24,
      width: 640,
      height: 360,
      seed: 42,
      settings: {},
    };

    const sub = await generator.submit("fixture-video", req, "idemp-1");
    expect(sub.providerJobId).toBeDefined();
    expect(sub.maxCents).toBe(0);

    const outcome = await generator.poll(sub.providerJobId);
    expect(outcome.kind).toBe("ready");
    if (outcome.kind !== "ready") return;

    expect(outcome.mediaType).toBe("video/mp4");
    expect(outcome.costCents).toBe(0);
    expect(outcome.bytes.length).toBeGreaterThan(1000);

    // Run ACTUAL ffprobe inspection
    const probe = probeMedia(outcome.bytes, "mp4");
    expect(probe.streams.length).toBeGreaterThan(0);
    const videoStream = probe.streams[0]!;

    expect(videoStream["width"]).toBe(640);
    expect(videoStream["height"]).toBe(360);
    expect(videoStream["r_frame_rate"]).toBe("24/1");
    expect(videoStream["nb_frames"]).toBe("48");

    // 48 frames at 24 fps is exactly 2.000000 seconds
    const durationSec = Number.parseFloat(String(videoStream["duration"]));
    expect(durationSec).toBeCloseTo(2.0, 2);
  });

  it("produces byte-identical output for the same seed and different bytes for different seeds", async () => {
    const generator = new FixtureVideoGenerator();

    const makeReq = (seed: number): GenerationRequest => ({
      shot: makeMockContract("S02"),
      prompt: "A moving geometric shape",
      negativePrompt: null,
      referenceImages: [],
      frames: 24,
      fps: 24,
      width: 320,
      height: 240,
      seed,
      settings: {},
    });

    const sub1 = await generator.submit("fixture-video", makeReq(100), "idemp-same-1");
    const sub2 = await generator.submit("fixture-video", makeReq(100), "idemp-same-2");
    const subDiff = await generator.submit("fixture-video", makeReq(200), "idemp-diff");

    const out1 = await generator.poll(sub1.providerJobId);
    const out2 = await generator.poll(sub2.providerJobId);
    const outDiff = await generator.poll(subDiff.providerJobId);

    expect(out1.kind).toBe("ready");
    expect(out2.kind).toBe("ready");
    expect(outDiff.kind).toBe("ready");

    if (out1.kind !== "ready" || out2.kind !== "ready" || outDiff.kind !== "ready") return;

    const hash1 = createHash("sha256").update(out1.bytes).digest("hex");
    const hash2 = createHash("sha256").update(out2.bytes).digest("hex");
    const hashDiff = createHash("sha256").update(outDiff.bytes).digest("hex");

    // Exact byte-identical determinism
    expect(hash1).toBe(hash2);
    // Different seeds produce different bytes
    expect(hash1).not.toBe(hashDiff);
  });

  it("emits a red delivery van for a van prompt and blue sailboat for the control experiment", async () => {
    const generator = new FixtureVideoGenerator();

    // 1. Red delivery van request
    const vanReq: GenerationRequest = {
      shot: makeMockContract("S03"),
      prompt: "a red delivery van moves left to right along a road",
      negativePrompt: null,
      referenceImages: [],
      frames: 24,
      fps: 24,
      width: 640,
      height: 360,
      seed: 1,
      settings: {},
    };

    const vanSub = await generator.submit("fixture-video", vanReq, "van-job");
    const vanOut = await generator.poll(vanSub.providerJobId);
    expect(vanOut.kind).toBe("ready");
    if (vanOut.kind !== "ready") return;

    // Describe the van clip
    const vanDepiction = generator.describe(vanSub.providerJobId);
    expect(vanDepiction).toBeDefined();
    expect(vanDepiction?.subject).toBe(DEPICTIONS.redDeliveryVan.subject);
    expect(vanDepiction?.isControlFailure).toBe(false);

    // Also describe by bytes
    const vanByBytes = generator.describe(vanOut.bytes);
    expect(vanByBytes?.subject).toBe(DEPICTIONS.redDeliveryVan.subject);

    // 2. Blue sailboat substitution (the control failure clip in PATH.md)
    const boatReq: GenerationRequest = {
      shot: makeMockContract("S03-control"),
      prompt: "a red delivery van moves left to right", // Contract asks for van
      negativePrompt: null,
      referenceImages: [],
      frames: 24,
      fps: 24,
      width: 640,
      height: 360,
      seed: 1,
      // Control experiment substitutes blue sailboat
      settings: {
        semanticMismatch: true,
      },
    };

    const boatSub = await generator.submit("fixture-video", boatReq, "boat-job");
    const boatOut = await generator.poll(boatSub.providerJobId);
    expect(boatOut.kind).toBe("ready");
    if (boatOut.kind !== "ready") return;

    const boatDepiction = generator.describe(boatSub.providerJobId);
    expect(boatDepiction).toBeDefined();
    expect(boatDepiction?.subject).toBe(DEPICTIONS.blueSailboat.subject);
    expect(boatDepiction?.isControlFailure).toBe(true);

    // Describe by digest
    const boatDigest = `sha256:${createHash("sha256").update(boatOut.bytes).digest("hex")}`;
    const boatByDigest = generator.describe(boatDigest);
    expect(boatByDigest?.subject).toBe(DEPICTIONS.blueSailboat.subject);

    // Technical gate properties are valid for both clips
    const vanProbe = probeMedia(vanOut.bytes, "mp4");
    const boatProbe = probeMedia(boatOut.bytes, "mp4");
    expect(vanProbe.streams[0]!["width"]).toBe(640);
    expect(boatProbe.streams[0]!["width"]).toBe(640);
  });
});

describe("FixtureSpeechGenerator", () => {
  it("synthesizes valid MP3 audio honoring text duration and determinism", async () => {
    const generator = new FixtureSpeechGenerator();

    const req1 = {
      text: "Omniopera is a gated AI film production engine.",
      voiceId: "narrator-1",
      settings: {},
    };

    const out1 = await generator.synthesize(req1);
    expect(out1.mediaType).toBe("audio/mpeg");
    expect(out1.costCents).toBe(0);
    expect(out1.bytes.length).toBeGreaterThan(500);

    // ACTUAL ffprobe reading
    const probe = probeMedia(out1.bytes, "mp3");
    const audioStream = probe.streams[0]!;
    expect(audioStream["sample_rate"]).toBe("44100");
    const duration = Number.parseFloat(String(audioStream["duration"]));
    expect(duration).toBeGreaterThan(1.0);

    // Byte-identical determinism for same text and voiceId
    const out2 = await generator.synthesize(req1);
    const hash1 = createHash("sha256").update(out1.bytes).digest("hex");
    const hash2 = createHash("sha256").update(out2.bytes).digest("hex");
    expect(hash1).toBe(hash2);
  });

  it("honors explicit requested durationSeconds setting", async () => {
    const generator = new FixtureSpeechGenerator();

    const req = {
      text: "One two three",
      voiceId: "narrator-1",
      settings: {
        durationSeconds: 3.5,
      },
    };

    const out = await generator.synthesize(req);
    const probe = probeMedia(out.bytes, "mp3");
    const duration = Number.parseFloat(String(probe.streams[0]!["duration"]));
    expect(duration).toBeCloseTo(3.5, 1);
  });
});

describe("FixtureMusicGenerator", () => {
  it("composes valid MP3 music matching requested seconds exactly", async () => {
    const generator = new FixtureMusicGenerator();

    const req = {
      prompt: "Cinematic orchestral build with percussion",
      seconds: 4.0,
      instrumental: true,
    };

    const out1 = await generator.compose(req);
    expect(out1.mediaType).toBe("audio/mpeg");
    expect(out1.costCents).toBe(0);

    // ACTUAL ffprobe reading
    const probe = probeMedia(out1.bytes, "mp3");
    const audioStream = probe.streams[0]!;
    const duration = Number.parseFloat(String(audioStream["duration"]));
    expect(duration).toBeCloseTo(4.0, 1);

    // Byte-identical determinism
    const out2 = await generator.compose(req);
    const hash1 = createHash("sha256").update(out1.bytes).digest("hex");
    const hash2 = createHash("sha256").update(out2.bytes).digest("hex");
    expect(hash1).toBe(hash2);
  });
});
