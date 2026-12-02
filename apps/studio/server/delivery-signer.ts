import type { Storage } from "@google-cloud/storage";
import type { GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import type { StudioDeliverySigner } from "../../../packages/pipeline/src/hosted/studio/delivery-ports.ts";
import { studioStoredBytesOf, studioStoredObjectPath } from "../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";

/** What a browser saves the file as. Quotes, backslashes and anything outside printable ASCII cannot sit inside the header's quoted string. */
export function downloadDisposition(filename: string): string {
  return `attachment; filename="${filename.replace(/[^\x20-\x7e]|["\\]/g, "_")}"`;
}

/**
 * The deployed studio's signer. It reads the bucket through the media driver (the same reads the delivery job makes) and signs through the runtime's
 * own identity: a V4 address for exactly one generation of exactly one object, to be opened as an attachment under the file's name and type.
 * A failure to sign is one fixed error: what the platform's client throws can carry the address, and none of that leaves here.
 */
export function cloudDeliverySigner(input: { readonly bucket: string; readonly storage: Storage; readonly driver: GcsStorageDriver }): StudioDeliverySigner {
  return {
    ...studioStoredBytesOf(input.driver, input.bucket),
    async sign(request) {
      const path = studioStoredObjectPath(request.digest);
      if (path === null || !/^[1-9][0-9]*$/.test(request.generation) || !Number.isSafeInteger(request.expiresAtMs)) throw new Error("signing failed");
      try {
        const [url] = await input.storage.bucket(input.bucket).file(path, { generation: request.generation }).getSignedUrl({
          version: "v4", action: "read", expires: request.expiresAtMs, queryParams: { generation: request.generation },
          responseDisposition: downloadDisposition(request.filename), responseType: request.mediaType,
        });
        return url;
      } catch {
        throw new Error("signing failed");
      }
    },
  };
}
