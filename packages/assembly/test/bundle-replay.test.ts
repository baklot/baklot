import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import {
  LocalRemotionChunkRenderer,
  RemotionAssembler,
  probeFrameCount,
  renderTimelineBundle,
  type ChunkRenderContext,
  type RenderChunk,
} from "../src/assemble.ts";
import { openTimelineBundle, verifyTimelineBundle } from "../src/otio/bundle.ts";
import { TestArtifactStore } from "./test-store.ts";
import { writeMockChunk } from "./mock-chunks.ts";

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
      expect(existsSync(path.join(first.timelineBundle.directory, "media", `${bed.digest.replace(/^sha256:/, "")}.wav`))).toBe(true);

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

  it("returns talk-over from the reopened audible cut, not a private window", async () => {
    const rawDir = path.join(tmpDir, "raw");
    await fs.mkdir(rawDir, { recursive: true });
    const clipPath = path.join(rawDir, "clip.mp4");
    const voicePath = path.join(rawDir, "voice.wav");
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=black:duration=1:size=160x120:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath]).exited;
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=1", "-c:a", "pcm_s16le", voicePath]).exited;
    const store = new TestArtifactStore(path.join(tmpDir, "store"));
    const art = await store.put(clipPath, "video/mp4");
    const voice = await store.put(voicePath, "audio/wav");
    const assembler = new RemotionAssembler(store, {
      workDir: path.join(tmpDir, "scratch"),
      bundleRoot: path.join(tmpDir, "timelines"),
    });
    const outcome = await assembler.assemble({
      productionId: "talk-over",
      shots: [{ shotId: "shot-01" as ShotId, digest: art.digest, inFrame: 0, outFrame: 30 }],
      narration: [
        { digest: voice.digest, startFrame: 0, cueId: "a", text: "one" },
        { digest: voice.digest, startFrame: 0, cueId: "b", text: "two" },
      ],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 160,
      height: 120,
    });
    expect(outcome.kind).toBe("talk_over");
  });

  it("measures an omitted effect with enough frames for the whole file", async () => {
    const rawDir = path.join(tmpDir, "raw");
    await fs.mkdir(rawDir, { recursive: true });
    const clipPath = path.join(rawDir, "clip.mp4");
    const effectPath = path.join(rawDir, "hit.wav");
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:duration=0.2:size=160x120:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath]).exited;
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=880:duration=1.04", "-c:a", "pcm_s16le", effectPath]).exited;
    const store = new TestArtifactStore(path.join(tmpDir, "store"));
    const art = await store.put(clipPath, "video/mp4");
    const effect = await store.put(effectPath, "audio/wav");
    const frames = await probeFrameCount(art.path);
    const assembler = new RemotionAssembler(store, {
      maxFramesPerChunk: frames,
      workDir: path.join(tmpDir, "scratch"),
      bundleRoot: path.join(tmpDir, "timelines"),
      chunkRenderer: {
        async renderChunk(chunk) {
          await writeMockChunk(chunk, { fps: 30, width: 160, height: 120, videoPath: art.path });
        },
      },
    });
    const outcome = await assembler.assemble({
      productionId: "measured-effect",
      shots: [{ shotId: "shot-01" as ShotId, digest: art.digest, inFrame: 0, outFrame: frames }],
      narration: [],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 160,
      height: 120,
      soundEffects: [{ id: "hit", digest: effect.digest, triggerFrame: 0 }],
    });
    expect(outcome.kind).toBe("rendered");
    if (outcome.kind !== "rendered" || !outcome.timelineBundle) return;
    const opened = await openTimelineBundle(outcome.timelineBundle.directory);
    const placed = opened.assembly.soundEffects?.find((item) => item.id === "hit");
    expect(placed?.durationInFrames).toBe(Math.ceil(1.04 * 30));
    expect(placed && "sourceStartFrame" in placed ? placed.sourceStartFrame : undefined).toBe(0);
    expect(existsSync(path.join(outcome.timelineBundle.directory, "media", `${effect.digest.replace(/^sha256:/, "")}.wav`))).toBe(true);
  });

  it("writes an MP3 descriptor as audio/mpeg with a .mp3 path", async () => {
    const rawDir = path.join(tmpDir, "raw");
    await fs.mkdir(rawDir, { recursive: true });
    const clipPath = path.join(rawDir, "clip.mp4");
    const musicPath = path.join(rawDir, "bed.mp3");
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=red:duration=0.2:size=160x120:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath]).exited;
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=220:duration=0.2", "-c:a", "libmp3lame", musicPath]).exited;
    const store = new TestArtifactStore(path.join(tmpDir, "store"));
    const art = await store.put(clipPath, "video/mp4");
    const bed = await store.put(musicPath, "audio/mp3");
    const frames = await probeFrameCount(art.path);
    const assembler = new RemotionAssembler(store, {
      maxFramesPerChunk: frames,
      workDir: path.join(tmpDir, "scratch"),
      bundleRoot: path.join(tmpDir, "timelines"),
      chunkRenderer: {
        async renderChunk(chunk) {
          await writeMockChunk(chunk, { fps: 30, width: 160, height: 120, videoPath: art.path });
        },
      },
    });
    const outcome = await assembler.assemble({
      productionId: "mp3-descriptor",
      shots: [{ shotId: "shot-01" as ShotId, digest: art.digest, inFrame: 0, outFrame: frames }],
      narration: [],
      music: bed.digest,
      captionsDigest: null,
      fps: 30,
      width: 160,
      height: 120,
    });
    expect(outcome.kind).toBe("rendered");
    if (outcome.kind !== "rendered" || !outcome.timelineBundle) return;
    const opened = await openTimelineBundle(outcome.timelineBundle.directory);
    const described = opened.assembly.media.find((item) => item.digest === bed.digest);
    expect(described?.mediaType).toBe("audio/mpeg");
    expect(described?.relativePath).toBe(`media/${bed.digest.replace(/^sha256:/, "")}.mp3`);
  });

  it("refuses an unknown constituent media type", async () => {
    const rawDir = path.join(tmpDir, "raw");
    await fs.mkdir(rawDir, { recursive: true });
    const clipPath = path.join(rawDir, "clip.mp4");
    await Bun.spawn(["ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=red:duration=0.2:size=160x120:rate=30", "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath]).exited;
    const store = new TestArtifactStore(path.join(tmpDir, "store"));
    const art = await store.put(clipPath, "application/x-unknown");
    const assembler = new RemotionAssembler(store, {
      workDir: path.join(tmpDir, "scratch"),
      bundleRoot: path.join(tmpDir, "timelines"),
    });
    await expect(assembler.assemble({
      productionId: "bad-mime",
      shots: [{ shotId: "shot-01" as ShotId, digest: art.digest, inFrame: 0, outFrame: 6 }],
      narration: [],
      music: null,
      captionsDigest: null,
      fps: 30,
      width: 160,
      height: 120,
    })).rejects.toThrow("OTIO_UNSUPPORTED");
  });
  it(
    "renders successfully with scratch nested inside input .otiod or reached via symlink, placing bundle output disjoint and cleaning up",
    async () => {
      const fps = 30;
      const width = 160;
      const height = 120;
      const rawDir = path.join(tmpDir, "raw-nested");
      await fs.mkdir(rawDir, { recursive: true });
      const clipPath = path.join(rawDir, "clip.mp4");
      const musicPath = path.join(rawDir, "music.wav");
      await Bun.spawn([
        "ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:duration=1:size=160x120:rate=30",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", clipPath,
      ]).exited;
      await Bun.spawn([
        "ffmpeg", "-y", "-f", "lavfi", "-i", "sine=frequency=520:duration=1",
        "-c:a", "pcm_s16le", musicPath,
      ]).exited;

      const store = new TestArtifactStore(path.join(tmpDir, "store-nested"));
      const art = await store.put(clipPath, "video/mp4");
      const bed = await store.put(musicPath, "audio/wav");

      const bundleRoot = path.join(tmpDir, "timelines-nested");
      const assembler = new RemotionAssembler(store, {
        maxFramesPerChunk: 30,
        workDir: path.join(tmpDir, "scratch-prep"),
        bundleRoot,
      });

      const outcome = await assembler.assemble({
        productionId: "nested-cut",
        shots: [{ shotId: "shot-01" as ShotId, digest: art.digest, inFrame: 0, outFrame: 30 }],
        narration: [],
        music: bed.digest,
        captionsDigest: null,
        fps,
        width,
        height,
      });

      expect(outcome.kind).toBe("rendered");
      if (outcome.kind !== "rendered" || !outcome.timelineBundle) return;

      const bundleDir = outcome.timelineBundle.directory;
      const canonicalBundleDir = await fs.realpath(bundleDir);

      class RecordingChunkRenderer extends LocalRemotionChunkRenderer {
        readonly recordedServeUrls: string[] = [];
        readonly recordedChunkPaths: string[] = [];

        override async renderChunk(chunk: RenderChunk, context: ChunkRenderContext): Promise<void> {
          this.recordedServeUrls.push(context.serveUrl);
          this.recordedChunkPaths.push(chunk.outputFilePath);
          return super.renderChunk(chunk, context);
        }
      }

      function isAncestorOrSame(ancestor: string, desc: string): boolean {
        let curr = path.resolve(desc);
        const target = path.resolve(ancestor);
        while (true) {
          if (curr === target) return true;
          const next = path.dirname(curr);
          if (next === curr) return false;
          curr = next;
        }
      }

      function areDisjointAncestry(a: string, b: string): boolean {
        return !isAncestorOrSame(a, b) && !isAncestorOrSame(b, a);
      }

      // 1. Literal nested ..scratch inside bundleDir
      const nestedScratch = path.join(bundleDir, "..scratch");
      await fs.mkdir(nestedScratch, { recursive: true });
      const outputPathA = path.join(tmpDir, "out-nested.mp4");
      const rendererA = new RecordingChunkRenderer();

      const resultA = await renderTimelineBundle({
        input: bundleDir,
        outputPath: outputPathA,
        workDir: nestedScratch,
        chunkRenderer: rendererA,
      });

      expect(resultA.frameCount).toBe(30);
      expect(await probeFrameCount(outputPathA)).toBe(30);
      expect(rendererA.recordedServeUrls.length).toBeGreaterThan(0);
      for (const serveUrl of rendererA.recordedServeUrls) {
        expect(areDisjointAncestry(canonicalBundleDir, serveUrl)).toBe(true);
        expect(existsSync(serveUrl)).toBe(false);
      }
      const canonicalScratchA = await fs.realpath(nestedScratch);
      for (const chunkPath of rendererA.recordedChunkPaths) {
        expect(isAncestorOrSame(canonicalScratchA, chunkPath)).toBe(true);
      }
      expect(existsSync(nestedScratch)).toBe(true);
      const nestedEntries = await fs.readdir(nestedScratch);
      expect(nestedEntries.some((name) => name.startsWith("session-"))).toBe(false);

      // Verify input bundle and media remains unchanged
      const verifyA = await verifyTimelineBundle(bundleDir);
      expect(verifyA.valid).toBe(true);

      // 2. Symlink scratch targeting literal ..scratch-target inside bundleDir
      const realTargetScratch = path.join(bundleDir, "..scratch-target");
      await fs.mkdir(realTargetScratch, { recursive: true });
      const symlinkScratch = path.join(tmpDir, "symlink-alias-scratch");
      await fs.symlink(realTargetScratch, symlinkScratch);

      const outputPathB = path.join(tmpDir, "out-symlink.mp4");
      const rendererB = new RecordingChunkRenderer();

      const resultB = await renderTimelineBundle({
        input: bundleDir,
        outputPath: outputPathB,
        workDir: symlinkScratch,
        chunkRenderer: rendererB,
      });

      expect(resultB.frameCount).toBe(30);
      expect(await probeFrameCount(outputPathB)).toBe(30);
      expect(rendererB.recordedServeUrls.length).toBeGreaterThan(0);
      const canonicalScratchB = await fs.realpath(symlinkScratch);
      for (const serveUrl of rendererB.recordedServeUrls) {
        expect(areDisjointAncestry(canonicalBundleDir, serveUrl)).toBe(true);
        expect(existsSync(serveUrl)).toBe(false);
      }
      for (const chunkPath of rendererB.recordedChunkPaths) {
        expect(isAncestorOrSame(canonicalScratchB, chunkPath)).toBe(true);
      }
      expect(existsSync(symlinkScratch)).toBe(true);
      const symlinkEntries = await fs.readdir(realTargetScratch);
      expect(symlinkEntries.some((name) => name.startsWith("session-"))).toBe(false);

      const verifyB = await verifyTimelineBundle(bundleDir);
      expect(verifyB.valid).toBe(true);
    },
    120_000,
  );

});
