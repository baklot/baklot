/**
 * A read-only look at the studio's media bucket for one body, whatever grants exist. The bucket is content-addressed and shared by every account,
 * so a body or its marker can already be there for another production or for an interrupted attempt. The media store accepts one that is whole and
 * refuses one that conflicts, but only when it uploads, after the pages before it were written; an import asks here first, in its plan.
 *
 * The rules are the ones the artifact store applies (gcs-store.ts, immutableObject): the body's metadata names its digest, media type and size, its
 * bytes hash to its digest, and its marker is the exact JSON of its digest, size, media type and creation time. This reads and never writes.
 */
import { createHash } from "node:crypto";
import type { GcsObjectMetadata, GcsStorageDriver } from "../../../../../core/src/gcs-driver.ts";
import { STUDIO_MEDIA_PREFIX } from "../media-store.ts";

export interface ImportObjectProbe {
  /** Why the object at this digest would refuse an upload of `bytes`, or null when there is none or it is whole. */
  conflict(digest: string, bytes: Uint8Array, mediaType: string): Promise<string | null>;
}

const MARKER_MAX_BYTES = 4096;

function bodyConflict(info: GcsObjectMetadata, digest: string, bytes: Uint8Array, mediaType: string): string | null {
  const expected = { digest, mediaType, bytes: String(info.size) };
  if (info.size !== bytes.byteLength) return `a body of ${info.size} bytes is there, not ${bytes.byteLength}`;
  if (info.contentType !== mediaType || info.metadata === undefined || Object.keys(info.metadata).length !== 3
    || Object.entries(expected).some(([key, value]) => info.metadata?.[key] !== value)) return "the body there names another type, size or digest";
  return null;
}

export function createImportObjectProbe(driver: GcsStorageDriver, bucket: string): ImportObjectProbe {
  return {
    async conflict(digest, bytes, mediaType) {
      const hex = digest.slice(7);
      const body = `${STUDIO_MEDIA_PREFIX}/sha256/${hex.slice(0, 2)}/${hex}`;
      const marker = `${body}.meta.json`;
      const [info, markerInfo] = [await driver.stat(bucket, body), await driver.stat(bucket, marker)];
      if (info === null && markerInfo === null) return null;
      if (info !== null) {
        const wrong = bodyConflict(info, digest, bytes, mediaType);
        if (wrong !== null) return wrong;
        const stored = await driver.download(bucket, body);
        if (stored === null || `sha256:${createHash("sha256").update(stored.bytes).digest("hex")}` !== digest) return "the body there does not hash to its digest";
      }
      if (markerInfo === null) return null;
      if (info === null) return "a marker is there with no body, and an upload would make a body the marker does not match";
      if (markerInfo.size < 1 || markerInfo.size > MARKER_MAX_BYTES || markerInfo.contentType !== "application/json" || Object.keys(markerInfo.metadata ?? {}).length !== 0) return "the marker there is not a marker";
      const stored = await driver.download(bucket, marker);
      const expected = JSON.stringify({ digest, bytes: info.size, mediaType, createdAt: info.updated });
      return stored !== null && Buffer.from(stored.bytes).toString("utf8") === expected ? null : "the marker there does not match its body";
    },
  };
}
