import { createHash } from "node:crypto";
import type { GcsStorageDriver } from "../../../../../core/src/gcs-driver.ts";
import type { StudioDeliverySigner } from "../delivery-ports.ts";
import { STUDIO_MEDIA_PREFIX } from "../media-store.ts";

/** What can be read of a stored object without signing anything: its generation and size, and the digest of the bytes of one generation. */
export type StudioStoredBytes = Pick<StudioDeliverySigner, "stat" | "hash">;

const DIGEST = /^sha256:([a-f0-9]{64})$/;
const HASH_CHUNK_BYTES = 8 * 1024 * 1024;

/** The layout of the media store (`media-store.ts`): `store-v2/sha256/<first two hex>/<hex>` in the media bucket. Null for anything that is not a sha256 digest. */
export function studioStoredObjectPath(digest: string): string | null {
  const hex = DIGEST.exec(digest)?.[1];
  return hex === undefined ? null : `${STUDIO_MEDIA_PREFIX}/sha256/${hex.slice(0, 2)}/${hex}`;
}

/**
 * Reads stored media straight from the bucket, for a process that must check bytes and may not sign a URL.
 * `stat` is the object's current generation and size, or null. `hash` is the sha256 of exactly the named generation, read in 8 MiB ranges pinned
 * to it, or null when the object is missing, is now another generation, or a read is short. A read that finds the generation moved while it
 * ran is null as well, so a digest it returns is the digest of the bytes that generation held.
 */
export function studioStoredBytesOf(driver: GcsStorageDriver, bucket: string): StudioStoredBytes {
  return {
    async stat(digest) {
      const path = studioStoredObjectPath(digest);
      if (path === null) return null;
      const meta = await driver.stat(bucket, path);
      return meta === null ? null : { generation: String(meta.generation), bytes: meta.size };
    },
    async hash(digest, generation) {
      const path = studioStoredObjectPath(digest);
      const pinned = Number(generation);
      if (path === null || !/^[0-9]+$/.test(generation) || !Number.isSafeInteger(pinned) || pinned < 1) return null;
      const before = await driver.stat(bucket, path);
      if (before === null || String(before.generation) !== generation) return null;
      const hash = createHash("sha256");
      for (let offset = 0; offset < before.size; offset += HASH_CHUNK_BYTES) {
        const end = Math.min(before.size, offset + HASH_CHUNK_BYTES) - 1;
        const chunk = await driver.downloadRange(bucket, path, { start: offset, end }, pinned);
        if (chunk === null || chunk.byteLength !== end - offset + 1) return null;
        hash.update(chunk);
      }
      const after = await driver.stat(bucket, path);
      if (after === null || String(after.generation) !== generation || after.size !== before.size) return null;
      return `sha256:${hash.digest("hex")}`;
    },
  };
}
