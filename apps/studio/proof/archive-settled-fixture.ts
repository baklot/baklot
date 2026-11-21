import { ArchiveResumeObserver } from "./archive-resume-observer.ts";
import { productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { appendOperationLedgerEntry } from "../../../packages/pipeline/src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../../packages/pipeline/src/hosted/operation-state.ts";
import { hostedActionPath, type Action } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";

/** The settled metered-debit input in resume-hold.test.ts, applied only to a fresh local proof production. */
export async function installSettledMeteredFixture(db: ArchiveResumeObserver, address: StudioAddress, now: number): Promise<void> {
  if (!(db instanceof ArchiveResumeObserver)) throw new Error("settled debit fixture requires the local memory observer");
  const operationId = "settled-metered";
  const actionId = "prior-action";
  const accounting = { schema: 1 as const, basis: "metered_list_price" as const, provisionalMicros: 45_000 };
  await db.transaction(async (tx) => {
    const budget = await tx.get<Budget>(productionBudgetPath(address.accountId, address.productionId));
    if (budget === null || budget.spentMicros !== 0 || budget.reservedMicros !== 0) throw new Error("settled debit fixture requires a fresh budget");
    const append = await appendOperationLedgerEntry(tx, address.accountId, address.productionId, {
      operationId, actionId, operationClass: "agent-authoring", stationId: null, createdAtMs: now - 2_000,
    });
    const operation: ProviderOperation = {
      id: operationId, productionId: address.productionId, parentActionId: actionId, logicalStepId: "prior-step", inputBindingDigest: "binding",
      provider: "fixture", model: "fixture", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50_000,
      state: "settled", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: "result",
      costEvidenceDigest: "usage-evidence", actualMicros: null, accounting, createdAtMs: now - 2_000,
    };
    const reservation: Reservation = {
      actionId: operationId, productionId: address.productionId, maximumMicros: 50_000, status: "settled",
      actualMicros: null, settlementEvidence: "usage-evidence", accounting, productionOnly: true,
    };
    const action: Action = {
      id: actionId, productionId: address.productionId, kind: "studio.generate", paid: false, payload: {}, fingerprint: actionId,
      status: "succeeded", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: now - 2_000, updatedAtMs: now - 2_000, result: null,
    };
    tx.create(hostedActionPath(address.accountId, actionId), action);
    tx.create(hostedOperationPath(address.accountId, operationId), operation);
    tx.create(reservationPath(address.accountId, operationId), reservation);
    tx.set(productionBudgetPath(address.accountId, address.productionId), { ...budget, limitMicros: 45_000, spentMicros: 45_000, reservedMicros: 0 });
    append.commit();
  });
}
