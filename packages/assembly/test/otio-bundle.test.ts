import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import {
  assertSafeRelativePath,
  bundleDirectoryName,
  createTimelineBundle,
  openTimelineBundle,
  resolveBundleDirectory,
  verifyTimelineBundle,
} from "../src/otio/bundle.ts";
import type { ResolvedAssembly } from "../src/otio/schema.ts";
import { TestArtifactStore } from "./test-store.ts";

function createSyntheticMedia(content: string): { bytes: Uint8Array; digest: ArtifactDigest } {
  const bytes = new TextEncoder().encode(content);
  const hash = createHash("sha256").update(bytes).digest("hex");
  return {
    bytes,
    digest: `sha256:${hash}` as ArtifactDigest,
  };
}

describe("Backlot OTIO Directory (.otiod) Bundle Storage", () => {
  let testRootDir: string;
  let storeDir: string;
  let bundleRootDir: string;
  let store: TestArtifactStore;

  beforeEach(async () => {
    testRootDir = path.join(os.tmpdir(), `backlot-bundle-test-${randomUUID()}`);
    storeDir = path.join(testRootDir, "cas-store");
    bundleRootDir = path.join(testRootDir, "timelines");

    await fs.mkdir(testRootDir, { recursive: true });
    await fs.mkdir(storeDir, { recursive: true });
    await fs.mkdir(bundleRootDir, { recursive: true });

    store = new TestArtifactStore(storeDir);
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
  });

  function createSampleAssembly(mediaDigests: {
    shot1: ArtifactDigest;
    shot2: ArtifactDigest;
    narration: ArtifactDigest;
    music: ArtifactDigest;
  }): ResolvedAssembly {
    return {
      productionId: "prod/sample:2026",
      width: 1920,
      height: 1080,
      fps: 24,
      totalFrames: 120,
      seed: "deterministic-seed-42",
      timeline: {
        fps: 24,
        totalFrames: 120,
        shots: [
          {
            shotId: "shot-01" as ShotId,
            digest: mediaDigests.shot1,
            timelineStartFrame: 0,
            timelineEndFrame: 60,
            durationInFrames: 60,
            inFrame: 0,
            outFrame: 60,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
          {
            shotId: "shot-02" as ShotId,
            digest: mediaDigests.shot2,
            timelineStartFrame: 60,
            timelineEndFrame: 120,
            durationInFrames: 60,
            inFrame: 0,
            outFrame: 60,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
        ],
        transitions: [],
        narration: [
          {
            cueId: "cue-01",
            digest: mediaDigests.narration,
            startFrame: 10,
            durationInFrames: 40,
            endFrame: 50,
            sourceStartFrame: 0,
          },
        ],
      },
      media: [
        {
          digest: mediaDigests.shot1,
          mediaType: "video/mp4",
          relativePath: `media/${mediaDigests.shot1.replace("sha256:", "")}.mp4`,
          kind: "shot",
          shotId: "shot-01" as ShotId,
        },
        {
          digest: mediaDigests.shot2,
          mediaType: "video/mp4",
          relativePath: `media/${mediaDigests.shot2.replace("sha256:", "")}.mp4`,
          kind: "shot",
          shotId: "shot-02" as ShotId,
        },
        {
          digest: mediaDigests.narration,
          mediaType: "audio/mp4",
          relativePath: `media/${mediaDigests.narration.replace("sha256:", "")}.m4a`,
          kind: "narration",
          cueId: "cue-01",
        },
        {
          digest: mediaDigests.music,
          mediaType: "audio/mp4",
          relativePath: `media/${mediaDigests.music.replace("sha256:", "")}.m4a`,
          kind: "music",
        },
      ],
      shots: [
        {
          shotId: "shot-01" as ShotId,
          digest: mediaDigests.shot1,
          inFrame: 0,
          outFrame: 60,
          timelineStartFrame: 0,
          durationInFrames: 60,
          incomingDissolveFrames: 0,
          outgoingDissolveFrames: 0,
        },
        {
          shotId: "shot-02" as ShotId,
          digest: mediaDigests.shot2,
          inFrame: 0,
          outFrame: 60,
          timelineStartFrame: 60,
          durationInFrames: 60,
          incomingDissolveFrames: 0,
          outgoingDissolveFrames: 0,
        },
      ],
      narration: [
        {
          cueId: "cue-01",
          digest: mediaDigests.narration,
          startFrame: 10,
          durationFrames: 40,
          endFrame: 50,
          sourceStartFrame: 0,
        },
      ],
      music: {
        digest: mediaDigests.music,
        startFrame: 0,
        durationInFrames: 120,
        sourceStartFrame: 0,
        volume: 0.8,
        duckedVolume: 0.3,
      },
    };
  }

  describe("Path safety & naming", () => {
    it("keeps a hostile production id inside the timelines root", async () => {
      const shot1 = createSyntheticMedia("confinement-shot");
      await store.put(shot1.bytes, "video/mp4");
      const base = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });
      const timelinesRoot = path.join(testRootDir, ".backlot", "timelines");
      const previous = process.cwd();
      process.chdir(testRootDir);
      try {
        const slipped = await createTimelineBundle({
          assembly: { ...base, productionId: "prod/movie:2026..cut/../../outside" },
          store,
        });
        const rel = path.relative(timelinesRoot, slipped.directory);
        expect(rel.startsWith("..") || path.isAbsolute(rel)).toBe(false);
        expect(slipped.directory.startsWith(timelinesRoot + path.sep)).toBe(true);
        expect(await fs.stat(path.join(testRootDir, "outside")).catch(() => null)).toBeNull();

        await expect(
          createTimelineBundle({
            assembly: { ...base, productionId: "prod/movie:2026..cut/../../outside" },
            store,
          }),
        ).rejects.toThrow(/already exists/);
        expect(await fs.stat(slipped.directory).then((stat) => stat.isDirectory())).toBe(true);

        const dotted = await createTimelineBundle({
          assembly: { ...base, productionId: "../../outside" },
          store,
        });
        const dottedRel = path.relative(timelinesRoot, dotted.directory);
        expect(dottedRel.startsWith("..") || path.isAbsolute(dottedRel)).toBe(false);
        expect(dotted.directory.startsWith(timelinesRoot + path.sep)).toBe(true);
        expect(dotted.directory).not.toBe(slipped.directory);
      } finally {
        process.chdir(previous);
      }
    });

    it("formats standard bundle directory name from content digest", () => {
      const digest = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef" as ArtifactDigest;
      expect(bundleDirectoryName(digest)).toBe(
        "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef.otiod",
      );
    });

    it("resolves bundle directory path under bundle root", () => {
      const digest = "sha256:aabbccddeeff" as ArtifactDigest;
      const resolved = resolveBundleDirectory("/base/timelines/prod-1", digest);
      expect(resolved).toBe("/base/timelines/prod-1/aabbccddeeff.otiod");
    });

    it("assertSafeRelativePath accepts clean media relative paths", () => {
      expect(assertSafeRelativePath("media/01234567.mp4")).toBe("media/01234567.mp4");
      expect(assertSafeRelativePath("media/sub/asset.m4a", "")).toBe("media/sub/asset.m4a");
    });

    it("assertSafeRelativePath rejects absolute paths and traversals", () => {
      expect(() => assertSafeRelativePath("/media/shot.mp4")).toThrow(/Absolute path/);
      expect(() => assertSafeRelativePath("../outside.mp4")).toThrow(/Path traversal/);
      expect(() => assertSafeRelativePath("media/../../outside.mp4")).toThrow(/Path traversal/);
      expect(() => assertSafeRelativePath("C:\\media\\shot.mp4")).toThrow(/relative POSIX/);
      expect(() => assertSafeRelativePath("other/shot.mp4", "media")).toThrow(/must be inside "media\/"/);
      expect(() => assertSafeRelativePath("media/shot\0.mp4")).toThrow(/null byte/);
    });
  });

  describe("Bundle creation & atomic publication", () => {
    it("creates a self-contained .otiod bundle with content.otio and copied media", async () => {
      const shot1 = createSyntheticMedia("synthetic-shot-1-bytes");
      const shot2 = createSyntheticMedia("synthetic-shot-2-bytes");
      const narr = createSyntheticMedia("synthetic-narration-bytes");
      const music = createSyntheticMedia("synthetic-music-bytes");

      await store.put(shot1.bytes, "video/mp4");
      await store.put(shot2.bytes, "video/mp4");
      await store.put(narr.bytes, "audio/mp4");
      await store.put(music.bytes, "audio/mp4");

      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot2.digest,
        narration: narr.digest,
        music: music.digest,
      });

      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });

      expect(bundle.directory).toMatch(/\.otiod$/);
      expect(bundle.contentDigest.startsWith("sha256:")).toBe(true);

      // Verify content.otio exists
      const contentStat = await fs.stat(bundle.contentOtioPath);
      expect(contentStat.isFile()).toBe(true);

      // Verify media directory and constituents exist
      const mediaEntries = await fs.readdir(bundle.mediaDirectory);
      expect(mediaEntries.length).toBe(4);

      // Verify no temporary directories left behind
      const parentDir = path.dirname(bundle.directory);
      const parentEntries = await fs.readdir(parentDir);
      const tmpDirs = parentEntries.filter((e) => e.includes(".tmp-"));
      expect(tmpDirs.length).toBe(0);
    });

    it("deduplicates media constituents with identical digests", async () => {
      const sharedMedia = createSyntheticMedia("shared-video-asset");
      await store.put(sharedMedia.bytes, "video/mp4");

      const assembly = createSampleAssembly({
        shot1: sharedMedia.digest,
        shot2: sharedMedia.digest, // Identical media referenced by two distinct shots
        narration: sharedMedia.digest,
        music: sharedMedia.digest,
      });

      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });

      const mediaEntries = await fs.readdir(bundle.mediaDirectory);
      // Even though 4 constituents reference the media, only 1 file is written in media/
      expect(mediaEntries.length).toBe(1);
    });

    it("refuses implicit overwrite of existing destination bundle directory", async () => {
      const shot1 = createSyntheticMedia("unique-shot-bytes-1");
      await store.put(shot1.bytes, "video/mp4");

      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });

      const explicitDir = path.join(bundleRootDir, "test-explicit.otiod");

      await createTimelineBundle({
        assembly,
        store,
        bundleDirectory: explicitDir,
      });

      // Attempting to create again without overwrite should fail
      await expect(
        createTimelineBundle({
          assembly,
          store,
          bundleDirectory: explicitDir,
          overwrite: false,
        }),
      ).rejects.toThrow(/already exists/);

      // Creating with overwrite: true succeeds
      const replaced = await createTimelineBundle({
        assembly,
        store,
        bundleDirectory: explicitDir,
        overwrite: true,
      });
      expect(replaced.directory).toBe(explicitDir);
    });
  });

  describe("Relocation and offline independence", () => {
    it("relocated bundle works completely without the original CAS store", async () => {
      const shot1 = createSyntheticMedia("relocation-shot-1");
      const shot2 = createSyntheticMedia("relocation-shot-2");
      const narr = createSyntheticMedia("relocation-narr");
      const music = createSyntheticMedia("relocation-music");

      await store.put(shot1.bytes, "video/mp4");
      await store.put(shot2.bytes, "video/mp4");
      await store.put(narr.bytes, "audio/mp4");
      await store.put(music.bytes, "audio/mp4");

      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot2.digest,
        narration: narr.digest,
        music: music.digest,
      });

      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });

      // Physically obliterate the CAS store directory!
      await fs.rm(storeDir, { recursive: true, force: true });
      expect(await fs.stat(storeDir).catch(() => null)).toBeNull();

      // Relocate the bundle directory to an entirely different location
      const relocatedDir = path.join(testRootDir, "relocated-bundle.otiod");
      await fs.rename(bundle.directory, relocatedDir);

      // Opening the relocated bundle must succeed without original CAS
      const reopened = await openTimelineBundle(relocatedDir, { verifyDigests: true });
      expect(reopened.contentDigest).toBe(bundle.contentDigest);
      expect(reopened.media.length).toBe(4);
      expect(reopened.assembly.productionId).toBe(assembly.productionId);

      // Verification succeeds
      const verification = await verifyTimelineBundle(relocatedDir);
      expect(verification.valid).toBe(true);
      expect(verification.errors.length).toBe(0);
    });
  });

  describe("Integrity verification & corruption rejection", () => {
    it("rejects corrupted constituent media in source store during bundle creation", async () => {
      const shot1 = createSyntheticMedia("uncorrupted-source");
      await store.put(shot1.bytes, "video/mp4");

      // Corrupt the byte content in store
      await store.corrupt(shot1.digest, new Uint8Array([9, 9, 9, 9]));

      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });

      await expect(
        createTimelineBundle({
          assembly,
          store,
          bundleRoot: bundleRootDir,
        }),
      ).rejects.toThrow(/corrupt|verification/i);
    });

    it("rejects bundle with corrupted media file on disk", async () => {
      const shot1 = createSyntheticMedia("media-to-corrupt");
      await store.put(shot1.bytes, "video/mp4");

      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });

      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });

      // Tamper with the media file in the bundle
      const mediaFiles = await fs.readdir(bundle.mediaDirectory);
      const mediaFileName = mediaFiles[0];
      if (mediaFileName === undefined) throw new Error("bundle media directory was empty");
      const targetMediaFile = path.join(bundle.mediaDirectory, mediaFileName);
      await fs.writeFile(targetMediaFile, "corrupted-payload-after-publication");

      // openTimelineBundle with verifyDigests: true throws
      await expect(
        openTimelineBundle(bundle.directory, { verifyDigests: true }),
      ).rejects.toThrow(/corruption/i);

      // verifyTimelineBundle reports invalid with specific error
      const report = await verifyTimelineBundle(bundle.directory);
      expect(report.valid).toBe(false);
      expect(report.errors.some((e) => e.includes("corruption"))).toBe(true);
    });

    it("rejects bundle with missing content.otio", async () => {
      const invalidDir = path.join(testRootDir, "empty.otiod");
      await fs.mkdir(invalidDir, { recursive: true });
      await expect(openTimelineBundle(invalidDir)).rejects.toThrow(/missing content\.otio/);

      const report = await verifyTimelineBundle(invalidDir);
      expect(report.valid).toBe(false);
      expect(report.errors.some((e) => e.includes("missing content.otio"))).toBe(true);
    });

    it("rejects symlink media even when the target bytes match the digest", async () => {
      const shot1 = createSyntheticMedia("symlink-media-bytes");
      await store.put(shot1.bytes, "video/mp4");
      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });
      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });
      const mediaNames = await fs.readdir(bundle.mediaDirectory);
      const mediaName = mediaNames[0];
      if (mediaName === undefined) throw new Error("bundle media directory was empty");
      const mediaPath = path.join(bundle.mediaDirectory, mediaName);
      const outside = path.join(testRootDir, "outside-media.bin");
      await fs.copyFile(mediaPath, outside);
      await fs.rm(mediaPath);
      await fs.symlink(outside, mediaPath);

      await expect(openTimelineBundle(bundle.directory)).rejects.toThrow(/symlink/i);
      const report = await verifyTimelineBundle(bundle.directory);
      expect(report.valid).toBe(false);
    });

    it("rejects a symlink content.otio", async () => {
      const shot1 = createSyntheticMedia("symlink-content-bytes");
      await store.put(shot1.bytes, "video/mp4");
      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });
      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });
      const outside = path.join(testRootDir, "outside-content.otio");
      await fs.copyFile(bundle.contentOtioPath, outside);
      await fs.rm(bundle.contentOtioPath);
      await fs.symlink(outside, bundle.contentOtioPath);

      await expect(openTimelineBundle(bundle.directory)).rejects.toThrow(/symlink/i);
    });

    it("rejects a symlink bundle directory", async () => {
      const shot1 = createSyntheticMedia("symlink-dir-bytes");
      await store.put(shot1.bytes, "video/mp4");
      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });
      const bundle = await createTimelineBundle({
        assembly,
        store,
        bundleRoot: bundleRootDir,
      });
      const link = path.join(testRootDir, "linked.otiod");
      await fs.symlink(bundle.directory, link);

      await expect(openTimelineBundle(link)).rejects.toThrow(/symlink/i);
    });

    it("does not publish a bundle when constituent media is missing", async () => {
      const shot1 = createSyntheticMedia("never-stored");
      const assembly = createSampleAssembly({
        shot1: shot1.digest,
        shot2: shot1.digest,
        narration: shot1.digest,
        music: shot1.digest,
      });
      const dest = path.join(bundleRootDir, "missing-media.otiod");

      await expect(
        createTimelineBundle({
          assembly,
          store,
          bundleDirectory: dest,
        }),
      ).rejects.toThrow(/Missing constituent|does not exist/i);

      expect(await fs.stat(dest).catch(() => null)).toBeNull();
      const leftovers = (await fs.readdir(bundleRootDir)).filter((name) => name.includes(".tmp-"));
      expect(leftovers).toEqual([]);
    });
  });
});