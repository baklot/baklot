/**
 * Backlot OpenTimelineIO Directory (.otiod) Bundle Storage.
 *
 * Implements atomic, self-contained, reproducible timeline bundle workspaces:
 * - <contentDigest>.otiod/content.otio
 * - media/<full-sha256>.<media-type extension>
 *
 * All references are relative POSIX paths.
 * Media files are copied / cloned (COW), never hardlinked or symlinked to mutable CAS.
 * All media constituents are deduplicated and verified against expected SHA-256 digests.
 * Atomic publication via staging directory to prevent torn/half-written bundles.
 */

import { createHash, randomUUID } from "node:crypto";
import * as fsConstants from "node:constants";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactStore, TimelineBundleReference } from "../../../core/src/ports.ts";
import type {
 OtioTimeline,
 ResolvedAssembly,
 ResolvedMediaDescriptor,
} from "./schema.ts";
import {
 assemblyToOtio,
 deserializeOtio,
 extractMediaReferences,
 otioToAssembly,
 serializeOtio,
} from "./convert.ts";

/**
 * Core contract for a complete timeline bundle reference.
 * Directory-only bundles expose contentDigest and directory directly.
 */
export type { TimelineBundleReference } from "../../../core/src/ports.ts";

/**
 * An opened or newly created timeline bundle in a local directory.
 */
export interface TimelineBundle {
 readonly contentDigest: ArtifactDigest;
 readonly directory: string;
 readonly contentOtioPath: string;
 readonly mediaDirectory: string;
 readonly timeline: OtioTimeline;
 readonly assembly: ResolvedAssembly;
 readonly media: readonly ResolvedMediaDescriptor[];
 toReference(archiveDigest: ArtifactDigest): TimelineBundleReference;
}


/**
 * Direct constituent media file mapping when assembling without an ArtifactStore.
 */
export interface ConstituentMediaSource {
 readonly digest: ArtifactDigest;
 readonly path: string;
 readonly mediaType?: string | undefined;
}

/**
 * Options for creating an atomic timeline bundle on disk.
 */
export interface CreateTimelineBundleOptions {
 /** Resolved assembly to serialize and bundle */
 readonly assembly?: ResolvedAssembly | undefined;
 /** Explicit timeline to serialize and bundle (if assembly is not provided) */
 readonly timeline?: OtioTimeline | undefined;
 /** Content-addressed artifact store to pull media files from */
 readonly store?: ArtifactStore | undefined;
 /** Direct list/map of media files on disk (checked if store does not provide or is absent) */
 readonly mediaSources?: readonly ConstituentMediaSource[] | undefined;
 /** Parent directory for bundle root. Defaults to <cwd>/.backlot/timelines/<safe-production-id> */
 readonly bundleRoot?: string | undefined;
 /** Explicit target bundle directory path (e.g. /path/to/<hash>.otiod) */
 readonly bundleDirectory?: string | undefined;
 /** Refuse or permit overwriting existing destination bundle. Default: false */
 readonly overwrite?: boolean | undefined;
 /** Optional custom copy implementation (e.g. for COW or testing) */
 readonly copyFile?: ((src: string, dest: string) => Promise<void>) | undefined;
}

/**
 * Options for opening and inspecting a timeline bundle from disk.
 */
export interface OpenTimelineBundleOptions {
 /** If true, verifies sha256 digests of content.otio and all media constituents. Default: true */
 readonly verifyDigests?: boolean | undefined;
}

/**
 * Result of bundle verification.
 */
export interface BundleVerificationResult {
 readonly valid: boolean;
 readonly contentDigest: ArtifactDigest;
 readonly mediaCount: number;
 readonly errors: readonly string[];
}

/**
 * Sanitize a production ID for use in filesystem directory names.
 */
export function safeProductionId(productionId: string): string {
 const sanitized = productionId.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
 const cleaned = sanitized.replace(/^\.+/, "").replace(/\.+$/, "");
 return cleaned.length > 0 ? cleaned : "default-production";
}

/**
 * Format standard directory name for a content digest (<raw-sha256>.otiod).
 */
export function bundleDirectoryName(contentDigest: ArtifactDigest | string): string {
 const rawHash = contentDigest.replace(/^sha256:/, "");
 return `${rawHash}.otiod`;
}

/**
 * Resolve target bundle directory path under a bundle root.
 */
export function resolveBundleDirectory(bundleRoot: string, contentDigest: ArtifactDigest): string {
 return path.join(bundleRoot, bundleDirectoryName(contentDigest));
}

/**
 * Assert that a relative path is a safe, forward-slash POSIX path within expected subpath.
 * Rejects absolute paths, path traversals (`..`), null bytes, and paths escaping the target.
 */
export function assertSafeRelativePath(relPath: string, expectedPrefix = "media"): string {
 if (typeof relPath !== "string" || relPath.trim().length === 0) {
  throw new Error(`Invalid empty relative path`);
 }

 if (relPath.includes("\0")) {
  throw new Error(`Path contains null byte: ${relPath}`);
 }

 // Reject Windows drive letters (C:) and backslashes
 if (/^[a-zA-Z]:/.test(relPath) || relPath.includes("\\")) {
  throw new Error(`Path must be a relative POSIX path: ${relPath}`);
 }

 // Reject absolute paths
 if (relPath.startsWith("/") || path.isAbsolute(relPath)) {
  throw new Error(`Absolute path rejected: ${relPath}`);
 }

 const normalized = path.posix.normalize(relPath);
 if (normalized.startsWith("..") || normalized === "." || normalized.includes("/../")) {
  throw new Error(`Path traversal rejected: ${relPath}`);
 }

 if (expectedPrefix && !normalized.startsWith(`${expectedPrefix}/`) && normalized !== expectedPrefix) {
  throw new Error(`Path must be inside "${expectedPrefix}/": got "${relPath}"`);
 }

 return normalized;
}

/**
 * Compute the SHA-256 digest of a regular file on disk.
 * Refuses symlinks and non-regular files so hashing cannot follow outside bytes.
 */
export async function computeFileSha256(filePath: string): Promise<string> {
 const stat = await fs.promises.lstat(filePath);
 if (stat.isSymbolicLink()) {
  throw new Error(`Symlink rejected: ${filePath}`);
 }
 if (!stat.isFile()) {
  throw new Error(`Not a regular file: ${filePath}`);
 }
 const fileBytes = await fs.promises.readFile(filePath);
 return createHash("sha256").update(fileBytes).digest("hex");
}

function escapesDirectory(rootDirectory: string, candidatePath: string): boolean {
 const rel = path.relative(rootDirectory, candidatePath);
 return rel.startsWith("..") || path.isAbsolute(rel);
}

async function assertRegularFileInside(
 filePath: string,
 rootDirectory: string,
 label: string,
): Promise<void> {
 const stat = await fs.promises.lstat(filePath);
 if (stat.isSymbolicLink()) {
  throw new Error(`${label} is a symlink: ${filePath}`);
 }
 if (!stat.isFile()) {
  throw new Error(`${label} is not a regular file: ${filePath}`);
 }
 const realFile = await fs.promises.realpath(filePath);
 if (escapesDirectory(rootDirectory, realFile)) {
  throw new Error(`${label} escapes directory: ${filePath} resolves to ${realFile}`);
 }
}

/**
 * Copy file with Copy-On-Write (FICLONE) where supported, falling back to standard copy.
 * NEVER creates symlinks or hardlinks.
 */
export async function copyFileAtomicCow(sourcePath: string, destPath: string): Promise<void> {
 try {
  // Attempt Copy-on-Write (supported on APFS, Btrfs, XFS)
  await fs.promises.copyFile(sourcePath, destPath, fsConstants.COPYFILE_FICLONE);
 } catch {
  // Fall back to standard byte-by-byte file copy
  await fs.promises.copyFile(sourcePath, destPath);
 }
}

/**
 * Create a self-contained .otiod timeline bundle atomically on disk.
 *
 * Steps:
 * 1. Convert/serialize assembly to canonical OpenTimelineIO content.otio JSON.
 * 2. Compute contentDigest as sha256 of the content.otio bytes.
 * 3. Verify all constituent media files exist locally and match expected SHA-256 digests.
 * 4. Write content.otio and copy all constituent media into a staging directory.
 * 5. Verify copied media files match expected digests.
 * 6. Atomically rename staging directory to final <contentDigest>.otiod location.
 * 7. Return complete TimelineBundle.
 */
export async function createTimelineBundle(
 options: CreateTimelineBundleOptions,
): Promise<TimelineBundle> {
 if (!options.assembly && !options.timeline) {
  throw new Error(`createTimelineBundle requires either "assembly" or "timeline" in options`);
 }

 const timeline: OtioTimeline = options.timeline ?? assemblyToOtio(options.assembly!);
 const assembly: ResolvedAssembly = options.assembly ?? otioToAssembly(timeline);

 // Serialize content.otio
 const contentOtioJson = serializeOtio(timeline);
 const contentOtioBytes = Buffer.from(contentOtioJson, "utf8");
 const rawContentHash = createHash("sha256").update(contentOtioBytes).digest("hex");
 const contentDigest = `sha256:${rawContentHash}` as ArtifactDigest;

 // Determine destination bundle directory
 let targetDirectory: string;
 if (options.bundleDirectory) {
  targetDirectory = path.resolve(options.bundleDirectory);
 } else {
  const root =
   options.bundleRoot ??
   path.resolve(process.cwd(), ".backlot", "timelines", safeProductionId(assembly.productionId));
  targetDirectory = resolveBundleDirectory(root, contentDigest);
 }

 // Refuse implicit overwrite if destination already exists
 if (fs.existsSync(targetDirectory)) {
  if (!options.overwrite) {
   throw new Error(
    `Bundle directory already exists: ${targetDirectory} (no implicit overwrite; pass overwrite: true to replace)`,
   );
  }
 }

 // Collect all constituent media references
 const mediaRefs = extractMediaReferences(timeline);
 const mediaMap = new Map<ArtifactDigest, { digest: ArtifactDigest; relativePath: string; mediaType?: string | undefined }>();

 for (const ref of mediaRefs) {
  const safeRel = assertSafeRelativePath(ref.targetUrl, "media");
  mediaMap.set(ref.digest, {
   digest: ref.digest,
   relativePath: safeRel,
   mediaType: ref.mediaType,
  });
 }

 // Also include any media declared on ResolvedAssembly that might not be in tracks
 for (const desc of assembly.media) {
  const safeRel = assertSafeRelativePath(desc.relativePath, "media");
  if (!mediaMap.has(desc.digest)) {
   mediaMap.set(desc.digest, {
    digest: desc.digest,
    relativePath: safeRel,
    mediaType: desc.mediaType,
   });
  }
 }

 // Build mapping of digest -> local source path
 const sourcePathByDigest = new Map<ArtifactDigest, string>();

 // Check direct mediaSources if passed
 if (options.mediaSources) {
  for (const source of options.mediaSources) {
   if (source.path && fs.existsSync(source.path)) {
    sourcePathByDigest.set(source.digest, path.resolve(source.path));
   }
  }
 }

 // Check store if passed
 if (options.store) {
  for (const [digest] of mediaMap.entries()) {
   if (!sourcePathByDigest.has(digest)) {
    const stored = await options.store.get(digest);
    if (stored && stored.path && fs.existsSync(stored.path)) {
     const isFresh = await options.store.verify(digest);
     if (!isFresh) {
      throw new Error(`Constituent media digest ${digest} failed store freshness verification`);
     }
     sourcePathByDigest.set(digest, path.resolve(stored.path));
    }
   }
  }
 }

 // Verify all required constituents have local source files and match expected digests
 for (const [digest, item] of mediaMap.entries()) {
  const srcPath = sourcePathByDigest.get(digest);
  if (!srcPath) {
   throw new Error(
    `Missing constituent media source file for digest: ${digest} (${item.relativePath})`,
   );
  }

  if (!fs.existsSync(srcPath)) {
   throw new Error(
    `Constituent media source file does not exist on disk: ${srcPath} (digest ${digest})`,
   );
  }

  const actualHash = await computeFileSha256(srcPath);
  const expectedHash = digest.replace(/^sha256:/, "");
  if (actualHash !== expectedHash) {
   throw new Error(
    `Constituent media source corrupted: expected ${digest}, found sha256:${actualHash} at ${srcPath}`,
   );
  }
 }

 // Atomic publication using a staging directory on the same filesystem
 await fs.promises.mkdir(path.dirname(targetDirectory), { recursive: true });
 const stagingDirectory = `${targetDirectory}.tmp-${randomUUID()}`;
 const stagingMediaDir = path.join(stagingDirectory, "media");

 try {
  await fs.promises.mkdir(stagingDirectory, { recursive: true });
  await fs.promises.mkdir(stagingMediaDir, { recursive: true });

  // Write content.otio in staging directory
  const stagingContentPath = path.join(stagingDirectory, "content.otio");
  await fs.promises.writeFile(stagingContentPath, contentOtioBytes);

  // Copy constituent media files into staging/media/
  const copyFn = options.copyFile ?? copyFileAtomicCow;
  const copiedFiles = new Set<string>();

  for (const [digest, item] of mediaMap.entries()) {
   const srcPath = sourcePathByDigest.get(digest)!;
   const destPath = path.join(stagingDirectory, item.relativePath);

   // Deduplicate: multiple clips referencing identical media write to identical path
   if (!copiedFiles.has(destPath)) {
    await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
    await copyFn(srcPath, destPath);

    // Verify copied bytes
    const copiedHash = await computeFileSha256(destPath);
    const expectedHash = digest.replace(/^sha256:/, "");
    if (copiedHash !== expectedHash) {
     throw new Error(
      `Copied media file hash corruption: expected ${digest}, got sha256:${copiedHash} at ${destPath}`,
     );
    }
    copiedFiles.add(destPath);
   }
  }

  // Publish only after staged bytes are verified. Never delete the destination
  // first: a failed rename must leave the previous bundle in place.
  await publishDirectoryAtomically(stagingDirectory, targetDirectory, options.overwrite ?? false);
 } catch (err) {
  // Clean up staging directory on any failure
  try {
   if (fs.existsSync(stagingDirectory)) {
    await fs.promises.rm(stagingDirectory, { recursive: true, force: true });
   }
  } catch {
   // Ignore cleanup error to preserve original failure
  }
  throw err;
 }

 return openTimelineBundle(targetDirectory, { verifyDigests: false });
}

/**
 * Open and inspect an existing .otiod timeline bundle from disk.
 *
 * Validates:
 * 1. bundleDirectory exists, is a real directory, and is not a symlink.
 * 2. content.otio is a regular file inside that directory and is valid OTIO.
 * 3. Referenced media are regular files inside media/, never symlinks, and
 *    their real paths stay inside the bundle. Digests are checked by default.
 */
export async function openTimelineBundle(
 bundleDirectory: string,
 options: OpenTimelineBundleOptions = {},
): Promise<TimelineBundle> {
 const resolvedDir = path.resolve(bundleDirectory);

 let bundleStat: fs.Stats;
 try {
  bundleStat = await fs.promises.lstat(resolvedDir);
 } catch (err: unknown) {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") {
   throw new Error(`Timeline bundle directory does not exist: ${resolvedDir}`);
  }
  throw err;
 }

 if (bundleStat.isSymbolicLink()) {
  throw new Error(`Timeline bundle path is a symlink: ${resolvedDir}`);
 }
 if (!bundleStat.isDirectory()) {
  throw new Error(`Timeline bundle path is not a directory: ${resolvedDir}`);
 }

 const realBundleDir = await fs.promises.realpath(resolvedDir);
 const contentOtioPath = path.join(resolvedDir, "content.otio");
 try {
  await assertRegularFileInside(contentOtioPath, realBundleDir, "content.otio");
 } catch (err: unknown) {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === "ENOENT") {
   throw new Error(`Invalid timeline bundle: missing content.otio at ${contentOtioPath}`);
  }
  throw err;
 }

 const contentOtioBytes = await fs.promises.readFile(contentOtioPath);
 const rawHash = createHash("sha256").update(contentOtioBytes).digest("hex");
 const contentDigest = `sha256:${rawHash}` as ArtifactDigest;

 const contentOtioJson = contentOtioBytes.toString("utf8");
 const timeline = deserializeOtio(contentOtioJson);
 const assembly = otioToAssembly(timeline);

 const mediaDirectory = path.join(resolvedDir, "media");
 const mediaDirStat = await fs.promises.lstat(mediaDirectory).catch((err: unknown) => {
  if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw err;
 });
 if (mediaDirStat?.isSymbolicLink()) {
  throw new Error(`media directory is a symlink: ${mediaDirectory}`);
 }
 if (mediaDirStat && !mediaDirStat.isDirectory()) {
  throw new Error(`media path is not a directory: ${mediaDirectory}`);
 }

 let realMediaDir: string | null = null;
 if (mediaDirStat) {
  realMediaDir = await fs.promises.realpath(mediaDirectory);
  if (escapesDirectory(realBundleDir, realMediaDir)) {
   throw new Error(`media directory escapes bundle: ${mediaDirectory} resolves to ${realMediaDir}`);
  }
 }

 const mediaRefs = extractMediaReferences(timeline);
 const resolvedMedia: ResolvedMediaDescriptor[] = [];
 const verifyDigests = options.verifyDigests ?? true;

 for (const ref of mediaRefs) {
  const safeRel = assertSafeRelativePath(ref.targetUrl, "media");
  const mediaFilePath = path.join(resolvedDir, safeRel);

  let mediaStat: fs.Stats | null = null;
  try {
   mediaStat = await fs.promises.lstat(mediaFilePath);
  } catch (err: unknown) {
   if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }

  if (verifyDigests && !mediaStat) {
   throw new Error(
    `Bundle media file missing: ${safeRel} for digest ${ref.digest} in ${resolvedDir}`,
   );
  }

  if (mediaStat) {
   if (!realMediaDir) {
    throw new Error(`Bundle media file escapes media directory: ${safeRel}`);
   }
   await assertRegularFileInside(mediaFilePath, realMediaDir, `Bundle media file ${safeRel}`);
   if (verifyDigests) {
    const actualHash = await computeFileSha256(mediaFilePath);
    const expectedHash = ref.digest.replace(/^sha256:/, "");
    if (actualHash !== expectedHash) {
     throw new Error(
      `Bundle media hash corruption for ${safeRel}: expected ${ref.digest}, found sha256:${actualHash}`,
     );
    }
   }
  }

  resolvedMedia.push({
   digest: ref.digest,
   mediaType: ref.mediaType ?? "video/mp4",
   relativePath: safeRel,
   kind: ref.kind ?? "shot",
  });
 }

 return {
  contentDigest,
  directory: resolvedDir,
  contentOtioPath,
  mediaDirectory,
  timeline,
  assembly,
  media: resolvedMedia,
  toReference(archiveDigest: ArtifactDigest): TimelineBundleReference {
   return {
    contentDigest,
    archiveDigest,
    directory: resolvedDir,
   };
  },
 };
}

/**
 * Move a verified staging directory onto destinationDirectory.
 * An existing destination is renamed aside and restored if the publish rename fails.
 * The destination is never deleted to make room.
 */
export async function publishDirectoryAtomically(
 stagingDirectory: string,
 destinationDirectory: string,
 overwrite: boolean,
): Promise<void> {
 const destStat = await fs.promises.lstat(destinationDirectory).catch((err: unknown) => {
  if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
  throw err;
 });
 if (destStat && !overwrite) {
  throw new Error(
   `Destination already exists: ${destinationDirectory} (no implicit overwrite; pass overwrite: true to replace)`,
  );
 }

 let backupDirectory: string | null = null;
 try {
  if (destStat) {
   backupDirectory = `${destinationDirectory}.bak-${randomUUID()}`;
   await fs.promises.rename(destinationDirectory, backupDirectory);
  }
  await fs.promises.rename(stagingDirectory, destinationDirectory);
 } catch (err) {
  if (backupDirectory) {
   const published = await fs.promises.lstat(destinationDirectory).catch(() => null);
   if (!published) {
    try {
     await fs.promises.rename(backupDirectory, destinationDirectory);
     backupDirectory = null;
    } catch {
     // Keep the backup and surface the original failure.
    }
   }
  }
  throw err;
 }

 if (backupDirectory) {
  await fs.promises.rm(backupDirectory, { recursive: true, force: true });
 }
}

/**
 * Verify a timeline bundle's integrity without throwing on verification errors.
 */
export async function verifyTimelineBundle(
 bundleDirectory: string,
): Promise<BundleVerificationResult> {
 const errors: string[] = [];
 let contentDigest = "sha256:0000000000000000000000000000000000000000000000000000000000000000" as ArtifactDigest;
 let mediaCount = 0;

 try {
  const bundle = await openTimelineBundle(bundleDirectory, { verifyDigests: true });
  contentDigest = bundle.contentDigest;
  mediaCount = bundle.media.length;
  return {
   valid: true,
   contentDigest,
   mediaCount,
   errors: [],
  };
 } catch (err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  errors.push(msg);

  // Report a content digest only from a regular file. Do not follow a symlink.
  try {
   const contentPath = path.join(path.resolve(bundleDirectory), "content.otio");
   const contentStat = await fs.promises.lstat(contentPath);
   if (!contentStat.isSymbolicLink() && contentStat.isFile()) {
    const bytes = await fs.promises.readFile(contentPath);
    const hash = createHash("sha256").update(bytes).digest("hex");
    contentDigest = `sha256:${hash}` as ArtifactDigest;
   }
  } catch {
   // Ignore fallback hash error
  }

  return {
   valid: false,
   contentDigest,
   mediaCount,
   errors,
  };
 }
}
