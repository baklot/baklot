import { operationCapFor } from "../../../../core/src/operation-class-settings.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { reservationPath, validateReservationBudgetKind, type Reservation } from "../budget-state.ts";
import { readOperationClassSettingsInTransaction } from "../operation-class-settings.ts";
import { ledgerAmounts } from "../operation-ledger.ts";
import { hostedActionOperationIndexPath, readActionOperationIndexInTransaction, verifyPreparedActionOperationMembershipInTransaction, type ActionOperationIndex, type PreparedActionOperationMembership } from "../operation-index.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { hostedOperationPath } from "../operation-paths.ts";
import type { ProviderOperation } from "../operation-state.ts";
import { hostedActionPath, StateConflict, type Action, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { assertStudioAssetGenerationRequestCurrent, type StudioAssetGenerationRequest } from "./asset-generation-request.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { assertStudioAssetRights } from "./production-rights.ts";
import { readStudioAssetFee, sameStudioAssetFeeValue as same, studioAssetFeeDecisionSchema, studioAssetFeePath, studioAssetFeeQuoteSchema, verifyStudioAssetFeeApprovalInTransaction, type StudioAssetFee, type StudioAssetFeeIdentity, type StudioAssetFeeQuote } from "./asset-fee-record.ts";

export type StudioAssetFeeDecisionInput = { readonly actionId: string; readonly revision: number; readonly maximumMicros: number; readonly actId: string; readonly atMs: number; readonly membership?: PreparedActionOperationMembership };
export type StudioAssetFeePreparation = { readonly fee: StudioAssetFee; commit(): void };

function identityOf(request: StudioAssetGenerationRequest): StudioAssetFeeIdentity {
 return { requestId: request.requestId, actionId: request.actionId, logicalStepId: request.logicalStepId, inputDigest: request.inputDigest,
  scope: { kind: "project", id: request.assetRef.projectId }, resultArtifactId: request.resultArtifactId, attempt: request.attempt, assetRef: request.assetRef };
}
function object(value: unknown): Record<string, unknown> | null {
 return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
async function currentRequest(tx: StateTransaction, accountId: string, identity: StudioAssetFeeIdentity): Promise<StudioAssetGenerationRequest> {
 const request = await assertStudioAssetGenerationRequestCurrent(tx, accountId, identity.requestId);
 if (!same(identityOf(request), identity)) throw new StateConflict("asset fee request moved");
 return request;
}
async function currentCap(tx: StateTransaction, accountId: string, operationClass: OperationClass, maximumMicros: number): Promise<void> {
 const cap = operationCapFor(await readOperationClassSettingsInTransaction(tx, accountId), operationClass);
 if (cap.kind !== "set" || cap.maxOperationMicroUsd < maximumMicros) throw new StateConflict("operation cap unavailable or changed");
}

async function verifyOrdinal(tx: StateTransaction, accountId: string, request: StudioAssetGenerationRequest, operation: ProviderOperation): Promise<void> {
 const action = await tx.get<Action>(hostedActionPath(accountId, request.actionId));
 const payload = object(action?.payload);
 if (!payload || !Number.isSafeInteger(operation.admissionOrdinal) || operation.admissionOrdinal !== payload.expectedOrdinal) throw new StateConflict("asset fee admission ordinal moved");
}

type FeeOperation = ProviderOperation & { readonly catalogRevision?: string; readonly scope?: { readonly kind: string; readonly id: string } | null };
function verifyPricedOperation(fee: StudioAssetFee, operation: FeeOperation): void {
 const quote = fee.quote, identity = fee.identity;
 if (operation.productionId !== STUDIO_LIBRARY_PRODUCTION_ID || operation.parentActionId !== identity.actionId || operation.logicalStepId !== identity.logicalStepId ||
  operation.inputBindingDigest !== quote.requestDigest || operation.operationClass !== quote.operationClass || operation.provider !== quote.provider || operation.model !== quote.model ||
  operation.endpointId !== quote.endpointId || operation.requestDigest !== quote.requestDigest || operation.transportDigest !== quote.transportDigest ||
  operation.quoteSource !== quote.quoteSource || operation.catalogRevision !== quote.catalogRevision || operation.quoteKind !== "bounded" ||
  !Number.isSafeInteger(operation.maximumMicros) || operation.maximumMicros < 1 || operation.maximumMicros > quote.maximumMicros ||
  operation.stationId !== undefined || operation.scope?.kind !== "project" || operation.scope.id !== identity.assetRef.projectId) {
  throw new StateConflict("asset fee priced request changed");
 }
}

/** Verify the complete, digest-fenced action history before counting any fee liability. */
async function history(tx: StateTransaction, accountId: string, fee: StudioAssetFee, membership: PreparedActionOperationMembership | undefined, mode: "admit" | "dispatch" | "decline" | "writeoff", activeId?: string): Promise<number> {
 const indexPath = hostedActionOperationIndexPath(accountId, fee.identity.actionId);
 const raw = await tx.get<ActionOperationIndex>(indexPath);
 if (raw === null) {
  if (fee.historyOperationIds.length !== 0 || membership !== undefined || activeId !== undefined) throw new StateConflict("asset fee operation history unavailable");
  return 0;
 }
 const head = await readActionOperationIndexInTransaction(tx, accountId, STUDIO_LIBRARY_PRODUCTION_ID, fee.identity.actionId);
 if (head.count !== fee.historyOperationIds.length) throw new StateConflict("asset fee operation history moved");
 if (head.count > 0) {
  if (membership === undefined || membership.head.actionId !== fee.identity.actionId || membership.head.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) throw new StateConflict("asset fee operation history unavailable");
  await verifyPreparedActionOperationMembershipInTransaction(tx, accountId, membership);
  if (!same(membership.operationIds, fee.historyOperationIds)) throw new StateConflict("asset fee operation history moved");
 } else if (membership !== undefined) {
  if (membership.head.actionId !== fee.identity.actionId || membership.head.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) throw new StateConflict("asset fee operation history unavailable");
  await verifyPreparedActionOperationMembershipInTransaction(tx, accountId, membership);
  if (membership.operationIds.length !== 0) throw new StateConflict("asset fee operation history moved");
 }
 const currentIds = new Set(fee.approval?.operationIds ?? []);
 const counts: Record<ProviderOperation["state"], number> = { reserved: 0, dispatching: 0, acknowledged: 0, result_ready: 0, settled: 0, unknown: 0, not_submitted: 0 };
 let used = 0, activeCount = 0;
 for (const [ordinal, id] of fee.historyOperationIds.entries()) {
  const operation = await tx.get<FeeOperation>(hostedOperationPath(accountId, id));
  const reservation = await tx.get<Reservation>(reservationPath(accountId, id));
  if (!operation || operation.id !== id || operation.indexOrdinal !== ordinal || operation.productionId !== STUDIO_LIBRARY_PRODUCTION_ID || operation.parentActionId !== fee.identity.actionId || operation.logicalStepId !== fee.identity.logicalStepId ||
   !reservation || reservation.actionId !== id || reservation.productionId !== STUDIO_LIBRARY_PRODUCTION_ID || reservation.maximumMicros !== operation.maximumMicros) throw new StateConflict("asset fee accounting unavailable");
  validateReservationBudgetKind(reservation);
  const ref = reservation.feeApproval;
  if (!ref || ref.actionId !== fee.identity.actionId || ref.revision > fee.revision || (ref.revision === fee.revision) !== currentIds.has(id)) throw new StateConflict("asset fee reservation mismatch");
  validateAccountedOperation(operation, reservation);
  if (!Object.hasOwn(counts, operation.state)) throw new StateConflict("asset fee operation state invalid");
  counts[operation.state]++;
  const amounts = ledgerAmounts(reservation);
  const isActive = id === activeId;
  if (isActive) {
   const permitted = mode === "dispatch"
    ? (operation.state === "reserved" && operation.dispatchNonce === null && operation.dispatchConsumed !== true) || (operation.state === "dispatching" && operation.dispatchNonce !== null && operation.dispatchConsumed === false)
    : mode === "writeoff" && ["dispatching", "acknowledged", "result_ready", "unknown"].includes(operation.state);
   if (!permitted || reservation.status !== "reserved" || ref.revision !== fee.revision) throw new StateConflict("asset fee operation unavailable");
   verifyPricedOperation(fee, operation);
   activeCount++;
  } else if (mode === "decline" && (operation.state === "reserved" || (operation.state === "dispatching" && operation.dispatchConsumed === false))) {
   if (ref.revision !== fee.revision || (operation.state === "reserved" && (operation.dispatchNonce !== null || operation.dispatchConsumed === true)) ||
    (operation.state === "dispatching" && operation.dispatchNonce === null)) throw new StateConflict("asset fee operation unavailable");
   activeCount++;
  } else {
   if ((operation.state !== "settled" && operation.state !== "not_submitted") || reservation.status !== "settled" || reservation.accounting?.basis === "metered_list_price") throw new StateConflict("an earlier request may have been submitted");
   if (mode === "decline" && (operation.state !== "not_submitted" || amounts.spentMicros !== 0)) throw new StateConflict("submitted work cannot be declined");
  }
  if (currentIds.has(id)) {
   used += amounts.spentMicros + amounts.reservedMicros;
   if (!Number.isSafeInteger(used)) throw new StateConflict("asset fee accounting overflow");
  }
 }
 for (const state of Object.keys(counts) as ProviderOperation["state"][]) if (counts[state] !== head.stateCounts[state]) throw new StateConflict("asset fee operation history moved");
 if (((mode === "dispatch" || mode === "writeoff") && activeCount !== 1) || ((mode === "admit" || mode === "decline") && activeCount > 1)) throw new StateConflict("asset fee operation unavailable");
 return used;
}

async function priorHistory(tx: StateTransaction, accountId: string, actionId: string, fee: StudioAssetFee | null, membership: PreparedActionOperationMembership | undefined): Promise<number> {
 if (fee !== null) return history(tx, accountId, fee, membership, "admit");
 const existing = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, actionId));
 if (existing === null) {
  if (membership !== undefined) throw new StateConflict("asset fee operation history unavailable");
  return 0;
 }
 const head = await readActionOperationIndexInTransaction(tx, accountId, STUDIO_LIBRARY_PRODUCTION_ID, actionId);
 if (head.count !== 0) throw new StateConflict("asset fee operation history unavailable");
 if (membership !== undefined) {
  if (membership.head.actionId !== actionId || membership.head.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) throw new StateConflict("asset fee operation history unavailable");
  await verifyPreparedActionOperationMembershipInTransaction(tx, accountId, membership);
  if (membership.operationIds.length !== 0) throw new StateConflict("asset fee operation history moved");
 }
 return 0;
}

/** Read and fence all prior liabilities before pricing the next request. */
export async function verifyStudioAssetFeeHistoryInTransaction(tx: StateTransaction, accountId: string, input: { readonly actionId: string; readonly membership?: PreparedActionOperationMembership }): Promise<{ readonly fee: StudioAssetFee | null; readonly usedMicros: number }> {
 const fee = await readStudioAssetFee(tx, accountId, input.actionId);
 if (fee !== null) {
  if (fee.declined !== null) throw new StateConflict("asset fee is declined");
  await currentRequest(tx, accountId, fee.identity);
 }
 return { fee, usedMicros: await priorHistory(tx, accountId, input.actionId, fee, input.membership) };
}

/** Quote preparation derives every asset field from the current server-owned generation request. */
export async function prepareStudioAssetFeeQuoteInTransaction(tx: StateTransaction, accountId: string, input: { readonly requestId: string; readonly quote: StudioAssetFeeQuote; readonly expectedRevision: number | null; readonly membership?: PreparedActionOperationMembership }): Promise<StudioAssetFeePreparation> {
 const parsed = studioAssetFeeQuoteSchema.safeParse(input.quote);
 if (!parsed.success || parsed.data.operationClass !== "still-edit") throw new StateConflict("invalid asset fee quote");
 const request = await assertStudioAssetGenerationRequestCurrent(tx, accountId, input.requestId);
 const identity = identityOf(request), path = studioAssetFeePath(accountId, request.actionId);
 const previous = await readStudioAssetFee(tx, accountId, request.actionId);
 if ((previous?.revision ?? null) !== input.expectedRevision) throw new StateConflict("asset fee revision moved");
 if (previous !== null && (!same(previous.identity, identity) || previous.declined !== null)) throw new StateConflict("asset fee request moved or declined");
 await currentCap(tx, accountId, parsed.data.operationClass, parsed.data.maximumMicros);
 await priorHistory(tx, accountId, request.actionId, previous, input.membership);
 if (previous !== null && same(previous.quote, parsed.data)) return { fee: previous, commit() {} };
 const revision = (previous?.revision ?? 0) + 1;
 if (!Number.isSafeInteger(revision)) throw new StateConflict("asset fee revision overflow");
 const fee: StudioAssetFee = { format: "studio-asset-fee-v1", identity, revision, quote: parsed.data, historyOperationIds: previous?.historyOperationIds ?? [], approval: null, declined: null };
 assertStateMutationBudget([fee]);
 return { fee, commit() { if (previous === null) tx.create(path, fee); else tx.set(path, fee); } };
}

/** Only the passkey-verified owner-act transaction may commit this preparation. */
export async function prepareStudioAssetFeeApprovalInTransaction(tx: StateTransaction, accountId: string, input: StudioAssetFeeDecisionInput): Promise<StudioAssetFeePreparation> {
 const fee = await readStudioAssetFee(tx, accountId, input.actionId);
 if (fee === null || fee.revision !== input.revision || fee.quote.maximumMicros !== input.maximumMicros || fee.approval !== null || fee.declined !== null || !studioAssetFeeDecisionSchema.safeParse({ revision: input.revision, maximumMicros: input.maximumMicros, actId: input.actId, atMs: input.atMs }).success) throw new StateConflict("asset fee approval moved");
 const request = await currentRequest(tx, accountId, fee.identity);
 // The owner signs for a make whose source the grants on record still cover; a withdrawal stops the approval before it is written.
 await assertStudioAssetRights(tx, accountId, request, input.atMs);
 await currentCap(tx, accountId, fee.quote.operationClass, fee.quote.maximumMicros);
 await history(tx, accountId, fee, input.membership, "admit");
 const approved: StudioAssetFee = { ...fee, approval: { revision: fee.revision, maximumMicros: fee.quote.maximumMicros, actId: input.actId, atMs: input.atMs, operationIds: [] } };
 assertStateMutationBudget([approved]);
 return { fee: approved, commit() { tx.set(studioAssetFeePath(accountId, input.actionId), approved); } };
}

/** A decline blocks future sends but leaves any unconsumed reservation and slot for normal cancellation. */
export async function prepareStudioAssetFeeDeclineInTransaction(tx: StateTransaction, accountId: string, input: StudioAssetFeeDecisionInput): Promise<StudioAssetFeePreparation> {
 const fee = await readStudioAssetFee(tx, accountId, input.actionId);
 if (fee === null || fee.revision !== input.revision || fee.quote.maximumMicros !== input.maximumMicros || fee.declined !== null || !studioAssetFeeDecisionSchema.safeParse({ revision: input.revision, maximumMicros: input.maximumMicros, actId: input.actId, atMs: input.atMs }).success) throw new StateConflict("asset fee decline moved");
 await currentRequest(tx, accountId, fee.identity);
 await history(tx, accountId, fee, input.membership, "decline");
 const declined: StudioAssetFee = { ...fee, declined: { revision: fee.revision, maximumMicros: fee.quote.maximumMicros, actId: input.actId, atMs: input.atMs } };
 assertStateMutationBudget([declined]);
 return { fee: declined, commit() { tx.set(studioAssetFeePath(accountId, input.actionId), declined); } };
}


/** Reserve only after the current request, owner decision, cap and complete operation history are fenced. */
export async function prepareStudioFeeReservationInTransaction(tx: StateTransaction, accountId: string, input: { readonly requestId: string; readonly operation: ProviderOperation; readonly membership?: PreparedActionOperationMembership }): Promise<{ readonly reservation: Reservation; commit(): void }> {
 const request = await assertStudioAssetGenerationRequestCurrent(tx, accountId, input.requestId);
 const fee = await readStudioAssetFee(tx, accountId, request.actionId);
 if (fee === null || !same(fee.identity, identityOf(request))) throw new StateConflict("asset fee is not approved");
 const approval = await verifyStudioAssetFeeApprovalInTransaction(tx, accountId, fee);
 verifyPricedOperation(fee, input.operation);
 await verifyOrdinal(tx, accountId, request, input.operation);
 await currentCap(tx, accountId, fee.quote.operationClass, input.operation.maximumMicros);
 const used = await history(tx, accountId, fee, input.membership, "admit");
 if (!/^operation-[a-f0-9]{64}$/.test(input.operation.id) || input.operation.indexOrdinal !== fee.historyOperationIds.length ||
  input.operation.state !== "reserved" || input.operation.dispatchNonce !== null || input.operation.dispatchConsumed === true ||
  input.operation.providerJobId !== null || input.operation.acknowledgementDigest !== null || input.operation.resultDigest !== null || input.operation.actualMicros !== null ||
  input.operation.costEvidenceDigest !== null || input.operation.accounting?.schema !== 1 || input.operation.accounting.basis !== "pending") {
  throw new StateConflict("asset fee operation unavailable");
 }
 if (!Number.isSafeInteger(used + input.operation.maximumMicros) || used + input.operation.maximumMicros > approval.maximumMicros) throw new StateConflict("asset fee ceiling exceeded");
 if (fee.historyOperationIds.includes(input.operation.id)) throw new StateConflict("asset fee operation already admitted");
 const path = reservationPath(accountId, input.operation.id);
 if (await tx.get<Reservation>(path)) throw new StateConflict("reservation already exists");
 const reservation: Reservation = { actionId: input.operation.id, productionId: STUDIO_LIBRARY_PRODUCTION_ID, maximumMicros: input.operation.maximumMicros, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" }, feeApproval: { actionId: request.actionId, revision: fee.revision } };
 const next: StudioAssetFee = { ...fee, historyOperationIds: [...fee.historyOperationIds, input.operation.id], approval: { ...approval, operationIds: [...approval.operationIds, input.operation.id] } };
 assertStateMutationBudget([reservation, next]);
 return { reservation, commit() { tx.create(path, reservation); tx.set(studioAssetFeePath(accountId, request.actionId), next); } };
}

/** The permit must re-read the current request, owner act, fee disposition and liability before each send. */
export async function verifyStudioFeeDispatchInTransaction(tx: StateTransaction, accountId: string, input: { readonly requestId: string; readonly operation: ProviderOperation; readonly membership?: PreparedActionOperationMembership }): Promise<void> {
 const request = await assertStudioAssetGenerationRequestCurrent(tx, accountId, input.requestId);
 const fee = await readStudioAssetFee(tx, accountId, request.actionId);
 if (fee === null || !same(fee.identity, identityOf(request))) throw new StateConflict("asset fee is not approved");
 const approval = await verifyStudioAssetFeeApprovalInTransaction(tx, accountId, fee);
 verifyPricedOperation(fee, input.operation);
 await verifyOrdinal(tx, accountId, request, input.operation);
 await currentCap(tx, accountId, fee.quote.operationClass, input.operation.maximumMicros);
 if (!approval.operationIds.includes(input.operation.id)) throw new StateConflict("asset fee operation is not approved");
 if (await history(tx, accountId, fee, input.membership, "dispatch", input.operation.id) > approval.maximumMicros) throw new StateConflict("asset fee ceiling exceeded");
}

/** Owner write-offs additionally prove the liability belongs to this approved fee and indexed action. */
export async function verifyStudioFeeWriteOffInTransaction(tx: StateTransaction, accountId: string, input: { readonly operationId: string; readonly operation: ProviderOperation; readonly membership: PreparedActionOperationMembership }): Promise<void> {
 if (input.operation.id !== input.operationId) throw new StateConflict("asset fee operation identity mismatch");
 const fee = await readStudioAssetFee(tx, accountId, input.operation.parentActionId);
 if (fee === null) throw new StateConflict("asset fee is not approved");
 const approval = await verifyStudioAssetFeeApprovalInTransaction(tx, accountId, fee);
 verifyPricedOperation(fee, input.operation);
 if (!approval.operationIds.includes(input.operationId)) throw new StateConflict("asset fee operation is not approved");
 if (await history(tx, accountId, fee, input.membership, "writeoff", input.operationId) > approval.maximumMicros) throw new StateConflict("asset fee ceiling exceeded");
}
