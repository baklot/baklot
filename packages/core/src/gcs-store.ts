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
  /** Separate immutable namespace; never enable against legacy mutable objects. */
  readonly immutableWrites?: boolean | undefined;
}

interface StoredMetadata {
  readonly digest: ArtifactDigest;
  readonly bytes: number;
  readonly mediaType: string;
  readonly createdAt: string;
}

class ArtifactIntegrityError extends Error { }

async function hashFile(filePath: string): Promise<{ digest: ArtifactDigest; bytes: number }> {
  const hash = createHash("sha256");
  let bytes = 0;
  for await (const chunk of fs.createReadStream(filePath)) {
    const buffer = chunk as Buffer;
    bytes += buffer.length;
    hash.update(buffer);
  }
  return { digest: `sha256:${hash.digest("hex")}` as ArtifactDigest, bytes };
}

function parseMetadata(raw: string, digest: ArtifactDigest): StoredMetadata {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new ArtifactIntegrityError(`Invalid metadata for ${digest}`);
  }
  if (!value || typeof value !== "object") throw new ArtifactIntegrityError(`Invalid metadata for ${digest}`);
  const meta = value as Partial<StoredMetadata>;
  if (meta.digest !== digest || !Number.isSafeInteger(meta.bytes) || (meta.bytes as number) < 0 ||
    typeof meta.mediaType !== "string" || typeof meta.createdAt !== "string") {
    throw new ArtifactIntegrityError(`Invalid metadata for ${digest}`);
  }
  return meta as StoredMetadata;
}

function isMissing(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}

/** GCS-backed content-addressed store with verified local materialization. */
export class GcsArtifactStore implements ArtifactStore {
  readonly bucket: string;
  readonly localCacheDir: string;
  readonly prefix: string;
  private readonly immutableWrites: boolean;
  private readonly driver: GcsStorageDriver;

  constructor(options: GcsArtifactStoreOptions) {
    this.bucket = options.bucket;
    this.driver = options.storageDriver ?? new CloudGcsStorageDriver();
    this.localCacheDir = path.resolve(options.localCacheDir ?? path.join(process.cwd(), "store"));
    this.prefix = options.prefix ?? "store";
    this.immutableWrites = options.immutableWrites === true;
    if (this.immutableWrites && options.prefix !== "store-v2") {
      throw new Error("Immutable artifact writes require the separate explicit prefix store-v2");
    }
  }

  private resolveObjectPath(digest: ArtifactDigest): { gcsPath: string; gcsMetaPath: string; localPath: string; localMetaPath: string } | null {
    if (!/^sha256:[0-9a-f]{64}$/.test(digest)) return null;
    const hex = digest.slice(7);
    const relPath = path.join(this.prefix, "sha256", hex.slice(0, 2), hex);
    return {
      gcsPath: relPath,
      gcsMetaPath: `${relPath}.meta.json`,
      localPath: path.join(this.localCacheDir, relPath),
      localMetaPath: path.join(this.localCacheDir, `${relPath}.meta.json`),
    };
  }

  private async tempPath(): Promise<string> {
    const dir = path.join(this.localCacheDir, ".tmp");
    await fs.promises.mkdir(dir, { recursive: true });
    return path.join(dir, `${randomUUID()}.tmp`);
  }

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    const temp = await this.tempPath();
    const check = await this.tempPath();
    try {
      if (typeof source === "string" && fs.existsSync(source)) await fs.promises.copyFile(source, temp);
      else await fs.promises.writeFile(temp, source);
      const { digest, bytes } = await hashFile(temp);
      const paths = this.resolveObjectPath(digest)!;
      const objectMetadata = { digest, mediaType, bytes: String(bytes) };
      let downloaded;
      if (this.immutableWrites) {
        downloaded = await this.driver.downloadToFile(this.bucket, paths.gcsPath, check);
        if (!downloaded) {
          try {
            await this.driver.uploadFile(this.bucket, paths.gcsPath, temp, {
              contentType: mediaType, metadata: objectMetadata, precondition: { ifGenerationMatch: 0 },
            });
          } catch (error) {
            // Another writer or a lost response may have published this object.
            downloaded = await this.driver.downloadToFile(this.bucket, paths.gcsPath, check);
            if (!downloaded) throw error;
          }
        }
      } else {
        await this.driver.uploadFile(this.bucket, paths.gcsPath, temp, { contentType: mediaType, metadata: objectMetadata });
      }
      downloaded ??= await this.driver.downloadToFile(this.bucket, paths.gcsPath, check);
      if (!downloaded) throw new ArtifactIntegrityError(`Uploaded object missing for ${digest}`);
      if (this.immutableWrites && (downloaded.contentType !== mediaType ||
        !downloaded.metadata || Object.keys(downloaded.metadata).length !== 3 ||
        Object.entries(objectMetadata).some(([key, value]) => downloaded.metadata?.[key] !== value))) {
        throw new ArtifactIntegrityError(`Object metadata mismatch for ${digest}`);
      }
      const remote = await hashFile(check);
      if (remote.digest !== digest || remote.bytes !== bytes) throw new ArtifactIntegrityError(`Uploaded object failed verification for ${digest}`);
      // Object metadata is immutable in this namespace, so concurrent writers
      // derive identical publication marker bytes from the same timestamp.
      const meta: StoredMetadata = { digest, bytes, mediaType, createdAt: this.immutableWrites ? downloaded.updated : new Date().toISOString() };
      const metaJson = JSON.stringify(meta);
      if (this.immutableWrites) {
        let marker = await this.driver.download(this.bucket, paths.gcsMetaPath);
        if (!marker) {
          try {
            await this.driver.upload(this.bucket, paths.gcsMetaPath, metaJson, { contentType: "application/json", precondition: { ifGenerationMatch: 0 } });
          } catch (error) {
            marker = await this.driver.download(this.bucket, paths.gcsMetaPath);
            if (!marker) throw error;
          }
          marker ??= await this.driver.download(this.bucket, paths.gcsMetaPath);
        }
        if (!marker || marker.metadata.contentType !== "application/json" || Object.keys(marker.metadata.metadata ?? {}).length !== 0 || Buffer.from(marker.bytes).toString("utf8") !== metaJson) {
          throw new ArtifactIntegrityError(`Artifact marker mismatch for ${digest}`);
        }
      } else {
        await this.driver.upload(this.bucket, paths.gcsMetaPath, metaJson, { contentType: "application/json" });
      }
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.rename(temp, paths.localPath);
      await fs.promises.writeFile(paths.localMetaPath, metaJson, "utf8");
      return { digest, bytes, mediaType, path: paths.localPath };
    } finally {
      await fs.promises.rm(temp, { force: true });
      await fs.promises.rm(check, { force: true });
    }
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const paths = this.resolveObjectPath(digest);
    if (!paths) return null;
    if (!this.immutableWrites) {
      try {
        const meta = parseMetadata(await fs.promises.readFile(paths.localMetaPath, "utf8"), digest);
        const actual = await hashFile(paths.localPath);
        if (actual.digest === digest && actual.bytes === meta.bytes) {
          return { digest, bytes: actual.bytes, mediaType: meta.mediaType, path: paths.localPath };
        }
      } catch (error) {
        if (!isMissing(error) && !(error instanceof ArtifactIntegrityError)) throw error;
      }
    }

    const remoteMeta = await this.driver.download(this.bucket, paths.gcsMetaPath);
    if (!remoteMeta) return null;
    const meta = parseMetadata(Buffer.from(remoteMeta.bytes).toString("utf8"), digest);
    if (this.immutableWrites) {
      const object = await this.driver.stat(this.bucket, paths.gcsPath);
      const expected = { digest, mediaType: meta.mediaType, bytes: String(meta.bytes) };
      const check = (content: typeof object) => {
        const marker = JSON.stringify({ digest, bytes: meta.bytes, mediaType: meta.mediaType, createdAt: content?.updated });
        if (!content || content.size !== meta.bytes || content.contentType !== meta.mediaType ||
          !content.metadata || Object.keys(content.metadata).length !== 3 ||
          Object.entries(expected).some(([key, value]) => content.metadata?.[key] !== value) ||
          remoteMeta.metadata.contentType !== "application/json" ||
          Object.keys(remoteMeta.metadata.metadata ?? {}).length !== 0 ||
          Buffer.from(remoteMeta.bytes).toString("utf8") !== marker) {
          throw new ArtifactIntegrityError(`Immutable object metadata mismatch for ${digest}`);
        }
      };
      check(object);
      try {
        const local = await hashFile(paths.localPath);
        if (local.digest === digest && local.bytes === meta.bytes) {
          return { digest, bytes: local.bytes, mediaType: meta.mediaType, path: paths.localPath };
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    }
    const temp = await this.tempPath();
    try {
      const result = await this.driver.downloadToFile(this.bucket, paths.gcsPath, temp);
      if (!result) throw new ArtifactIntegrityError(`Published object missing for ${digest}`);
      if (this.immutableWrites) {
        const metadata = result.metadata;
        if (result.size !== meta.bytes || result.contentType !== meta.mediaType ||
          !metadata || Object.keys(metadata).length !== 3 || metadata.digest !== digest ||
          metadata.mediaType !== meta.mediaType || metadata.bytes !== String(meta.bytes) ||
          Buffer.from(remoteMeta.bytes).toString("utf8") !== JSON.stringify({ digest, bytes: meta.bytes, mediaType: meta.mediaType, createdAt: result.updated })) {
          throw new ArtifactIntegrityError(`Immutable object changed while reading ${digest}`);
        }
      }
      const actual = await hashFile(temp);
      if (actual.digest !== digest || actual.bytes !== meta.bytes) throw new ArtifactIntegrityError(`Object failed verification for ${digest}`);
      await fs.promises.mkdir(path.dirname(paths.localPath), { recursive: true });
      await fs.promises.rename(temp, paths.localPath);
      await fs.promises.writeFile(paths.localMetaPath, JSON.stringify(meta), "utf8");
      return { digest, bytes: actual.bytes, mediaType: meta.mediaType, path: paths.localPath };
    } finally {
      await fs.promises.rm(temp, { force: true });
    }
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    try {
      return (await this.get(digest)) !== null;
    } catch (error) {
      if (error instanceof ArtifactIntegrityError) return false;
      throw error;
    }
  }
}
