import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { FileSystemArtifactStore } from "../../core/src/store.ts";
import {
  type ChunkRenderer,
  type ChunkRenderContext,
  type RenderChunk,
  RemotionAssembler,
} from "../src/assemble.ts";

describe("RemotionAssembler talk-over prevention and speech tracking", () => {
  let tempDir: string;
  let store: FileSystemArtifactStore;
  let shotDigest: ArtifactDigest;
  let cue60Digest: ArtifactDigest;
  let cue30Digest: ArtifactDigest;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "backlot-talkover-test-"));
    store = new FileSystemArtifactStore(path.join(tempDir, "store"));

    // 1. Generate placeholder video clip (120 frames at 30fps = 4s)
    const rawVideoPath = path.join(tempDir, "shot1.mp4");
    await Bun.spawn([
      "ffmpeg",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "color=c=black:duration=4:size=320x240:rate=30",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      rawVideoPath,
    ], { stdout: "ignore", stderr: "ignore" }).exited;
    const storedShot = await store.put(rawVideoPath, "video/mp4");
    shotDigest = storedShot.digest;

    // 2. Generate 2.0s audio cue (60 frames at 30fps)
    const rawAudio60Path = path.join(tempDir, "cue60.mp3");
    await Bun.spawn([
      "ffmpeg",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:duration=2.0",
      "-c:a",
      "libmp3lame",
      rawAudio60Path,
    ], { stdout: "ignore", stderr: "ignore" }).exited;
    const storedCue60 = await store.put(rawAudio60Path, "audio/mp3");
    cue60Digest = storedCue60.digest;

    // 3. Generate 1.0s audio cue (30 frames at 30fps)
    const rawAudio30Path = path.join(tempDir, "cue30.mp3");
    await Bun.spawn([
      "ffmpeg",
      "-y",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=880:duration=1.0",
      "-c:a",
      "libmp3lame",
      rawAudio30Path,
    ], { stdout: "ignore", stderr: "ignore" }).exited;
    const storedCue30 = await store.put(rawAudio30Path, "audio/mp3");
    cue30Digest = storedCue30.digest;
  });

  afterAll(async () => {
    if (tempDir) {
      await fs.rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it("returns talk_over for overlapping narration cues and renders nothing", async () => {
    let chunkRendererCalled = false;
    const failingRenderer: ChunkRenderer = {
      renderChunk: async () => {
        chunkRendererCalled = true;
        throw new Error("Render chunk called on talk_over conflict!");
      },
    };

    const assembler = new RemotionAssembler(store, {
      chunkRenderer: failingRenderer,
      workDir: path.join(tempDir, "scratch-1"),
    });

    // Cue 1: 60 frames, starts at 0 -> ends at 60
    // Cue 2: 60 frames, starts at 40 -> ends at 100
    // Overlap: frames 40..60 (20 frames)
    const request: AssemblyRequest = {
      productionId: "prod_test_overlap",
      shots: [
        {
          shotId: "shot_01" as ShotId,
          digest: shotDigest,
          inFrame: 0,
          outFrame: 120,
        },
      ],
      narration: [
        {
          cueId: "cue_first",
          digest: cue60Digest,
          startFrame: 0,
          text: "First narration cue",
        },
        {
          cueId: "cue_second",
          digest: cue60Digest,
          startFrame: 40,
          text: "Second overlapping cue",
        },
      ],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    const outcome = await assembler.assemble(request);

    expect(outcome.kind).toBe("talk_over");
    expect(chunkRendererCalled).toBe(false);

    if (outcome.kind !== "talk_over") return;
    expect(outcome.conflicts.length).toBe(1);
    const conflict = outcome.conflicts[0]!;
    expect(conflict.first).toBe("cue_first");
    expect(conflict.second).toBe("cue_second");
    expect(conflict.startFrame).toBe(40);
    expect(conflict.endFrame).toBe(60);
    expect(conflict.overlapFrames).toBe(20);
  });

  it("returns talk_over for a cue landing on a native dialogue window and renders nothing", async () => {
    let chunkRendererCalled = false;
    const failingRenderer: ChunkRenderer = {
      renderChunk: async () => {
        chunkRendererCalled = true;
        throw new Error("Render chunk called on native speech collision!");
      },
    };

    const assembler = new RemotionAssembler(store, {
      chunkRenderer: failingRenderer,
      workDir: path.join(tempDir, "scratch-2"),
    });

    // Shot 1 has native speech from source frames 30 to 80 (timeline frames 30..80)
    // Narration cue: 60 frames, starts at 50 -> ends at 110
    // Overlap: frames 50..80 (30 frames)
    const request: AssemblyRequest = {
      productionId: "prod_test_native_collision",
      shots: [
        {
          shotId: "shot_dialogue" as ShotId,
          digest: shotDigest,
          inFrame: 0,
          outFrame: 120,
          nativeSpeech: {
            speakerId: "character_sarah",
            text: "Welcome to the site.",
            fromFrame: 30,
            toFrame: 80,
            volume: 0.9,
          },
        },
      ],
      narration: [
        {
          cueId: "cue_voiceover",
          digest: cue60Digest,
          startFrame: 50,
          text: "This is voiceover colliding with Sarah.",
        },
      ],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    const outcome = await assembler.assemble(request);

    expect(outcome.kind).toBe("talk_over");
    expect(chunkRendererCalled).toBe(false);

    if (outcome.kind !== "talk_over") return;
    expect(outcome.conflicts.length).toBe(1);
    const conflict = outcome.conflicts[0]!;
    expect(conflict.first).toBe("shot:shot_dialogue");
    expect(conflict.second).toBe("cue_voiceover");
    expect(conflict.startFrame).toBe(50);
    expect(conflict.endFrame).toBe(80);
    expect(conflict.overlapFrames).toBe(30);
  });

  it("renders successfully when speech cues and native dialogue abut cleanly without overlap", async () => {
    const mockFastRenderer: ChunkRenderer = {
      renderChunk: async (chunk: RenderChunk) => {
        await Bun.spawn([
          "ffmpeg",
          "-y",
          "-f",
          "lavfi",
          "-i",
          `color=c=black:duration=${chunk.frameCount / 30}:size=320x240:rate=30`,
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          chunk.outputFilePath,
        ], { stdout: "ignore", stderr: "ignore" }).exited;
      },
    };

    const assembler = new RemotionAssembler(store, {
      chunkRenderer: mockFastRenderer,
      workDir: path.join(tempDir, "scratch-3"),
    });

    // Shot 1: inFrame 0, outFrame 60 (timeline 0..60)
    // Shot 2: inFrame 0, outFrame 60 (timeline 60..120). Native speech: fromFrame 0, toFrame 30 (timeline 60..90).
    // Narration 1: 60 frames, starts at 0 -> ends at 60 (abuts native speech at 60).
    // Narration 2: 30 frames, starts at 90 -> ends at 120 (abuts native speech at 90).
    const request: AssemblyRequest = {
      productionId: "prod_test_abutting",
      shots: [
        {
          shotId: "shot_01" as ShotId,
          digest: shotDigest,
          inFrame: 0,
          outFrame: 60,
        },
        {
          shotId: "shot_02" as ShotId,
          digest: shotDigest,
          inFrame: 0,
          outFrame: 60,
          nativeSpeech: {
            speakerId: "character_bob",
            text: "Right on time.",
            fromFrame: 0,
            toFrame: 30,
          },
        },
      ],
      narration: [
        {
          cueId: "cue_opening",
          digest: cue60Digest,
          startFrame: 0,
          text: "Opening cue.",
        },
        {
          cueId: "cue_closing",
          digest: cue30Digest,
          startFrame: 90,
          text: "Closing cue.",
        },
      ],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    const outcome = await assembler.assemble(request);

    expect(outcome.kind).toBe("rendered");
    if (outcome.kind !== "rendered") return;

    expect(outcome.frames).toBe(120);
    expect(outcome.shotBoundaries).toEqual([60]);
    expect(outcome.speech.length).toBe(3);

    const cue1 = outcome.speech.find((s) => s.id === "cue_opening");
    expect(cue1).toBeDefined();
    expect(cue1?.startFrame).toBe(0);
    expect(cue1?.endFrame).toBe(60);

    const native = outcome.speech.find((s) => s.id === "shot:shot_02");
    expect(native).toBeDefined();
    expect(native?.startFrame).toBe(60);
    expect(native?.endFrame).toBe(90);
    expect(native?.text).toBe("Right on time.");

    const cue2 = outcome.speech.find((s) => s.id === "cue_closing");
    expect(cue2).toBeDefined();
    expect(cue2?.startFrame).toBe(90);
    expect(cue2?.endFrame).toBe(120);
  }, 120_000);

  it("refuses invalid nativeSpeech window with error naming the shot", async () => {
    const assembler = new RemotionAssembler(store);

    const badRequest: AssemblyRequest = {
      productionId: "prod_test_invalid_window",
      shots: [
        {
          shotId: "shot_broken_window" as ShotId,
          digest: shotDigest,
          inFrame: 10,
          outFrame: 90,
          nativeSpeech: {
            speakerId: "char",
            fromFrame: 95, // outside outFrame 90!
            toFrame: 120,
          },
        },
      ],
      narration: [],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    await expect(assembler.assemble(badRequest)).rejects.toThrow("shot_broken_window");
  });

  it("refuses negative nativeSpeech volume with error naming the shot", async () => {
    const assembler = new RemotionAssembler(store);

    const badRequest: AssemblyRequest = {
      productionId: "prod_test_invalid_volume",
      shots: [
        {
          shotId: "shot_negative_volume" as ShotId,
          digest: shotDigest,
          inFrame: 0,
          outFrame: 90,
          nativeSpeech: {
            speakerId: "char",
            volume: -0.5,
          },
        },
      ],
      narration: [],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    };

    await expect(assembler.assemble(badRequest)).rejects.toThrow("shot_negative_volume");
  });

  it("uses script cue ids for out-of-order timeline placement and staged composition props", async () => {
    let observedContext: ChunkRenderContext | undefined;
    const renderer: ChunkRenderer = {
      renderChunk: async (chunk, context) => {
        observedContext = context;
        await Bun.spawn([
          "ffmpeg",
          "-y",
          "-f",
          "lavfi",
          "-i",
          "color=c=black:duration=" + (chunk.frameCount / 30) + ":size=320x240:rate=30",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          chunk.outputFilePath,
        ], { stdout: "ignore", stderr: "ignore" }).exited;
      },
    };
    const timeline = {
      fps: 30,
      totalFrames: 120,
      shots: [{
        shotId: "shot_dialogue" as ShotId,
        digest: shotDigest,
        timelineStartFrame: 0,
        timelineEndFrame: 120,
        durationInFrames: 120,
        inFrame: 0,
        outFrame: 120,
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 0,
        nativeSpeech: { speakerId: "character_sarah", fromFrame: 30, toFrame: 60, volume: 1 },
      }],
      transitions: [],
      narration: [
        { cueId: "script_early", digest: cue30Digest, startFrame: 0, durationInFrames: 30, endFrame: 30 },
        { cueId: "script_later", digest: cue60Digest, startFrame: 60, durationInFrames: 60, endFrame: 120 },
      ],
    };
    const assembler = new RemotionAssembler(store, {
      chunkRenderer: renderer,
      timeline,
      workDir: path.join(tempDir, "scratch-script-cue-ids"),
    });
    const outcome = await assembler.assemble({
      productionId: "prod_script_cue_ids",
      shots: [{ shotId: "shot_dialogue" as ShotId, digest: shotDigest, inFrame: 0, outFrame: 120 }],
      narration: [
        { cueId: "script_later", digest: cue60Digest, startFrame: 0 },
        { cueId: "script_early", digest: cue30Digest, startFrame: 0 },
      ],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    });

    expect(outcome.kind).toBe("rendered");
    expect(observedContext?.inputProps.narration).toEqual([
      expect.objectContaining({ cueId: "script_early", startFrame: 0, durationInFrames: 30 }),
      expect.objectContaining({ cueId: "script_later", startFrame: 60, durationInFrames: 60 }),
    ]);
    if (outcome.kind !== "rendered" || !outcome.timelineBundle || !observedContext) {
      throw new Error("Expected a stored timeline and observed narration");
    }
    for (const [cueId, expectedDigest] of [
      ["script_early", cue30Digest],
      ["script_later", cue60Digest],
    ] as const) {
      const cue = observedContext.inputProps.narration?.find((item) => item.cueId === cueId);
      if (!cue) throw new Error(`Missing narration ${cueId}`);
      const bytes = await fs.readFile(path.join(outcome.timelineBundle.directory, cue.audioSrc));
      const digest = `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`;
      expect(digest).toBe(String(expectedDigest));
    }
  }, 120_000);

  it("refuses an out-of-order script cue whose real timeline placement overlaps native speech", async () => {
    const timeline = {
      fps: 30,
      totalFrames: 120,
      shots: [{
        shotId: "shot_dialogue" as ShotId,
        digest: shotDigest,
        timelineStartFrame: 0,
        timelineEndFrame: 120,
        durationInFrames: 120,
        inFrame: 0,
        outFrame: 120,
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 0,
        nativeSpeech: { speakerId: "character_sarah", fromFrame: 0, toFrame: 30, volume: 1 },
      }],
      transitions: [],
      narration: [
        { cueId: "script_early", digest: cue30Digest, startFrame: 0, durationInFrames: 30, endFrame: 30 },
        { cueId: "script_later", digest: cue60Digest, startFrame: 60, durationInFrames: 60, endFrame: 120 },
      ],
    };
    const assembler = new RemotionAssembler(store, {
      chunkRenderer: { renderChunk: async () => { throw new Error("talk-over must not render"); } },
      timeline,
      workDir: path.join(tempDir, "scratch-script-cue-collision"),
    });
    const outcome = await assembler.assemble({
      productionId: "prod_script_cue_collision",
      shots: [{ shotId: "shot_dialogue" as ShotId, digest: shotDigest, inFrame: 0, outFrame: 120 }],
      narration: [
        { cueId: "script_later", digest: cue60Digest, startFrame: 0 },
        { cueId: "script_early", digest: cue30Digest, startFrame: 0 },
      ],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 320,
      height: 240,
    });

    expect(outcome.kind).toBe("talk_over");
    if (outcome.kind !== "talk_over") return;
    expect(outcome.conflicts).toEqual([expect.objectContaining({ first: "shot:shot_dialogue", second: "script_early", startFrame: 0, endFrame: 30 })]);
  });
});
