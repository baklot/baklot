import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";

/**
 * Clean filesystem-based ArtifactStore for assembly tests.
 */
export class TestArtifactStore implements ArtifactStore {
  readonly baseDir: string;
  private readonly records = new Map<ArtifactDigest, { filePath: string; mediaType: string }>();

  constructor(baseDir: string) {
    this.baseDir = baseDir;
  }

  async put(source: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
    await fs.mkdir(this.baseDir, { recursive: true });

    let bytes: Uint8Array;
    let filePath: string;

    if (typeof source === "string" && (await fs.stat(source).catch(() => null))?.isFile()) {
      bytes = await fs.readFile(source);
      const hash = crypto.createHash("sha256").update(bytes).digest("hex");
      const digest = `sha256:${hash}` as ArtifactDigest;
      filePath = path.join(this.baseDir, `${hash}.bin`);
      await fs.copyFile(source, filePath);
      this.records.set(digest, { filePath, mediaType });
      return { digest, bytes: bytes.byteLength, mediaType, path: filePath };
    } else {
      bytes = typeof source === "string" ? new TextEncoder().encode(source) : source;
      const hash = crypto.createHash("sha256").update(bytes).digest("hex");
      const digest = `sha256:${hash}` as ArtifactDigest;
      filePath = path.join(this.baseDir, `${hash}.bin`);
      await fs.writeFile(filePath, bytes);
      this.records.set(digest, { filePath, mediaType });
      return { digest, bytes: bytes.byteLength, mediaType, path: filePath };
    }
  }

  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
    const rec = this.records.get(digest);
    if (!rec) return null;
    try {
      const stat = await fs.stat(rec.filePath);
      return {
        digest,
        bytes: stat.size,
        mediaType: rec.mediaType,
        path: rec.filePath,
      };
    } catch {
      return null;
    }
  }

  async verify(digest: ArtifactDigest): Promise<boolean> {
    const rec = this.records.get(digest);
    if (!rec) return false;
    try {
      const fileBytes = await fs.readFile(rec.filePath);
      const hash = crypto.createHash("sha256").update(fileBytes).digest("hex");
      const computed = `sha256:${hash}`;
      return computed === digest;
    } catch {
      return false;
    }
  }

  /**
   * Tamper with bytes on disk without updating the stored digest, simulating staleness.
   */
  async corrupt(digest: ArtifactDigest, newBytes: Uint8Array = new Uint8Array([0, 1, 2, 3])): Promise<void> {
    const rec = this.records.get(digest);
    if (!rec) {
      throw new Error(`Cannot corrupt non-existent digest: ${digest}`);
    }
    await fs.writeFile(rec.filePath, newBytes);
  }
}
