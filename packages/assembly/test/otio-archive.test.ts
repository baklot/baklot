import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import yazl from "yazl";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import {
  DETERMINISTIC_FILE_MODE,
  DETERMINISTIC_ZIP_DATE,
  OTIOZ_VERSION_BYTES,
  OTIOZ_VERSION_STRING,
  packTimelineArchive,
  readArchiveVersion,
  unpackTimelineArchive,
  verifyTimelineArchive,
} from "../src/otio/archive.ts";
import { createTimelineBundle, openTimelineBundle } from "../src/otio/bundle.ts";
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

describe("Backlot OTIO Zip (.otioz) Archive Packaging & Extraction", () => {
  let testRootDir: string;
  let storeDir: string;
  let bundleRootDir: string;
  let store: TestArtifactStore;

  beforeEach(async () => {
    testRootDir = path.join(os.tmpdir(), `backlot-archive-test-${randomUUID()}`);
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
    narration: ArtifactDigest;
  }): ResolvedAssembly {
    return {
      productionId: "prod/archive-test",
      width: 1920,
      height: 1080,
      fps: 24,
      totalFrames: 60,
      seed: "archive-seed-99",
      timeline: {
        fps: 24,
        totalFrames: 60,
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
        ],
        transitions: [],
        narration: [
          {
            cueId: "cue-01",
            digest: mediaDigests.narration,
            startFrame: 0,
            durationInFrames: 60,
            endFrame: 60,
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
          digest: mediaDigests.narration,
          mediaType: "audio/mp4",
          relativePath: `media/${mediaDigests.narration.replace("sha256:", "")}.m4a`,
          kind: "narration",
          cueId: "cue-01",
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
      ],
      narration: [
        {
          cueId: "cue-01",
          digest: mediaDigests.narration,
          startFrame: 0,
          durationFrames: 60,
          endFrame: 60,
          sourceStartFrame: 0,
        },
      ],
    };
  }

  async function createTestBundle() {
    const shot1 = createSyntheticMedia("sample-video-stream-payload");
    const narr = createSyntheticMedia("sample-audio-narration-payload");

    await store.put(shot1.bytes, "video/mp4");
    await store.put(narr.bytes, "audio/mp4");

    const assembly = createSampleAssembly({
      shot1: shot1.digest,
      narration: narr.digest,
    });

    return createTimelineBundle({
      assembly,
      store,
      bundleRoot: bundleRootDir,
    });
  }

  describe("Deterministic packaging & standard layout", () => {
    it("packs bundle into valid .otioz archive with uncompressed media and exact version.txt", async () => {
      const bundle = await createTestBundle();

      const outArchivePath = path.join(testRootDir, "output.otioz");
      const packResult = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: outArchivePath,
        store,
      });

      expect(packResult.archivePath).toBe(outArchivePath);
      expect(packResult.archiveDigest.startsWith("sha256:")).toBe(true);
      expect(packResult.contentDigest).toBe(bundle.contentDigest);
      expect(packResult.storedArtifact).toBeDefined();

      // Read version string
      const versionStr = await readArchiveVersion(outArchivePath);
      expect(versionStr).toBe("1.0.0");
      expect(Buffer.from(versionStr, "utf8").equals(OTIOZ_VERSION_BYTES)).toBe(true);

      // Verify archive structure
      const report = await verifyTimelineArchive(outArchivePath);
      expect(report.valid).toBe(true);
      expect(report.version).toBe("1.0.0");
      expect(report.contentDigest).toBe(bundle.contentDigest);
      expect(report.mediaCount).toBe(2);
      expect(report.errors.length).toBe(0);
    });

    it("produces byte-for-byte deterministic archives across separate runs", async () => {
      const bundle = await createTestBundle();

      const archive1 = path.join(testRootDir, "pack-run-1.otioz");
      const archive2 = path.join(testRootDir, "pack-run-2.otioz");

      const res1 = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archive1,
      });

      const res2 = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archive2,
      });

      // Digest and bytes must match exactly
      expect(res1.archiveDigest).toBe(res2.archiveDigest);
      expect(res1.totalBytes).toBe(res2.totalBytes);

      const bytes1 = await fs.readFile(archive1);
      const bytes2 = await fs.readFile(archive2);
      expect(Buffer.compare(bytes1, bytes2)).toBe(0);
    });

    it("refuses implicit overwrite of existing archive file", async () => {
      const bundle = await createTestBundle();
      const archivePath = path.join(testRootDir, "refuse-overwrite.otioz");

      await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
      });

      // Second pack without overwrite throws
      await expect(
        packTimelineArchive({
          bundleDirectory: bundle.directory,
          outputArchiveFilePath: archivePath,
          overwrite: false,
        }),
      ).rejects.toThrow(/already exists/);

      // Overwrite: true replaces cleanly
      const replaced = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
        overwrite: true,
      });
      expect(replaced.archivePath).toBe(archivePath);
    });

    it("refuses reuse when content and version are intact but media is corrupt or missing", async () => {
      const bundle = await createTestBundle();
      const content = await fs.readFile(bundle.contentOtioPath);
      const mediaNames = await fs.readdir(bundle.mediaDirectory);
      const kept = mediaNames[0];
      const dropped = mediaNames[1];
      if (kept === undefined || dropped === undefined) {
        throw new Error("expected two referenced media members");
      }
      const keptBytes = await fs.readFile(path.join(bundle.mediaDirectory, kept));

      async function writeMembers(
        targetPath: string,
        entries: Array<{ path: string; content: Buffer }>,
      ): Promise<void> {
        const zip = new yazl.ZipFile();
        const writeStream = createWriteStream(targetPath);
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        writeStream.on("finish", () => resolve());
        writeStream.on("error", (err) => reject(err));
        zip.outputStream.on("error", (err) => reject(err));
        zip.outputStream.pipe(writeStream);
        for (const entry of entries) {
          zip.addBuffer(entry.content, entry.path, {
            mtime: DETERMINISTIC_ZIP_DATE,
            mode: DETERMINISTIC_FILE_MODE,
            compress: false,
            forceZip64Format: true,
          });
        }
        zip.end({ forceZip64Format: true, comment: "" });
        await promise;
      }

      const corruptPath = path.join(testRootDir, "reuse-corrupt.otioz");
      await writeMembers(corruptPath, [
        { path: "version.txt", content: OTIOZ_VERSION_BYTES },
        { path: "content.otio", content },
        { path: `media/${kept}`, content: Buffer.from("corrupt-media-bytes") },
        { path: `media/${dropped}`, content: keptBytes },
      ]);
      const corrupt = await verifyTimelineArchive(corruptPath);
      expect(corrupt.valid).toBe(false);
      expect(corrupt.version).toBe("1.0.0");
      expect(corrupt.contentDigest).toBe(bundle.contentDigest);
      expect(corrupt.errors.some((error) => error.includes("hash corruption"))).toBe(true);
      expect(corrupt.valid && corrupt.contentDigest === bundle.contentDigest).toBe(false);

      const missingPath = path.join(testRootDir, "reuse-missing.otioz");
      await writeMembers(missingPath, [
        { path: "version.txt", content: OTIOZ_VERSION_BYTES },
        { path: "content.otio", content },
        { path: `media/${kept}`, content: keptBytes },
      ]);
      const missing = await verifyTimelineArchive(missingPath);
      expect(missing.valid).toBe(false);
      expect(missing.version).toBe("1.0.0");
      expect(missing.contentDigest).toBe(bundle.contentDigest);
      expect(missing.errors.some((error) => error.includes("missing referenced media"))).toBe(true);
      expect(missing.valid && missing.contentDigest === bundle.contentDigest).toBe(false);
    });
  });

  describe("Safe extraction & unpacking", () => {
    it("safely unpacks an .otioz archive into a functional .otiod bundle", async () => {
      const bundle = await createTestBundle();
      const archivePath = path.join(testRootDir, "cut.otioz");

      const packResult = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
      });

      const destinationDir = path.join(testRootDir, "extracted-cut.otiod");
      const unpackResult = await unpackTimelineArchive({
        archivePath,
        destinationDirectory: destinationDir,
        verifyDigests: true,
      });

      expect(unpackResult.bundle.directory).toBe(destinationDir);
      expect(unpackResult.contentDigest).toBe(bundle.contentDigest);
      expect(unpackResult.archiveDigest).toBe(packResult.archiveDigest);
      expect(unpackResult.bundle.media.length).toBe(2);

      // Extracted files exist and match
      const contentOtio = await fs.readFile(path.join(destinationDir, "content.otio"), "utf8");
      expect(contentOtio).toContain("Timeline.1");
    });

    it("unpacks directly from ArtifactStore using archiveDigest", async () => {
      const bundle = await createTestBundle();
      const archivePath = path.join(testRootDir, "stored-cut.otioz");

      const packResult = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
        store,
      });

      const destinationDir = path.join(testRootDir, "from-store.otiod");
      const unpackResult = await unpackTimelineArchive({
        archiveDigest: packResult.archiveDigest,
        store,
        destinationDirectory: destinationDir,
      });

      expect(unpackResult.bundle.contentDigest).toBe(bundle.contentDigest);
      expect(unpackResult.bundle.media.length).toBe(2);
    });

    it("refuses implicit overwrite of existing destination bundle directory", async () => {
      const bundle = await createTestBundle();
      const archivePath = path.join(testRootDir, "overwrite-test.otioz");

      await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
      });

      const destinationDir = path.join(testRootDir, "dest-exists.otiod");
      await fs.mkdir(destinationDir, { recursive: true });

      await expect(
        unpackTimelineArchive({
          archivePath,
          destinationDirectory: destinationDir,
          overwrite: false,
        }),
      ).rejects.toThrow(/already exists/);
    });
  });

  describe("Security gates & malicious archive rejection", () => {
    async function craftCustomZip(
      targetPath: string,
      entries: Array<{ path: string; content: Buffer | string; compress?: boolean; mode?: number }>,
    ): Promise<void> {
      const zip = new yazl.ZipFile();
      const writeStream = createWriteStream(targetPath);

      const { promise, resolve, reject } = Promise.withResolvers<void>();
      writeStream.on("finish", () => resolve());
      writeStream.on("error", (err) => reject(err));
      zip.outputStream.on("error", (err) => reject(err));
      zip.outputStream.pipe(writeStream);

      for (const entry of entries) {
        const buf = typeof entry.content === "string" ? Buffer.from(entry.content, "utf8") : entry.content;
        zip.addBuffer(buf, entry.path, {
          mtime: DETERMINISTIC_ZIP_DATE,
          mode: entry.mode ?? DETERMINISTIC_FILE_MODE,
          compress: entry.compress ?? false,
          forceZip64Format: true,
        });
      }

      zip.end({ forceZip64Format: true, comment: "" });
      await promise;
    }
    function mutateHeaderFilename(
      bytes: Buffer,
      placeholder: string,
      malicious: string,
    ): { local: number; central: number } {
      const needle = Buffer.from(placeholder, "utf8");
      const replacement = Buffer.from(malicious, "utf8");
      if (needle.length !== replacement.length) {
        throw new Error("placeholder and malicious filename must be the same byte length");
      }
      let local = 0;
      let central = 0;
      let offset = 0;
      while (offset <= bytes.length - needle.length) {
        const found = bytes.indexOf(needle, offset);
        if (found < 0) break;
        const localHeader = found >= 30 && bytes.readUInt32LE(found - 30) === 0x04034b50;
        const localNameLen = localHeader ? bytes.readUInt16LE(found - 4) : -1;
        const centralHeader = found >= 46 && bytes.readUInt32LE(found - 46) === 0x02014b50;
        const centralNameLen = centralHeader ? bytes.readUInt16LE(found - 18) : -1;
        if (localHeader && localNameLen === needle.length) {
          replacement.copy(bytes, found);
          local += 1;
        } else if (centralHeader && centralNameLen === needle.length) {
          replacement.copy(bytes, found);
          central += 1;
        }
        offset = found + 1;
      }
      return { local, central };
    }

    async function craftArchiveWithMaliciousName(
      targetPath: string,
      placeholder: string,
      malicious: string,
    ): Promise<void> {
      await craftCustomZip(targetPath, [
        { path: "version.txt", content: "1.0.0" },
        { path: "content.otio", content: '{"OTIO_SCHEMA":"Timeline.1"}' },
        { path: placeholder, content: "evil-payload" },
      ]);
      const bytes = await fs.readFile(targetPath);
      const mutated = mutateHeaderFilename(bytes, placeholder, malicious);
      expect(mutated.local).toBe(1);
      expect(mutated.central).toBe(1);
      expect(bytes.includes(Buffer.from(placeholder, "utf8"))).toBe(false);
      expect(bytes.includes(Buffer.from(malicious, "utf8"))).toBe(true);
      await fs.writeFile(targetPath, bytes);
    }

    it("rejects archives with directory traversal paths (zip slip)", async () => {
      const maliciousZip = path.join(testRootDir, "traversal.otioz");
      const placeholder = "aa/outside.txt";
      const malicious = "../outside.txt";
      await craftArchiveWithMaliciousName(maliciousZip, placeholder, malicious);

      const destDir = path.join(testRootDir, "should-not-exist.otiod");
      const escaped = path.join(testRootDir, "outside.txt");

      await expect(
        unpackTimelineArchive({
          archivePath: maliciousZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/Malicious archive path|invalid relative path/i);

      expect(await fs.stat(destDir).catch(() => null)).toBeNull();
      expect(await fs.stat(escaped).catch(() => null)).toBeNull();
    });

    it("rejects archives with absolute entry paths", async () => {
      const maliciousZip = path.join(testRootDir, "absolute.otioz");
      const placeholder = "Aetc/evil.txt";
      const malicious = "/etc/evil.txt";
      await craftArchiveWithMaliciousName(maliciousZip, placeholder, malicious);

      const destDir = path.join(testRootDir, "should-not-exist-abs.otiod");

      await expect(
        unpackTimelineArchive({
          archivePath: maliciousZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/Malicious archive path|absolute path/i);

      expect(await fs.stat(destDir).catch(() => null)).toBeNull();
    });

    it("rejects archives with duplicate entries", async () => {
      const duplicateZip = path.join(testRootDir, "duplicate.otioz");
      await craftCustomZip(duplicateZip, [
        { path: "version.txt", content: "1.0.0" },
        { path: "content.otio", content: '{"OTIO_SCHEMA":"Timeline.1"}' },
        { path: "content.otio", content: '{"OTIO_SCHEMA":"Timeline.1"}' }, // Duplicate!
      ]);

      const destDir = path.join(testRootDir, "should-not-exist-dup.otiod");

      await expect(
        unpackTimelineArchive({
          archivePath: duplicateZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/Duplicate entry/i);
    });

    it("rejects archives with trailing newline in version.txt", async () => {
      const badVersionZip = path.join(testRootDir, "bad-version-newline.otioz");
      await craftCustomZip(badVersionZip, [
        { path: "version.txt", content: "1.0.0\n" }, // Trailing newline is invalid per spec!
        { path: "content.otio", content: '{"OTIO_SCHEMA":"Timeline.1"}' },
      ]);

      const destDir = path.join(testRootDir, "should-not-exist-ver.otiod");

      await expect(
        unpackTimelineArchive({
          archivePath: badVersionZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/Invalid version\.txt.*expected exact bytes "1\.0\.0" without newline/i);

      const report = await verifyTimelineArchive(badVersionZip);
      expect(report.valid).toBe(false);
      expect(report.errors.some((e) => e.includes("exact bytes 1.0.0"))).toBe(true);
    });

    it("rejects archives missing version.txt", async () => {
      const missingVersionZip = path.join(testRootDir, "missing-version.otioz");
      await craftCustomZip(missingVersionZip, [
        { path: "content.otio", content: '{"OTIO_SCHEMA":"Timeline.1"}' },
      ]);

      const destDir = path.join(testRootDir, "should-not-exist-missing-ver.otiod");

      await expect(
        unpackTimelineArchive({
          archivePath: missingVersionZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/missing version\.txt/i);
    });

    it("rejects archives missing content.otio", async () => {
      const missingContentZip = path.join(testRootDir, "missing-content.otioz");
      await craftCustomZip(missingContentZip, [
        { path: "version.txt", content: "1.0.0" },
      ]);

      const destDir = path.join(testRootDir, "should-not-exist-missing-content.otiod");

      await expect(
        unpackTimelineArchive({
          archivePath: missingContentZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/missing content\.otio/i);
      expect(await fs.stat(destDir).catch(() => null)).toBeNull();
    });

    it("rejects a symlink archive entry and leaves no destination", async () => {
      const maliciousZip = path.join(testRootDir, "symlink-entry.otioz");
      await craftCustomZip(maliciousZip, [
        { path: "version.txt", content: "1.0.0" },
        { path: "content.otio", content: '{"OTIO_SCHEMA":"Timeline.1"}' },
        { path: "media/link.mp4", content: "outside", mode: 0o120777 },
      ]);
      const destDir = path.join(testRootDir, "symlink-entry.otiod");
      await expect(
        unpackTimelineArchive({
          archivePath: maliciousZip,
          destinationDirectory: destDir,
        }),
      ).rejects.toThrow(/symlink/i);
      expect(await fs.stat(destDir).catch(() => null)).toBeNull();
    });

    it("does not replace an existing destination when extracted media is corrupt", async () => {
      const bundle = await createTestBundle();
      const content = await fs.readFile(bundle.contentOtioPath);
      const mediaNames = await fs.readdir(bundle.mediaDirectory);
      const badZip = path.join(testRootDir, "corrupt-media.otioz");
      await craftCustomZip(badZip, [
        { path: "version.txt", content: "1.0.0" },
        { path: "content.otio", content },
        ...mediaNames.map((name) => ({ path: `media/${name}`, content: Buffer.from("wrong-bytes") })),
      ]);
      const destDir = path.join(testRootDir, "corrupt-unpack.otiod");
      await fs.mkdir(destDir);
      await fs.writeFile(path.join(destDir, "marker.txt"), "keep-me");

      await expect(
        unpackTimelineArchive({
          archivePath: badZip,
          destinationDirectory: destDir,
          overwrite: true,
        }),
      ).rejects.toThrow(/corruption/i);

      expect(await fs.readFile(path.join(destDir, "marker.txt"), "utf8")).toBe("keep-me");
      const leftovers = (await fs.readdir(testRootDir)).filter(
        (name) => name.includes(".tmp-") || name.includes(".bak-"),
      );
      expect(leftovers).toEqual([]);
    });
  });

  describe("Pack rejects incomplete bundles and relocates cleanly", () => {
    it("does not write an archive when referenced media is missing", async () => {
      const bundle = await createTestBundle();
      const mediaNames = await fs.readdir(bundle.mediaDirectory);
      const mediaName = mediaNames[0];
      if (mediaName === undefined) throw new Error("bundle media directory was empty");
      await fs.rm(path.join(bundle.mediaDirectory, mediaName));
      const out = path.join(testRootDir, "missing-media.otioz");

      await expect(
        packTimelineArchive({
          bundleDirectory: bundle.directory,
          outputArchiveFilePath: out,
        }),
      ).rejects.toThrow(/missing/i);
      expect(await fs.stat(out).catch(() => null)).toBeNull();
    });

    it("does not write an archive when referenced media is corrupt", async () => {
      const bundle = await createTestBundle();
      const mediaNames = await fs.readdir(bundle.mediaDirectory);
      const mediaName = mediaNames[0];
      if (mediaName === undefined) throw new Error("bundle media directory was empty");
      await fs.writeFile(path.join(bundle.mediaDirectory, mediaName), "corrupt");
      const out = path.join(testRootDir, "corrupt-media-pack.otioz");

      await expect(
        packTimelineArchive({
          bundleDirectory: bundle.directory,
          outputArchiveFilePath: out,
        }),
      ).rejects.toThrow(/corruption/i);
      expect(await fs.stat(out).catch(() => null)).toBeNull();
    });

    it("does not write an archive when referenced media is a symlink", async () => {
      const bundle = await createTestBundle();
      const mediaNames = await fs.readdir(bundle.mediaDirectory);
      const mediaName = mediaNames[0];
      if (mediaName === undefined) throw new Error("bundle media directory was empty");
      const mediaPath = path.join(bundle.mediaDirectory, mediaName);
      const outside = path.join(testRootDir, "outside-pack.bin");
      await fs.copyFile(mediaPath, outside);
      await fs.rm(mediaPath);
      await fs.symlink(outside, mediaPath);
      const out = path.join(testRootDir, "symlink-pack.otioz");

      await expect(
        packTimelineArchive({
          bundleDirectory: bundle.directory,
          outputArchiveFilePath: out,
        }),
      ).rejects.toThrow(/symlink/i);
      expect(await fs.stat(out).catch(() => null)).toBeNull();
    });

    it("omits unreferenced media files from the archive", async () => {
      const bundle = await createTestBundle();
      await fs.writeFile(path.join(bundle.mediaDirectory, "not-referenced.txt"), "extra");
      const archivePath = path.join(testRootDir, "canonical.otioz");
      await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
      });
      const dest = path.join(testRootDir, "canonical.otiod");
      await unpackTimelineArchive({
        archivePath,
        destinationDirectory: dest,
      });
      const names = await fs.readdir(path.join(dest, "media"));
      expect(names).not.toContain("not-referenced.txt");
      expect(names.length).toBe(2);
    });

    it("does not publish an archive when the store rejects the digest", async () => {
      const bundle = await createTestBundle();
      const lying = {
        put: (source: Uint8Array | string, mediaType: string) => store.put(source, mediaType),
        get: (digest: ArtifactDigest) => store.get(digest),
        verify: async () => false,
      };
      const out = path.join(testRootDir, "unverified-store.otioz");

      await expect(
        packTimelineArchive({
          bundleDirectory: bundle.directory,
          outputArchiveFilePath: out,
          store: lying,
        }),
      ).rejects.toThrow(/verification failed/i);
      expect(await fs.stat(out).catch(() => null)).toBeNull();
    });

    it("opens a relocated unpacked bundle after the archive and original bundle are gone", async () => {
      const bundle = await createTestBundle();
      const archivePath = path.join(testRootDir, "reloc.otioz");
      const packed = await packTimelineArchive({
        bundleDirectory: bundle.directory,
        outputArchiveFilePath: archivePath,
      });
      const extracted = path.join(testRootDir, "extracted-reloc.otiod");
      await unpackTimelineArchive({
        archivePath,
        destinationDirectory: extracted,
      });
      await fs.rm(bundle.directory, { recursive: true, force: true });
      await fs.rm(archivePath);
      const moved = path.join(testRootDir, "moved-reloc.otiod");
      await fs.rename(extracted, moved);

      const opened = await openTimelineBundle(moved);
      expect(opened.contentDigest).toBe(packed.contentDigest);
      expect(opened.media.length).toBe(2);
    });
  });
});
