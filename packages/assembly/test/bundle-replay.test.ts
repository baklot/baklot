import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { RemotionAssembler, probeFrameCount, renderTimelineBundle } from "../src/assemble.ts";
import { TestArtifactStore } from "./test-store.ts";

describe("timeline bundle replay without original CAS", () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = path.join(
      process.cwd(),
      "node_modules",
      `.tmp-replay-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );
    await fs.mkdir(tmpDir, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  });

  it(
    "reuses an identical bundle, then renders a relocated copy after the store is gone",
    async () => {
      const fps = 30;
      const width = 160;
      const height = 120;
      const rawDir = path.join(tmpDir, "raw");
      await fs.mkdir(rawDir, { recursive: true });
      const clipPath = path.join(rawDir, "clip.mp4");
      const musicPath = path.join(rawDir, "music.wav");
      const clip = Bun.spawn([
        "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=red:duration=1:size=160x120:rate=30",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath,
      ]);
      const music = Bun.spawn([
        "ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1",
        "-c:a", "pcm_s16le", musicPath,
      ]);
      await Promise.all([clip.exited, music.exited]);

      const storeDir = path.join(tmpDir, "store");
      const store = new TestArtifactStore(storeDir);
      const art = await store.put(clipPath, "video/mp4");
      const bed = await store.put(musicPath, "audio/wav");
      const bundleRoot = path.join(tmpDir, "timelines");
      const workDir = path.join(tmpDir, "scratch");
      const assembler = new RemotionAssembler(store, {
        maxFramesPerChunk: 30,
        workDir,
        bundleRoot,
      });
      const req: AssemblyRequest = {
        productionId: "replay-cut",
        shots: [{ shotId: "shot-01" as ShotId, digest: art.digest, inFrame: 0, outFrame: 30 }],
        narration: [],
        music: bed.digest,
        captionsDigest: null,
        fps,
        width,
        height,
      };

      const first = await assembler.assemble(req);
      expect(first.kind).toBe("rendered");
      if (first.kind !== "rendered" || !first.timelineBundle) return;
      expect(first.frames).toBe(30);
      expect(first.timelineBundle.archiveDigest.startsWith("sha256:")).toBe(true);

      const second = await assembler.assemble(req);
      expect(second.kind).toBe("rendered");
      if (second.kind !== "rendered" || !second.timelineBundle) return;
      expect(second.timelineBundle.directory).toBe(first.timelineBundle.directory);
      expect(second.timelineBundle.contentDigest).toBe(first.timelineBundle.contentDigest);
      expect(second.timelineBundle.archiveDigest).toBe(first.timelineBundle.archiveDigest);

      const relocated = path.join(tmpDir, "relocated", path.basename(first.timelineBundle.directory));
      await fs.cp(first.timelineBundle.directory, relocated, { recursive: true });
      const archiveCopy = path.join(tmpDir, "relocated", "cut.otioz");
      await fs.copyFile(first.timelineBundle.directory.replace(/\.otiod$/, ".otioz"), archiveCopy);
      await fs.rm(storeDir, { recursive: true, force: true });
      await fs.rm(first.timelineBundle.directory, { recursive: true, force: true });

      const fromDirectory = path.join(tmpDir, "from-directory.mp4");
      const directoryReplay = await renderTimelineBundle({
        input: relocated,
        outputPath: fromDirectory,
        workDir,
      });
      expect(directoryReplay.contentDigest).toBe(first.timelineBundle.contentDigest);
      expect(directoryReplay.frameCount).toBe(30);
      expect(await probeFrameCount(fromDirectory)).toBe(30);
      expect(existsSync(path.join(workDir))).toBe(true);
      const scratchNames = await fs.readdir(workDir);
      expect(scratchNames.some((name) => name.startsWith("session-"))).toBe(false);

      await fs.rm(relocated, { recursive: true, force: true });
      const fromArchive = path.join(tmpDir, "from-archive.mp4");
      const archiveReplay = await renderTimelineBundle({
        input: archiveCopy,
        outputPath: fromArchive,
        workDir,
      });
      expect(archiveReplay.archiveDigest).toBe(first.timelineBundle.archiveDigest);
      expect(archiveReplay.frameCount).toBe(30);
      expect(await probeFrameCount(fromArchive)).toBe(30);
      expect(existsSync(fromDirectory)).toBe(true);
    },
    120000,
  );
});
