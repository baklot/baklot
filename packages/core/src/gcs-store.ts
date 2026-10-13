import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { ArtifactDigest } from "./domain.ts";
import type { ArtifactStore, StoredArtifact } from "./ports.ts";
import { type GcsStorageDriver, CloudGcsStorageDriver } from "./gcs-driver.ts";

export interface GcsArtifactStoreOptions {
  readonly bucket: string;
  readonly storageDriver?: GcsStorageDriver | undefined;
  readonly localCacheDir?: string | undefined;
  readonly prefix?: string | undefined;
}

interface StoredMetadata {
  readonly digest: ArtifactDigest;
  readonly bytes: number;
  readonly mediaType: string;
  readonly createdAt: string;
}

/**
 * GCS-backed content-addressed artifact store.
 * Objects are stored in GCS under <prefix>/<algo>/<first2>/<hex> and cached locally
 * so ffmpeg, Remotion, and inspectors receive a verified local file path.
 */
export class GcsArtifactStore implements ArtifactStore {
  readonly bucket: string;
  readonly localCacheDir: string;
  readonly prefix: string;
  private readonly driver: GcsStorageDriver;

  constructor(options: GcsArtifactStoreOptions) {
    this.bucket = options.bucket;
    this.driver = options.storageDriver ?? new CloudGcsStorageDriver();
    this.localCacheDir = path.resolve(options.localCacheDir ?? path.join(process.cwd(), "store"));
    this.prefix = options.prefix ?? "store";
  }

  private resolveObjectPath(digest: ArtifactDigest): { gcsPath: string; gcsMetaPath: string; localPath: string; localMetaPath: string } | null {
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
    const relPath = path.join(this.prefix, algo, first2, hex);
    const relMetaPath = path.join(this.prefix, algo, first2, `${hex}.meta.json`);
    const localPath = path.join(this.localCacheDir, relPath);
    const localMetaPath = path.join(this.localCacheDir, relMetaPath);

    return {
      gcsPath: relPath,
      gcsMetaPath: relMetaPath,
      localPath,
      localMetaPath,
    };
  }

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const tempDir = path.join(this.localCacheDir, ".tmp");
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

      const fileBytes = await fs.promises.readFile(tempPath);
      const hash = createHash("sha256").update(fileBytes).digest("hex");
      const digest = `sha256:${hash}` as ArtifactDigest;
      const bytes = fileBytes.byteLength;

      const paths = this.resolveObjectPath(digest);
      if (!paths) {
        throw new Error(`Failed to resolve destination paths for digest ${digest}`);
      }

      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.rename(tempPath, paths.localPath);

      const meta: StoredMetadata = {
        digest,
        bytes,
        mediaType,
        createdAt: new Date().toISOString(),
      };
      const metaJson = JSON.stringify(meta);
      await fs.promises.writeFile(paths.localMetaPath, metaJson, "utf8");

      await this.driver.upload(this.bucket, paths.gcsPath, fileBytes, {
        contentType: mediaType,
        metadata: {
          digest,
          mediaType,
          bytes: String(bytes),
        },
      });
      await this.driver.upload(this.bucket, paths.gcsMetaPath, metaJson, {
        contentType: "application/json",
      });

      return {
        digest,
        bytes,
        mediaType,
        path: paths.localPath,
      };
    } finally {
      if (fs.existsSync(tempPath)) {
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const paths = this.resolveObjectPath(digest);
    if (!paths) {
      return null;
    }

    try {
      if (fs.existsSync(paths.localPath)) {
        const stat = await fs.promises.stat(paths.localPath);
        if (stat.isFile()) {
          let mediaType = "application/octet-stream";
          try {
            const metaContent = await fs.promises.readFile(paths.localMetaPath, "utf8");
            const parsed = JSON.parse(metaContent);
            if (typeof parsed.mediaType === "string") {
              mediaType = parsed.mediaType;
            }
          } catch {
            // Fall back to default media type if local meta file cannot be read
          }
          return {
            digest,
            bytes: stat.size,
            mediaType,
            path: paths.localPath,
          };
        }
      }
    } catch {
      // Local cache miss or error, fall through to GCS
    }

    const gcsResult = await this.driver.download(this.bucket, paths.gcsPath);
    if (!gcsResult) {
      return null;
    }

    await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
    await fs.promises.writeFile(paths.localPath, gcsResult.bytes);

    let mediaType = gcsResult.metadata.contentType ?? "application/octet-stream";
    const gcsMetaResult = await this.driver.download(this.bucket, paths.gcsMetaPath);
    if (gcsMetaResult) {
      try {
        const parsed = JSON.parse(Buffer.from(gcsMetaResult.bytes).toString("utf8"));
        if (typeof parsed.mediaType === "string") {
          mediaType = parsed.mediaType;
        }
        await fs.promises.writeFile(paths.localMetaPath, JSON.stringify(parsed), "utf8");
      } catch {
        // Retain mediaType from object metadata
      }
    }

    return {
      digest,
      bytes: gcsResult.bytes.byteLength,
      mediaType,
      path: paths.localPath,
    };
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const paths = this.resolveObjectPath(digest);
    if (!paths) {
      return false;
    }

    try {
      if (fs.existsSync(paths.localPath)) {
        const fileBytes = await fs.promises.readFile(paths.localPath);
        const hash = createHash("sha256").update(fileBytes).digest("hex");
        if (`sha256:${hash}` === digest) {
          return true;
        }
      }
    } catch {
      // Check GCS if local verification fails
    }

    const gcsResult = await this.driver.download(this.bucket, paths.gcsPath);
    if (!gcsResult) {
      return false;
    }

    const hash = createHash("sha256").update(gcsResult.bytes).digest("hex");
    const matches = `sha256:${hash}` === digest;
    if (matches) {
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.writeFile(paths.localPath, gcsResult.bytes);
    }
    return matches;
  }
}
