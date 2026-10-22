import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { RemotionAssembler, assertStrictTiming, probeFrameCount } from "../src/assemble.ts";
import { buildTimeline } from "../src/timeline.ts";
import { TestArtifactStore } from "./test-store.ts";

describe("real Remotion assembly and rendering (>= 10 seconds)", () => {
  let tmpDir: string;
  let store: TestArtifactStore;

  beforeEach(async () => {
    tmpDir = path.join(
      process.cwd(),
      "node_modules",
      `.tmp-render-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await fs.mkdir(tmpDir, { recursive: true });
    store = new TestArtifactStore(path.join(tmpDir, "store"));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it(
    "renders a composition of at least 10 seconds from ffmpeg placeholder clips with exact ffprobe frame match",
    async () => {
      const fps = 30;
      const width = 320;
      const height = 240;

      // 1. Generate 3 placeholder video clips with ffmpeg:
      // Shot 1: 4.0 seconds (120 frames), solid red testsrc
      // Shot 2: 4.0 seconds (120 frames), solid green testsrc
      // Shot 3: 4.0 seconds (120 frames), solid blue testsrc
      // Total duration = 12.0 seconds = 360 frames (> 10 seconds requirement)
      const rawDir = path.join(tmpDir, "raw");
      await fs.mkdir(rawDir, { recursive: true });

      const clip1Path = path.join(rawDir, "clip1.mp4");
      const clip2Path = path.join(rawDir, "clip2.mp4");
      const clip3Path = path.join(rawDir, "clip3.mp4");

      const p1 = Bun.spawn([
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=red:duration=4:size=320x240:rate=30",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        clip1Path,
      ]);
      const p2 = Bun.spawn([
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=green:duration=4:size=320x240:rate=30",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        clip2Path,
      ]);
      const p3 = Bun.spawn([
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "color=c=blue:duration=4:size=320x240:rate=30",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        clip3Path,
      ]);

      await Promise.all([p1.exited, p2.exited, p3.exited]);

      // Generate a 12-second audio music bed
      const musicPath = path.join(rawDir, "music.wav");
      const pMusic = Bun.spawn([
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "sine=frequency=220:duration=12",
        "-c:a",
        "pcm_s16le",
        musicPath,
      ]);
      await pMusic.exited;

      // Put clips and music into artifact store
      const art1 = await store.put(clip1Path, "video/mp4");
      const art2 = await store.put(clip2Path, "video/mp4");
      const art3 = await store.put(clip3Path, "video/mp4");
      const artMusic = await store.put(musicPath, "audio/wav");

      // Verify raw clips are each 120 frames
      const c1Frames = await probeFrameCount(art1.path);
      const c2Frames = await probeFrameCount(art2.path);
      const c3Frames = await probeFrameCount(art3.path);
      expect(c1Frames).toBe(120);
      expect(c2Frames).toBe(120);
      expect(c3Frames).toBe(120);

      // 2. Build timeline: 3 shots with dissolves
      // Shot 1: 120 target frames, 15 handle frames
      // Shot 2: 120 target frames, 15 handle frames
      // Shot 3: 120 target frames, 15 handle frames
      // 2 dissolves of 15 frames each:
      // Total timeline frames = (120 * 3) - (2 * 15) = 360 - 30 = 330 frames (11.0 seconds).
      const timelineResult = buildTimeline({
        fps,
        shots: [
          { id: "shot-01" as ShotId, targetFrames: 120, handleFrames: 15, digest: art1.digest },
          { id: "shot-02" as ShotId, targetFrames: 120, handleFrames: 15, digest: art2.digest },
          { id: "shot-03" as ShotId, targetFrames: 120, handleFrames: 15, digest: art3.digest },
        ],
        defaultTransition: { kind: "dissolve", frames: 15 },
      });

      expect(timelineResult.ok).toBe(true);
      if (!timelineResult.ok) return;

      const timeline = timelineResult.timeline;
      const expectedTimelineFrames = timeline.totalFrames;
      expect(expectedTimelineFrames).toBe(330);

      // 3. Assemble with RemotionAssembler using chunking (maxFramesPerChunk: 150)
      // 330 frames with chunk size 150 renders across 3 chunks:
      // Chunk 0: [0, 149] (150 frames)
      // Chunk 1: [150, 299] (150 frames)
      // Chunk 2: [300, 329] (30 frames)
      // Total concatenated: 150 + 150 + 30 = 330 frames.
      const assembler = new RemotionAssembler(store, {
        maxFramesPerChunk: 150,
        timeline,
        workDir: path.join(tmpDir, "scratch"),
        bundleRoot: path.join(tmpDir, "timelines"),
      });

      const req: AssemblyRequest = {
        productionId: "prod-render-10s",
        shots: [
          { shotId: "shot-01" as ShotId, digest: art1.digest, inFrame: 0, outFrame: 120 },
          { shotId: "shot-02" as ShotId, digest: art2.digest, inFrame: 0, outFrame: 120 },
          { shotId: "shot-03" as ShotId, digest: art3.digest, inFrame: 0, outFrame: 120 },
        ],
        narration: [],
        music: artMusic.digest,
        captionsDigest: null,
        fps,
        width,
        height,
      };

      const outcome = await assembler.assemble(req);

      expect(outcome.kind).toBe("rendered");
      if (outcome.kind !== "rendered") return;

      expect(outcome.frames).toBe(expectedTimelineFrames);
      expect(outcome.timelineBundle?.contentDigest.startsWith("sha256:")).toBe(true);
      expect(outcome.timelineBundle?.archiveDigest.startsWith("sha256:")).toBe(true);
      const bundleDir = outcome.timelineBundle?.directory;
      expect(bundleDir).toBeTruthy();
      if (!bundleDir || !outcome.timelineBundle) return;
      expect(bundleDir.startsWith(path.join(tmpDir, "timelines"))).toBe(true);
      expect(existsSync(path.join(bundleDir, "content.otio"))).toBe(true);
      expect(existsSync(path.join(bundleDir, "media"))).toBe(true);
      expect(existsSync(bundleDir.replace(/\.otiod$/, ".otioz"))).toBe(true);
      const scratchLeft = existsSync(path.join(tmpDir, "scratch"))
        ? await fs.readdir(path.join(tmpDir, "scratch"))
        : [];
      expect(scratchLeft.some((name) => name.startsWith("session-"))).toBe(false);
      // Retrieve the final rendered artifact from the store
      const storedOutput = await store.get(outcome.digest);
      expect(storedOutput).not.toBeNull();
      if (!storedOutput) return;

      // 4. Verify actual output frame count with ffprobe
      const actualFfprobeFrames = await probeFrameCount(storedOutput.path);

      // Paste the ffprobe frame count of the output beside the timeline's computed count, equal:
      console.log(`[VERIFICATION] ffprobe frame count: ${actualFfprobeFrames} | timeline computed count: ${expectedTimelineFrames} (EQUAL: ${actualFfprobeFrames === expectedTimelineFrames})`);
      expect(actualFfprobeFrames).toBe(expectedTimelineFrames);
      // The count alone passed across seams with gaps. Timing proves the frames sit on the 24 fps grid.
      await assertStrictTiming(storedOutput.path, fps, expectedTimelineFrames);
    },
    60000,
  );
});
