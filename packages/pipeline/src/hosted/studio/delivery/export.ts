import type { DeliveryWork, ExportOutputs } from "../../../../../core/src/studio/delivery-work.ts";
import { studioDigest, type StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import { StudioWorkStopped } from "../resume-hold.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { buildStudioAuditExport, STUDIO_AUDIT_EXPORT_MAX_BYTES } from "./archive.ts";
import { checkStudioAuditExportMedia } from "./archive-check.ts";
import { StudioDeliveryFailure } from "./failure.ts";
import { readStudioRelease } from "./release.ts";
import { studioExportFilename } from "./sidecars.ts";
import type { StudioStoredBytes } from "./stored-bytes.ts";
import {
  listStudioDeliveryWork, readLatestStudioDeliveryWork, studioDeliveryFencedDatabase, StudioDeliveryClaimLost, StudioDeliverySuperseded,
  type StudioDeliveryAct, type StudioDeliveryLease,
} from "./work.ts";

/**
 * What queues an export: a release recorded (one per release decision), a request from the owner (one per request), and Make again on Archive
 * (the latest export's inputs, so the same export is made again). Every other act queues none.
 */
export async function studioExportStart(rt: StudioRuntime, address: StudioAddress, act: StudioDeliveryAct): Promise<{ readonly inputDigest: string } | null> {
  switch (act.kind) {
    case "request": return { inputDigest: studioDigest({ export: "request", requestId: act.requestId }) };
    case "again": {
      if (act.stageId !== "archive") return null;
      const latest = await readLatestStudioDeliveryWork(rt.db, address, "export");
      return latest === null ? null : { inputDigest: latest.inputDigest };
    }
    case "decision": {
      if (loadStudioStageRegistry().byId[act.stageId]?.decision?.humanStage !== "package") return null;
      const release = await readStudioRelease(rt.db, address);
      return release !== null && act.ids.includes(release.decisionId) ? { inputDigest: studioDigest({ export: "release", decisionId: release.decisionId }) } : null;
    }
    default: return null;
  }
}

/** 1 plus the exports before this one that made a file: a failed or superseded export leaves no gap in the numbering. */
async function exportNumber(rt: StudioRuntime, address: StudioAddress, record: DeliveryWork): Promise<number> {
  let number = 1;
  for (const earlier of await listStudioDeliveryWork(rt.db, address)) {
    if (earlier.workId === record.workId) break;
    if (earlier.kind === "export" && earlier.state !== "failed" && earlier.state !== "superseded") number++;
  }
  return number;
}

/**
 * Builds the audit export of the production, checks every file it names against the bucket, stores it and answers its record. The builder reads
 * the production only; the bucket is read through the reader the job was given, which can stat and hash and cannot sign.
 */
export async function runStudioExportWork(rt: StudioRuntime, address: StudioAddress, record: DeliveryWork, lease: StudioDeliveryLease, bytes: StudioStoredBytes | null, options: { readonly maxBytes?: number } = {}): Promise<ExportOutputs> {
  if (bytes === null || !rt.media) throw new StudioDeliveryFailure("worker_unavailable", "The studio could not read its stored files.");
  await lease.assertHeld();
  const built = await buildStudioAuditExport(studioDeliveryFencedDatabase(rt.db, lease), address, { release: rt.release ?? STUDIO_GATE_RELEASE(), maxBytes: options.maxBytes ?? STUDIO_AUDIT_EXPORT_MAX_BYTES });
  const check = await checkStudioAuditExportMedia(bytes, built.value);
  await lease.assertHeld();
  const number = await exportNumber(rt, address, record);
  const name = studioExportFilename(built.title, number);
  const store = rt.media.store.artifactStore({ ...address, unitId: "deliver", operation: record.workId }, (tx) => lease.assertHeld(tx), { files: "publish" });
  let stored;
  try { stored = await store.put(built.bytes, "application/json"); }
  catch (error) {
    if (error instanceof StudioDeliveryClaimLost || error instanceof StudioDeliverySuperseded || error instanceof StudioWorkStopped) throw error;
    await lease.assertHeld();
    throw new StudioDeliveryFailure("store_failed", "the audit export could not be stored");
  }
  return { kind: "export", number, digest: stored.digest, bytes: stored.bytes, name, fence: built.fence, counts: built.counts, check: { ...check, request: built.request } };
}
