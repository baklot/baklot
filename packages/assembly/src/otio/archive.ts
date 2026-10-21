/**
 * Backlot OpenTimelineIO Zip (.otioz) Archive Packaging and Safe Extraction.
 *
 * Implements standard, deterministic, streaming ZIP64 archive packaging:
 * - content.otio (at zip root)
 * - version.txt (at zip root, EXACT bytes "1.0.0" without newline)
 * - media/<full-sha256>.<media-type extension> (stored uncompressed for direct streaming/seeking)
 *
 * Features:
 * - Deterministic file ordering, timestamps, and permissions for reproducible archive digests.
 * - Yazl streaming ZIP64 writer with uncompressed media members.
 * - Yauzl streaming reader with strict path-traversal, symlink, and duplicate-entry rejection.
 * - Atomic extraction via temporary staging directory; no implicit overwrite.
 * - Integration with Backlot ArtifactStore for content-addressed archive persistence.
 */

import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import { Readable } from "node:stream";
import yazl from "yazl";
import yauzl from "yauzl";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import {
 assertSafeRelativePath,
 computeFileSha256,
 openTimelineBundle,
 publishDirectoryAtomically,
 type TimelineBundle,
 type TimelineBundleReference,
} from "./bundle.ts";
import { deserializeOtio, extractMediaReferences } from "./convert.ts";

async function removeIfPresent(targetPath: string): Promise<void> {
 try {
  await fs.promises.rm(targetPath, { force: true, recursive: true });
 } catch {
  // Ignore cleanup error so the original failure remains.
 }
}

/** Exact version bytes specified by OpenTimelineIO OTIOZ standard (no newline) */
export const OTIOZ_VERSION_STRING = "1.0.0";
export const OTIOZ_VERSION_BYTES: Buffer = Buffer.from("1.0.0", "utf8");

/** Fixed timestamp for reproducible/deterministic zip archives (DOS epoch: 1980-01-01 00:00:00 UTC) */
export const DETERMINISTIC_ZIP_DATE = new Date("1980-01-01T00:00:00.000Z");

/** Fixed POSIX permissions for regular files: rw-r--r-- (0o100644) */
export const DETERMINISTIC_FILE_MODE = 0o100644;

/**
 * Options for packing an .otiod bundle directory into an .otioz archive file.
 */
export interface PackTimelineArchiveOptions {
 /** Source .otiod bundle directory containing content.otio and media/ */
 readonly bundleDirectory: string;
 /** Destination .otioz archive file path. Defaults to <bundleDirectory>.otioz or <basename>.otioz */
 readonly outputArchiveFilePath?: string | undefined;
 /** Permit overwriting existing archive file. Default: false */
 readonly overwrite?: boolean | undefined;
 /** Optional ArtifactStore to persist the generated archive as application/zip */
 readonly store?: ArtifactStore | undefined;
}

/**
 * Result of packing an .otioz archive.
 */
export interface PackTimelineArchiveResult {
 readonly archivePath: string;
 readonly archiveDigest: ArtifactDigest;
 readonly contentDigest: ArtifactDigest;
 readonly totalBytes: number;
 readonly storedArtifact?: StoredArtifact | undefined;
 toReference(directory?: string): TimelineBundleReference;
}

/**
 * Options for extracting an .otioz archive into a local .otiod bundle directory.
 */
export interface UnpackTimelineArchiveOptions {
 /** Path to the .otioz archive file on disk */
 readonly archivePath?: string | undefined;
 /** Archive digest in ArtifactStore (when extracting from CAS) */
 readonly archiveDigest?: ArtifactDigest | undefined;
 /** ArtifactStore instance (required when unpacking by archiveDigest) */
 readonly store?: ArtifactStore | undefined;
 /** Destination directory for the extracted .otiod bundle */
 readonly destinationDirectory: string;
 /** Permit overwriting existing destination bundle directory. Default: false */
 readonly overwrite?: boolean | undefined;
 /** If true, verifies sha256 digests of extracted content.otio and media constituents. Default: true */
 readonly verifyDigests?: boolean | undefined;
}

/**
 * Result of unpacking an .otioz archive.
 */
export interface UnpackTimelineArchiveResult {
 readonly bundle: TimelineBundle;
 readonly archiveDigest: ArtifactDigest;
 readonly contentDigest: ArtifactDigest;
 toReference(): TimelineBundleReference;
}

/**
 * Result of inspecting and verifying an .otioz archive without unpacking.
 */
export interface ArchiveVerificationResult {
 readonly valid: boolean;
 readonly version: string | null;
 readonly archiveDigest: ArtifactDigest;
 readonly contentDigest: ArtifactDigest | null;
 readonly mediaCount: number;
 readonly errors: readonly string[];
}

interface ArchiveEntryPlan {
 readonly metadataPath: string;
 readonly realPath?: string;
 readonly buffer?: Buffer;
 readonly compress: boolean;
}

/**
 * Pack an .otiod bundle directory into a standard, deterministic .otioz ZIP archive.
 */
export async function packTimelineArchive(
 options: PackTimelineArchiveOptions,
): Promise<PackTimelineArchiveResult> {
 const bundle = await openTimelineBundle(options.bundleDirectory, { verifyDigests: true });
 const bundleDir = bundle.directory;
 const contentOtioPath = bundle.contentOtioPath;
 const contentDigest = bundle.contentDigest;

 // Determine output path
 let targetArchivePath: string;
 if (options.outputArchiveFilePath) {
  targetArchivePath = path.resolve(options.outputArchiveFilePath);
 } else {
  // If bundle is named <hash>.otiod, replace .otiod with .otioz
  if (bundleDir.endsWith(".otiod")) {
   targetArchivePath = `${bundleDir.slice(0, -6)}.otioz`;
  } else {
   targetArchivePath = `${bundleDir}.otioz`;
  }
 }

 // Refuse implicit overwrite
 if (fs.existsSync(targetArchivePath) && !options.overwrite) {
  throw new Error(
   `Archive file already exists: ${targetArchivePath} (no implicit overwrite; pass overwrite: true to replace)`,
  );
 }

 // Archive only media the opened bundle references. Extra directory entries are not members.
 const plans: ArchiveEntryPlan[] = [
  {
   metadataPath: "content.otio",
   realPath: contentOtioPath,
   compress: true,
  },
  {
   metadataPath: "version.txt",
   buffer: OTIOZ_VERSION_BYTES,
   compress: false, // exact bytes 1.0.0
  },
 ];

 const packedMedia = new Set<string>();
 for (const item of bundle.media) {
  if (packedMedia.has(item.relativePath)) continue;
  packedMedia.add(item.relativePath);
  const relPath = assertSafeRelativePath(item.relativePath, "media");
  plans.push({
   metadataPath: relPath,
   realPath: path.join(bundleDir, relPath),
   compress: false, // media members stored uncompressed
  });
 }

 // Sort deterministically by metadataPath in ASCII order
 plans.sort((a, b) => a.metadataPath.localeCompare(b.metadataPath, "en", { numeric: false }));

 // Prepare atomic writing to a temporary file
 await fs.promises.mkdir(path.dirname(targetArchivePath), { recursive: true });
 const tempArchivePath = `${targetArchivePath}.tmp-${randomUUID()}`;

 const zipfile = new yazl.ZipFile();
 const writeStream = fs.createWriteStream(tempArchivePath);
 const hasher = createHash("sha256");
 let totalBytes = 0;
 zipfile.outputStream.on("data", (chunk: Buffer) => {
  hasher.update(chunk);
  totalBytes += chunk.length;
 });
 let settled = false;
 const { promise: zipPromise, resolve: resolveZip, reject: rejectZip } =
  Promise.withResolvers<void>();

 function fail(err: unknown): void {
  if (settled) return;
  settled = true;
  rejectZip(err instanceof Error ? err : new Error(String(err)));
 }

 zipfile.on("error", fail);
 zipfile.outputStream.on("error", fail);
 writeStream.on("error", fail);
 writeStream.on("finish", () => {
  if (settled) return;
  settled = true;
  resolveZip();
 });
 zipfile.outputStream.pipe(writeStream);

 try {
  for (const plan of plans) {
   const entryOptions = {
    mtime: DETERMINISTIC_ZIP_DATE,
    mode: DETERMINISTIC_FILE_MODE,
    compress: plan.compress,
    forceZip64Format: true,
   };

   if (plan.buffer) {
    zipfile.addBuffer(plan.buffer, plan.metadataPath, entryOptions);
   } else if (plan.realPath) {
    zipfile.addFile(plan.realPath, plan.metadataPath, entryOptions);
   }
  }

  zipfile.end({ forceZip64Format: true, comment: "" });
  await zipPromise;

  const archiveRawHash = hasher.digest("hex");
  const archiveDigest = `sha256:${archiveRawHash}` as ArtifactDigest;
  const persistedHash = await computeFileSha256(tempArchivePath);
  if (persistedHash !== archiveRawHash) {
   throw new Error(
    `Packed archive digest mismatch: streamed sha256:${archiveRawHash}, file sha256:${persistedHash}`,
   );
  }

  let storedArtifact: StoredArtifact | undefined;
  if (options.store) {
   storedArtifact = await options.store.put(tempArchivePath, "application/zip");
   if (storedArtifact.digest !== archiveDigest) {
    throw new Error(
     `Archive store returned digest ${storedArtifact.digest}, expected ${archiveDigest}`,
    );
   }
   const fresh = await options.store.verify(archiveDigest);
   if (!fresh) {
    throw new Error(`Archive store verification failed for ${archiveDigest}`);
   }
  }

  // Rename replaces an existing file atomically. Do not delete the destination first.
  await fs.promises.rename(tempArchivePath, targetArchivePath);

  return {
   archivePath: targetArchivePath,
   archiveDigest,
   contentDigest,
   totalBytes,
   storedArtifact,
   toReference(directory = bundleDir): TimelineBundleReference {
    return {
     contentDigest,
     archiveDigest,
     directory,
    };
   },
  };
 } catch (err) {
  writeStream.destroy();
  if (zipfile.outputStream instanceof Readable) zipfile.outputStream.destroy();
  await removeIfPresent(tempArchivePath);
  throw err;
 }
}

/**
 * Safely unpack an .otioz ZIP archive into an .otiod bundle directory.
 *
 * Enforces strict security and validation contracts:
 * 1. version.txt must exist and contain exact bytes "1.0.0" without newline.
 * 2. content.otio must exist and be valid OpenTimelineIO document.
 * 3. All entry paths must be relative POSIX paths within the bundle root (no ../, no absolute, no escaping).
 * 4. Symlink entries are rejected.
 * 5. Duplicate entries in the archive are rejected.
 * 6. The extracted bundle is opened and verified in staging before publication.
 * 7. Publication renames the verified staging directory. An existing destination is not deleted first.
 */
export async function unpackTimelineArchive(
 options: UnpackTimelineArchiveOptions,
): Promise<UnpackTimelineArchiveResult> {
 let archiveFilePath: string;

 if (options.archivePath) {
  archiveFilePath = path.resolve(options.archivePath);
 } else if (options.archiveDigest && options.store) {
  const stored = await options.store.get(options.archiveDigest);
  if (!stored || !stored.path || !fs.existsSync(stored.path)) {
   throw new Error(`Archive artifact not found in store for digest: ${options.archiveDigest}`);
  }
  const isFresh = await options.store.verify(options.archiveDigest);
  if (!isFresh) {
   throw new Error(`Archive artifact digest verification failed in store: ${options.archiveDigest}`);
  }
  archiveFilePath = stored.path;
 } else {
  throw new Error(`unpackTimelineArchive requires either "archivePath" or "archiveDigest" + "store"`);
 }

 if (!fs.existsSync(archiveFilePath)) {
  throw new Error(`Archive file does not exist: ${archiveFilePath}`);
 }

 const destDir = path.resolve(options.destinationDirectory);
 if (fs.existsSync(destDir) && !options.overwrite) {
  throw new Error(
   `Destination bundle directory already exists: ${destDir} (no implicit overwrite; pass overwrite: true to replace)`,
  );
 }

 const archiveDigest = (`sha256:${await computeFileSha256(archiveFilePath)}` as ArtifactDigest);

 // Staging directory for atomic extraction
 await fs.promises.mkdir(path.dirname(destDir), { recursive: true });
 const stagingDir = `${destDir}.tmp-${randomUUID()}`;

 let hasContentOtio = false;
 let hasVersionTxt = false;
 let versionTxtBytes: Buffer | null = null;
 const seenEntries = new Set<string>();

 const zipfile = await yauzl.openPromise(archiveFilePath, {
  lazyEntries: true,
  autoClose: true,
  decodeStrings: true,
 });

 try {
  await fs.promises.mkdir(stagingDir, { recursive: true });

  for await (const entry of zipfile.eachEntry()) {
   const fileName = entry.fileName;

   // 1. Path safety checks
   if (typeof fileName !== "string" || fileName.trim().length === 0) {
    throw new Error(`Archive entry has empty or invalid file name`);
   }

   if (fileName.includes("\0")) {
    throw new Error(`Archive entry contains null byte: ${fileName}`);
   }

   // Reject absolute paths
   if (fileName.startsWith("/") || fileName.startsWith("\\") || /^[a-zA-Z]:/.test(fileName)) {
    throw new Error(`Malicious archive path rejected (absolute path): ${fileName}`);
   }

   // Reject path traversal
   if (fileName.includes("..")) {
    throw new Error(`Malicious archive path rejected (directory traversal): ${fileName}`);
   }

   const normalized = path.posix.normalize(fileName);
   if (normalized.startsWith("..") || normalized === "." || normalized.includes("/../")) {
    throw new Error(`Malicious archive path rejected (normalized traversal): ${fileName}`);
   }

   // Ensure target path stays strictly inside stagingDir
   const targetPath = path.resolve(stagingDir, fileName);
   const relToStaging = path.relative(stagingDir, targetPath);
   if (relToStaging.startsWith("..") || path.isAbsolute(relToStaging)) {
    throw new Error(`Malicious archive path escapes destination root: ${fileName}`);
   }

   // 2. Reject symlinks
   const unixMode = (entry.externalFileAttributes >> 16) & 0xffff;
   const isSymlink = (unixMode & 0o170000) === 0o120000;
   if (isSymlink) {
    throw new Error(`Malicious archive entry rejected (symlink): ${fileName}`);
   }

   // 3. Reject duplicate entries
   if (seenEntries.has(fileName)) {
    throw new Error(`Duplicate entry in archive rejected: ${fileName}`);
   }
   seenEntries.add(fileName);

   // 4. Extract entry
   if (fileName.endsWith("/")) {
    // Directory entry
    await fs.promises.mkdir(targetPath, { recursive: true });
   } else {
    // File entry
    await fs.promises.mkdir(path.dirname(targetPath), { recursive: true });

    const readStream = await zipfile.openReadStreamPromise(entry);
    const writeStream = fs.createWriteStream(targetPath);

    if (fileName === "version.txt") {
     hasVersionTxt = true;
     const chunks: Buffer[] = [];
     readStream.on("data", (chunk: Buffer) => chunks.push(chunk));
     await pipeline(readStream, writeStream);
     versionTxtBytes = Buffer.concat(chunks);
    } else {
     if (fileName === "content.otio") {
      hasContentOtio = true;
     }
     await pipeline(readStream, writeStream);
    }
   }
  }
 } catch (err) {
  try {
   if (fs.existsSync(stagingDir)) {
    await fs.promises.rm(stagingDir, { recursive: true, force: true });
   }
  } catch {
   // Ignore cleanup error
  }
  throw err;
 } finally {
  zipfile.close();
 }

 // Validate version.txt bytes
 if (!hasVersionTxt || !versionTxtBytes) {
  try {
   await fs.promises.rm(stagingDir, { recursive: true, force: true });
  } catch {
   // ignore
  }
  throw new Error(`Invalid .otioz archive: missing version.txt at archive root`);
 }

 if (!versionTxtBytes.equals(OTIOZ_VERSION_BYTES)) {
  try {
   await fs.promises.rm(stagingDir, { recursive: true, force: true });
  } catch {
   // ignore
  }
  const received = versionTxtBytes.toString("utf8");
  throw new Error(
   `Invalid version.txt in .otioz archive: expected exact bytes "1.0.0" without newline, got "${received}"`,
  );
 }

 // Validate content.otio existence
 if (!hasContentOtio) {
  try {
   await fs.promises.rm(stagingDir, { recursive: true, force: true });
  } catch {
   // ignore
  }
  throw new Error(`Invalid .otioz archive: missing content.otio at archive root`);
 }

 // Validate fully in staging. Publish only after that succeeds.
 // Never delete the destination to make the rename succeed.
 let stagedBundle: TimelineBundle;
 try {
  stagedBundle = await openTimelineBundle(stagingDir, {
   verifyDigests: options.verifyDigests ?? true,
  });
  await publishDirectoryAtomically(stagingDir, destDir, options.overwrite ?? false);
 } catch (err) {
  await removeIfPresent(stagingDir);
  throw err;
 }

 const bundle = await openTimelineBundle(destDir, {
  verifyDigests: false,
 });
 if (bundle.contentDigest !== stagedBundle.contentDigest) {
  throw new Error(
   `Published bundle content digest ${bundle.contentDigest} does not match staged ${stagedBundle.contentDigest}`,
  );
 }

 return {
  bundle,
  archiveDigest,
  contentDigest: bundle.contentDigest,
  toReference(): TimelineBundleReference {
   return {
    contentDigest: bundle.contentDigest,
    archiveDigest,
    directory: bundle.directory,
   };
  },
 };
}

/**
 * Read the version string from an .otioz archive's version.txt.
 */
export async function readArchiveVersion(archivePath: string): Promise<string> {
 const zipfile = await yauzl.openPromise(archivePath, {
  lazyEntries: true,
  autoClose: true,
 });

 try {
  for await (const entry of zipfile.eachEntry()) {
   if (entry.fileName === "version.txt") {
    const stream = await zipfile.openReadStreamPromise(entry);
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
     chunks.push(chunk as Buffer);
    }
    return Buffer.concat(chunks).toString("utf8");
   }
  }
 } finally {
  zipfile.close();
 }

 throw new Error(`Archive does not contain version.txt: ${archivePath}`);
}

/**
 * Inspect and verify an .otioz archive without extracting files to disk.
 * Media bytes are hashed as they stream. They are not buffered.
 */
export async function verifyTimelineArchive(
 archivePath: string,
): Promise<ArchiveVerificationResult> {
 const errors: string[] = [];
 let version: string | null = null;
 let contentDigest: ArtifactDigest | null = null;
 let mediaCount = 0;
 let archiveDigest = "sha256:0000000000000000000000000000000000000000000000000000000000000000" as ArtifactDigest;

 try {
  archiveDigest = (`sha256:${await computeFileSha256(archivePath)}` as ArtifactDigest);

  const zipfile = await yauzl.openPromise(archivePath, {
   lazyEntries: true,
   autoClose: true,
  });

  const seen = new Set<string>();
  let foundVersion = false;
  let foundContent = false;
  let contentBytes: Buffer | null = null;
  const mediaHashes = new Map<string, string>();
  const unexpected: string[] = [];

  try {
   for await (const entry of zipfile.eachEntry()) {
    const name = entry.fileName;
    const unsafe =
     name.includes("\0") ||
     name.includes("..") ||
     name.includes("\\") ||
     path.isAbsolute(name) ||
     name.startsWith("/") ||
     /^[a-zA-Z]:/.test(name);
    if (unsafe) {
     errors.push(`Archive contains malicious path: ${name}`);
    }

    const unixMode = (entry.externalFileAttributes >> 16) & 0xffff;
    const isSymlink = (unixMode & 0o170000) === 0o120000;
    if (isSymlink) {
     errors.push(`Archive contains symlink entry: ${name}`);
    }

    if (seen.has(name)) {
     errors.push(`Archive contains duplicate entry: ${name}`);
    }
    seen.add(name);

    if (unsafe || isSymlink || name.endsWith("/")) {
     if (name.endsWith("/") && !unsafe && !isSymlink) {
      unexpected.push(name);
     }
     continue;
    }

    if (name === "version.txt") {
     foundVersion = true;
     const stream = await zipfile.openReadStreamPromise(entry);
     const chunks: Buffer[] = [];
     for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
     }
     const buf = Buffer.concat(chunks);
     version = buf.toString("utf8");
     if (!buf.equals(OTIOZ_VERSION_BYTES)) {
      errors.push(
       `version.txt is not exact bytes 1.0.0 (found ${buf.length} bytes: "${version}")`,
      );
     }
     continue;
    }

    if (name === "content.otio") {
     foundContent = true;
     const stream = await zipfile.openReadStreamPromise(entry);
     const hasher = createHash("sha256");
     const chunks: Buffer[] = [];
     for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      hasher.update(buf);
      chunks.push(buf);
     }
     contentBytes = Buffer.concat(chunks);
     contentDigest = `sha256:${hasher.digest("hex")}` as ArtifactDigest;
     continue;
    }

    const stream = await zipfile.openReadStreamPromise(entry);
    const hasher = createHash("sha256");
    for await (const chunk of stream) {
     hasher.update(chunk);
    }
    if (name.startsWith("media/")) {
     if (entry.compressionMethod !== 0) {
      errors.push(`Media member ${name} is compressed (expected uncompressed STORE method)`);
     }
     mediaHashes.set(name, hasher.digest("hex"));
    } else {
     unexpected.push(name);
    }
   }
  } finally {
   zipfile.close();
  }

  if (!foundVersion) {
   errors.push(`Archive missing version.txt`);
  }
  if (!foundContent || !contentBytes) {
   errors.push(`Archive missing content.otio`);
  } else {
   let required = new Map<string, string>();
   let contentParsed = false;
   try {
    const timeline = deserializeOtio(contentBytes.toString("utf8"));
    contentParsed = true;
    for (const ref of extractMediaReferences(timeline)) {
     let rel: string;
     try {
      rel = assertSafeRelativePath(ref.targetUrl, "media");
     } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push(`Archive reference is not a canonical media path: ${ref.targetUrl} (${msg})`);
      continue;
     }
     const expected = ref.digest.replace(/^sha256:/, "");
     const previous = required.get(rel);
     if (previous !== undefined && previous !== expected) {
      errors.push(`Archive reference ${rel} has conflicting digests`);
     }
     required.set(rel, expected);
    }
   } catch (err: unknown) {
    errors.push(`content.otio is not valid OTIO JSON: ${err}`);
    required = new Map();
   }

   if (contentParsed) {
    for (const [rel, expected] of required) {
     const actual = mediaHashes.get(rel);
     if (actual === undefined) {
      errors.push(`Archive missing referenced media ${rel}`);
      continue;
     }
     mediaCount += 1;
     if (actual !== expected) {
      errors.push(
       `Archive media hash corruption for ${rel}: expected sha256:${expected}, found sha256:${actual}`,
      );
     }
    }
    for (const name of mediaHashes.keys()) {
     if (!required.has(name)) {
      errors.push(`Archive contains unexpected entry: ${name}`);
     }
    }
    for (const name of unexpected) {
     errors.push(`Archive contains unexpected entry: ${name}`);
    }
   }
  }

  return {
   valid: errors.length === 0,
   version,
   archiveDigest,
   contentDigest,
   mediaCount,
   errors,
  };
 } catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  errors.push(`Failed to read archive: ${msg}`);
  return {
   valid: false,
   version: null,
   archiveDigest,
   contentDigest: null,
   mediaCount: 0,
   errors,
  };
 }
}
