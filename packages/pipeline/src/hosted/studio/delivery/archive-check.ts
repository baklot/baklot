import type { AuditExport } from "../../../../../core/src/studio/audit-export.ts";
import type { ExportOutputs } from "../../../../../core/src/studio/delivery-work.ts";
import type { StudioStoredBytes } from "./stored-bytes.ts";

/**
 * The Digest check: every stored file the export names is looked up, its size compared with the one recorded, and the bytes of exactly the
 * generation found hashed and compared with the digest. A file that is not there is `missing`; a file of another size, or whose bytes hash to
 * another digest (or cannot be read whole at that generation), is `mismatched`. It reads and signs nothing else.
 */
export async function checkStudioAuditExportMedia(bytes: StudioStoredBytes, value: AuditExport, signal?: AbortSignal): Promise<Omit<ExportOutputs["check"], "request">> {
  const mismatched: string[] = [];
  const missing: string[] = [];
  let checked = 0;
  for (const file of value.media) {
    signal?.throwIfAborted();
    const found = await bytes.stat(file.digest);
    if (found === null) { missing.push(file.digest); continue; }
    checked += file.bytes;
    if (found.bytes !== file.bytes || await bytes.hash(file.digest, found.generation) !== file.digest) mismatched.push(file.digest);
  }
  return { files: value.media.length, bytes: checked, mismatched, missing };
}
