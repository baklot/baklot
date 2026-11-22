import { ArchiveResumeObserver } from "./archive-resume-observer.ts";
import { productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { appendOperationLedgerEntry } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { hostedActionPath, type Action } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { readStudioArchived, studioArchivedPath, STUDIO_ARCHIVED_FORMAT } from "../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { readStudioResumeHold, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";

/**
 * The unknown-outcome input from production-archive.test.ts, rebound to an already archived local production.
 * This represents a legacy archive and its matching ledger, reservation and budget, only in the proof's memory store.
 */
export async function installLegacyUnknownFixture(db: ArchiveResumeObserver, address: StudioAddress): Promise<void> {
  if (!(db instanceof ArchiveResumeObserver)) throw new Error("legacy proof input requires the local memory observer");
  const operationId = "settled-operation";
  const actionId = "settled-action";
  const amount = 125_000;
  const now = Date.UTC(2026, 10, 18, 12);
  await db.transaction(async (tx) => {
    const [entries, hold, budget] = await Promise.all([
      readStudioArchived(tx, address.accountId), readStudioResumeHold(tx, address),
      tx.get<Budget>(productionBudgetPath(address.accountId, address.productionId)),
    ]);
    const entry = entries.get(address.productionId);
    if (entry === undefined || hold === null || entry.holdId !== hold.holdId || budget === null
      || budget.spentMicros !== 0 || budget.reservedMicros !== 0) throw new Error("legacy fixture requires a fresh archived production");
    const ledger = await appendOperationLedgerEntry(tx, address.accountId, address.productionId, {
      operationId, actionId, operationClass: "shot-still", stationId: "sources", createdAtMs: now - 5_000,
    });
    const operation: ProviderOperation = {
      id: operationId, productionId: address.productionId, parentActionId: actionId, logicalStepId: "still-1", inputBindingDigest: "binding",
      provider: "fal", model: "fixture", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: amount,
      state: "unknown", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null,
      costEvidenceDigest: null, actualMicros: null, accounting: { schema: 1, basis: "pending" }, createdAtMs: now - 5_000,
    };
    const reservation: Reservation = {
      actionId: operationId, productionId: address.productionId, maximumMicros: amount, status: "reserved", actualMicros: null,
      settlementEvidence: null, accounting: { schema: 1, basis: "pending" },
    };
    const action: Action = {
      id: actionId, productionId: address.productionId, kind: "studio.generate", paid: false, payload: {}, fingerprint: actionId,
      status: "succeeded", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: now - 10_000, updatedAtMs: now - 10_000, result: null,
    };
    const legacy = [...entries.values()].map((item) => item.productionId === address.productionId
      ? { productionId: item.productionId, archivedAt: item.archivedAt, archivedBy: item.archivedBy } : item);
    tx.set(studioArchivedPath(address.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: legacy });
    tx.delete(studioResumeHoldPath(address));
    tx.create(hostedActionPath(address.accountId, actionId), action);
    tx.create(hostedOperationPath(address.accountId, operationId), operation);
    tx.create(reservationPath(address.accountId, operationId), reservation);
    tx.set(productionBudgetPath(address.accountId, address.productionId), { ...budget, reservedMicros: amount });
    ledger.commit();
  });
}
