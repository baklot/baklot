import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ArtifactDigest } from "./domain.ts";
import type { ArtifactStore, StoredArtifact } from "./ports.ts";
import { GcsArtifactStore } from "./gcs-store.ts";
import type { GcsStorageDriver } from "./gcs-driver.ts";

/**
 * Filesystem-backed content-addressed store.
 * Storage path format: store/<algo>/<first2>/<hex>
 * Temporary files use random UUIDs in store/.tmp to prevent collisions.
 */
export class FileSystemArtifactStore implements ArtifactStore {
  readonly baseDir: string;

  constructor(baseDir: string = process.cwd()) {
    this.baseDir = path.resolve(baseDir);
  }

  private resolvePath(digest: ArtifactDigest): { filePath: string; metaPath: string } | null {
    const colonIndex = digest.indexOf(":");
    if (colonIndex <= 0) {
      return null;
    }
    const algo = digest.slice(0, colonIndex);
    const hex = digest.slice(colonIndex + 1);
    if (hex.length < 2) {
      return null;
    }
    const first2 = hex.slice(0, 2);
    const dir = path.join(this.baseDir, "store", algo, first2);
    const filePath = path.join(dir, hex);
    const metaPath = path.join(dir, `${hex}.meta.json`);
    return { filePath, metaPath };
  }

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const tempDir = path.join(this.baseDir, "store", ".tmp");
    await fs.promises.mkdir(tempDir, { recursive: true });
    const tempPath = path.join(tempDir, `${randomUUID()}.tmp`);

    try {
      if (typeof source === "string") {
        if (fs.existsSync(source)) {
          await fs.promises.copyFile(source, tempPath);
        } else {
          await fs.promises.writeFile(tempPath, source, "utf8");
        }
      } else {
        await fs.promises.writeFile(tempPath, source);
      }

      // Re-read bytes actually written from disk to compute digest
      const fileBytes = await fs.promises.readFile(tempPath);
      const hash = createHash("sha256").update(fileBytes).digest("hex");
      const digest = `sha256:${hash}` as ArtifactDigest;
      const bytes = fileBytes.byteLength;

      const paths = this.resolvePath(digest);
      if (!paths) {
        throw new Error(`Failed to resolve destination path for digest ${digest}`);
      }

      await fs.promises.mkdir(path.dirname(paths.filePath), { recursive: true });
      await fs.promises.rename(tempPath, paths.filePath);

      const meta = {
        digest,
        bytes,
        mediaType,
        createdAt: new Date().toISOString(),
      };
      await fs.promises.writeFile(paths.metaPath, JSON.stringify(meta), "utf8");

      return {
        digest,
        bytes,
        mediaType,
        path: paths.filePath,
      };
    } finally {
      // Clean up temp file if still present on error
      if (fs.existsSync(tempPath)) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const paths = this.resolvePath(digest);
    if (!paths) {
      return null;
    }

    try {
      const stat = await fs.promises.stat(paths.filePath);
      if (!stat.isFile()) {
        return null;
      }

      let mediaType = "application/octet-stream";
      try {
        const metaContent = await fs.promises.readFile(paths.metaPath, "utf8");
        const parsed = JSON.parse(metaContent);
        if (typeof parsed.mediaType === "string") {
          mediaType = parsed.mediaType;
        }
      } catch {
        // Fall back to default media type if meta file is missing or corrupted
      }

      return {
        digest,
        bytes: stat.size,
        mediaType,
        path: paths.filePath,
      };
    } catch {
      return null;
    }
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const paths = this.resolvePath(digest);
    if (!paths) {
      return false;
    }

    try {
      const fileBytes = await fs.promises.readFile(paths.filePath);
      const hash = createHash("sha256").update(fileBytes).digest("hex");
      const computedDigest = `sha256:${hash}`;
      return computedDigest === digest;
    } catch {
      // Missing file or read error is false, never a throw that reads as success
      return false;
    }
  }
  getBytes(digest: ArtifactDigest): Uint8Array | null {
    const paths = this.resolvePath(digest);
    if (!paths || !fs.existsSync(paths.filePath)) {
      return null;
    }
    try {
      return fs.readFileSync(paths.filePath);
    } catch {
      return null;
    }
  }
}

export interface CreateArtifactStoreOptions {
  readonly baseDir?: string | undefined;
  readonly bucket?: string | undefined;
  readonly storageDriver?: GcsStorageDriver | undefined;
  readonly prefix?: string | undefined;
}

export function createArtifactStore(optionsOrBaseDir?: string | CreateArtifactStoreOptions): ArtifactStore {
  const bucket = typeof optionsOrBaseDir === "object"
    ? (optionsOrBaseDir.bucket ?? process.env.BACKLOT_STORAGE_BUCKET ?? process.env.GCS_BUCKET)
    : (process.env.BACKLOT_STORAGE_BUCKET ?? process.env.GCS_BUCKET);

  if (bucket) {
    const baseDir = typeof optionsOrBaseDir === "string" ? optionsOrBaseDir : optionsOrBaseDir?.baseDir;
    const storageDriver = typeof optionsOrBaseDir === "object" ? optionsOrBaseDir.storageDriver : undefined;
    const prefix = typeof optionsOrBaseDir === "object" ? optionsOrBaseDir.prefix : undefined;
    return new GcsArtifactStore({
      bucket,
      localCacheDir: baseDir,
      storageDriver,
      prefix,
    });
  }

  const baseDir = typeof optionsOrBaseDir === "string" ? optionsOrBaseDir : optionsOrBaseDir?.baseDir;
  return new FileSystemArtifactStore(baseDir);
}
