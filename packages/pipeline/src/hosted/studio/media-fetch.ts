import { lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { StateConflict } from "../production-state.ts";
import type { StudioSpooledFile } from "./contract.ts";
import { STUDIO_MEDIA_MAX_BYTES } from "./media-store.ts";

/** The recorded operation and current claim that authorize a provider result download. */
export interface StudioMediaFetchBinding {
 readonly operationId: string;
 readonly operationClass: OperationClass;
 readonly provider: string;
 readonly model: string;
 readonly leaseExpiresAtMs: number;
}

/** The result cannot be safely fetched through the selected route. */
export class StudioMediaFetchRefused extends Error {
 readonly code = "media_fetch_refused";
 constructor(readonly detail: string) {
  super(detail);
  this.name = "StudioMediaFetchRefused";
 }
}

export type StudioMediaDownloader = (endpointId: string, url: string, binding: StudioMediaFetchBinding) => Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
export interface StudioMediaFetchState { refusal: StudioMediaFetchRefused | null }

/** Keep a broker refusal even when a transport catches or replaces the thrown error. */
export function bindStudioMediaFetch(endpoint: string, binding: StudioMediaFetchBinding, download: StudioMediaDownloader, state: StudioMediaFetchState): (endpointId: string, url: string) => Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }> {
 return async (endpointId, url) => {
  try {
   if (endpointId !== endpoint) throw new StudioMediaFetchRefused("The provider result route is unavailable.");
   return await download(endpointId, url, binding);
  } catch (error) {
   if (error instanceof StudioMediaFetchRefused) state.refusal = error;
   throw error;
  }
 };
}

/** Verify a trusted spool's declared size before handing its path to the artifact store. */
export async function checkedStudioSpooledFile(file: StudioSpooledFile): Promise<string> {
 if (!isAbsolute(file.path) || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.bytes > STUDIO_MEDIA_MAX_BYTES) throw new StateConflict("invalid provider result file");
 let stat;
 try { stat = await lstat(file.path); } catch { throw new StateConflict("provider result file unavailable"); }
 if (!stat.isFile() || stat.size !== file.bytes || (stat.mode & 0o077) !== 0) throw new StateConflict("provider result file size or permissions changed");
 return file.path;
}
