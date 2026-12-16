import { createHash, randomUUID } from "node:crypto";
import { BudgetRepository, productionBudgetPath, reservationPath, validateReservationBudgetKind, type Budget, type Reservation } from "./budget-state.ts";
import { validateAccountedOperation, type OperationAccounting, type VerifiedAccountingObservation } from "./operation-accounting.ts";
export type { OperationAccounting, VerifiedAccountingObservation };
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, studioGateRetryAuthorizes } from "./production-state.ts";
import type { Action, Json, Lease, Production, StateDatabase, StateTransaction } from "./production-state.ts";
import { hostedActionOperationIndexPath, prepareActionOperationMembership, prepareOperationIndexAppend, prepareOperationIndexTransition, readActionOperationIndexInTransaction, type ActionOperationIndex } from "./operation-index.ts";
import { hostedOperationPath } from "./operation-paths.ts";
import { parseOpenAIReviewReceipt } from "./review-receipt.ts";
import { isStudioState, STUDIO_ADMISSION, STUDIO_AGENT_WORK_ACTION_FORMAT, STUDIO_AGENT_WORK_ACTION_KIND, STUDIO_GATE_ACTION_KIND, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./studio/kind.ts";
import { assertStudioWorkActive, readStudioResumeBalance, readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, StudioWorkStopped } from "./studio/resume-hold.ts";
import { readAgentWork } from "./studio/agent-records.ts";
import { OPERATION_CLASSES, OPERATION_CLASS_IDS, type OperationClass } from "../../../core/src/operation-classes.ts";
import { atlasPollRoute } from "../../../core/src/atlas-poll-route.ts";
import { appendOperationLedgerEntry, type OperationLedgerLayer } from "./operation-ledger.ts";
import { isStudioChecks, isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./studio/library.ts";
import { prepareStudioFeeReservationInTransaction, verifyStudioFeeDispatchInTransaction } from "./studio/asset-fees.ts";
import { assertStudioProofAdmission } from "./studio/proof-policy.ts";
import { assertStudioGateInstrumentAuthority, assertStudioShotAcceptanceOrigin, prepareStudioCallBudgetCharge, type StudioGateInstrumentAuthority } from "./studio/call-budget.ts";
import type { StudioGateActionPayload } from "./studio/contract.ts";
export { hostedOperationPath } from "./operation-paths.ts";
export { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareActionOperationMembership, readActionOperationIndexInTransaction, verifyPreparedActionOperationMembershipInTransaction } from "./operation-index.ts";
export type { ActionOperationIndex, PreparedActionOperationMembership } from "./operation-index.ts";

/** Ordered arrays are significant: e.g. start and end reference plates differ. */
function canonical(value: Json): string {
 if (value === null || typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
 if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
 if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
 if (typeof value === "object" && value !== null && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)) return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key]!)}`).join(",")}}`;
 throw new Error("invalid JSON value");
}
export function operationInputDigest(value: Json): string { return createHash("sha256").update(canonical(value)).digest("hex"); }
function required(value: string, name: string): void {
 if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value, "utf8") > 500) throw new Error(`invalid ${name}`);
}
function assetGenerationRequestIdOf(action: OperationContext["action"]): string {
 const payload = action.payload;
 if (action.kind !== STUDIO_MEDIA_ACTION_KIND || typeof payload !== "object" || payload === null || Array.isArray(payload) || typeof payload["assetGenerationRequestId"] !== "string") {
  throw new StateConflict("asset generation request is unavailable");
 }
 return payload["assetGenerationRequestId"];
}
/** Ordinal 0 is the id every production has always had. Ordinal n of at least 1 is a studio-v1 re-admission
 * of the same logical step, with its own id. */
export function hostedOperationId(productionId: string, logicalStepId: string, admissionOrdinal: number): string {
 required(productionId, "production id"); required(logicalStepId, "logical step id");
 if (!Number.isSafeInteger(admissionOrdinal) || admissionOrdinal < 0) throw new Error("invalid admission ordinal");
 return admissionOrdinal === 0 ? `operation-${operationInputDigest([productionId, logicalStepId])}` : `operation-${operationInputDigest([productionId, logicalStepId, admissionOrdinal])}`;
}
/** Studio-v1 only. Written at `hostedOperationAdmissionPath`, created with the first operation and set on each advance. */
export interface OperationAdmission { format: "operation-admission-v1"; productionId: string; logicalStepId: string; ordinal: number; operationId: string }
export function hostedOperationAdmissionPath(accountId: string, productionId: string, logicalStepId: string): string {
 required(productionId, "production id"); required(logicalStepId, "logical step id");
 return `hostedAccounts/${hostedAccountKey(accountId)}/operationAdmissions/${Buffer.from(operationInputDigest([productionId, logicalStepId])).toString("base64url")}`;
}
function studioProduction(production: Production | null): boolean {
 const state = production?.state;
 return isStudioLibrary(production) || isStudioChecks(production) || (typeof state === "object" && state !== null && !Array.isArray(state) && state.hostedAdmission === STUDIO_ADMISSION);
}
function admissionRecord(value: OperationAdmission | null, request: Pick<BeginOperationRequest, "productionId" | "logicalStepId">): OperationAdmission | null {
 if (value === null) return null;
 if (value.format !== "operation-admission-v1" || value.productionId !== request.productionId || value.logicalStepId !== request.logicalStepId || !Number.isSafeInteger(value.ordinal) || value.ordinal < 0 || value.operationId !== hostedOperationId(request.productionId, request.logicalStepId, value.ordinal)) throw new StateConflict("invalid operation admission");
 return value;
}
function sameAdmission(a: OperationAdmission | null, b: OperationAdmission | null): boolean {
 if (a === null || b === null) return a === b;
 return canonical(a as unknown as Json) === canonical(b as unknown as Json);
}
/** The ordinal a studio-v1 step is admitted under. A live admission holds its ordinal. A not_submitted operation,
 * or a settled one under another binding, advances to the next ordinal, whatever its parent action. */
async function studioAdmissionOrdinal(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<BeginOperationRequest, "inputBindingDigest">, admission: OperationAdmission | null): Promise<number> {
 if (!admission) return 0;
 const current = await reader.get<ProviderOperation>(hostedOperationPath(accountId, admission.operationId));
 if (!current) throw new StateConflict("operation admission has no operation");
 const advance = current.state === "not_submitted" || (current.state === "settled" && current.inputBindingDigest !== request.inputBindingDigest);
 return advance ? admission.ordinal + 1 : admission.ordinal;
}
/** The operation id a stored operation was admitted under. An operation with no admission ordinal is ordinal 0. */
export function expectedHostedOperationId(operation: Pick<ProviderOperation, "productionId" | "logicalStepId" | "admissionOrdinal">): string {
 return hostedOperationId(operation.productionId, operation.logicalStepId, operation.admissionOrdinal ?? 0);
}
/** The operation a step names now: its admission record's operation, else the ordinal-0 id. */
export async function currentHostedOperationId(reader: Pick<StateTransaction, "get">, accountId: string, productionId: string, logicalStepId: string): Promise<string> {
 const admission = admissionRecord(await reader.get<OperationAdmission>(hostedOperationAdmissionPath(accountId, productionId, logicalStepId)), { productionId, logicalStepId });
 return admission ? admission.operationId : hostedOperationId(productionId, logicalStepId, 0);
}
/** The ordinal that `beginOperation` admits this step under, from the same record and rules it reads. */
export async function nextStudioAdmissionOrdinal(reader: Pick<StateTransaction, "get">, accountId: string, request: Pick<BeginOperationRequest, "productionId" | "logicalStepId" | "inputBindingDigest">): Promise<number> {
 const admission = admissionRecord(await reader.get<OperationAdmission>(hostedOperationAdmissionPath(accountId, request.productionId, request.logicalStepId)), request);
 return studioAdmissionOrdinal(reader, accountId, request, admission);
}
/** Evidence captured by the trusted quote authority at admission, not inferred
 * from the current settings when a result is consumed. */
export interface ReviewEstimateConsent {
 version: 1; accountId: string; productionId: string; actionId: string;
 operation: "model_review"; subtype: string; settingsRevision: number; credentialRevision: number;
 provider: string; model: string; requestDigest: string; transportDigest: string;
 pricingEvidenceDigest: string; countEvidenceDigest: string; modelFactsDigest: string; settingsDigest: string;
 maximumMicros: number; allowEstimatedQuotes: true;
}
export function reviewEstimateConsentDigest(consent: ReviewEstimateConsent): string {
 return operationInputDigest(consent as unknown as Json);
}
export interface MediaEstimateConsent {
 version: 1; accountId: string; productionId: string; actionId: string;
 operation: string; capability: "image" | "video" | "speech" | "music";
 settingsRevision: number; settingsDigest: string; credentialRevision: number;
 provider: string; model: string; requestDigest: string; transportDigest: string;
 maximumMicros: number; allowEstimatedQuotes: true; estimateDigest: string;
}
export function mediaEstimateConsentDigest(consent: MediaEstimateConsent): string {
 return operationInputDigest(consent as unknown as Json);
}
export type EstimateConsent = ReviewEstimateConsent | MediaEstimateConsent;

export interface TrustedQuote {
 /** Studio generation records its class so a resumed poll routes the same work. Older operations do not carry it. */
 operationClass?: OperationClass;
 /** Trusted request identity used to resolve the accepted instrument slot during reservation. */
 shotInstrument?: StudioGateInstrumentAuthority;
 provider: string; model: string; credentialRevision: number;
 requestDigest: string; quoteDigest: string; maximumMicros: number;
 /** Estimate is a reservation amount, not a guarantee of the final charge. */
 quoteKind?: "bounded" | "estimate";
 quoteSource?: "attested" | "provider_quote" | "provider_facts" | "provider_estimate" | "account_estimate";
 /** Digest of the exact credential-free HTTP transport, prepared before quoting. */
 transportDigest?: string;
 /** Studio operations name their exact endpoint, e.g. `atlas.video` or `oxen.video`. Outbox operations omit it and use `provider`. */
 endpointId?: string;
 estimateConsent?: EstimateConsent;
 /** Studio admission only: the station whose budget the reservation also draws on. Absent on every other authority. */
 stationId?: string;
}
export interface ProviderOperation extends TrustedQuote {
 id: string; productionId: string; parentActionId: string; logicalStepId: string; inputBindingDigest: string;
 state: "reserved" | "dispatching" | "acknowledged" | "result_ready" | "settled" | "unknown" | "not_submitted";
 dispatchNonce: string | null; providerJobId: string | null; acknowledgementDigest: string | null;
 resultDigest: string | null; costEvidenceDigest: string | null; actualMicros: number | null;
 indexOrdinal?: number;
 admissionOrdinal?: number;
 /** The Studio epoch under which this operation was admitted; absent legacy records mean null. */
 workEpoch?: string | null;
 /** Immutable reviewed release whose balance funded this operation, if any. */
 releaseHoldId?: string;
 dispatchConsumed?: boolean;
 createdAtMs?: number;
 accounting?: OperationAccounting;
 notSubmittedReason?: "catalog_changed" | "greenlight_gone" | "listening_acceptance_gone";
}
export interface OperationContext { production: Production; action: Omit<Action, "payload" | "result"> & Partial<Pick<Action, "payload" | "result">>; lease: Lease; preparedAuthority?: unknown }
export interface OperationAuthority {
 /** Prepare controller content outside the transaction; the handle is produced
  * by trusted server code and revalidated by quote/dispatch inside the tx. */
 prepare?(input: { productionId: string; operationId: string; expectedRevision: number; lease: Lease; phase: "begin" | "observe" | "dispatch" | "poll" }): Promise<unknown>;
 /** Trusted server implementation checks current intent/reviews, credential metadata,
  * and resolves a bounded tariff. For model_review, rederive the current review
  * action and verify the exact input binding, request bytes, gate, evidence and
  * selected provider/model/credential revision. Read only; Firestore can retry. */
 quote(tx: StateTransaction, context: OperationContext & { logicalStepId: string; inputBindingDigest: string }): Promise<TrustedQuote>;
 /** Recheck the same authority, bindings and credential revision on dispatch or
  * model-review replay. */
 dispatch(tx: StateTransaction, context: OperationContext & { operation: ProviderOperation; phase?: "dispatch" | "poll" | "replay" }): Promise<void>;
 /** Verify final provider billing evidence or authoritative non-submission evidence. */
 cost(tx: StateTransaction, operation: ProviderOperation, evidenceDigest: string, kind: "result" | "not_submitted"): Promise<VerifiedAccountingObservation>;
}
export interface OperationOptions { maxClockSkewMs: number; clock?: () => number; authority: OperationAuthority; onSettled?: (tx: StateTransaction, settled: ProviderOperation) => Promise<() => void> }
export interface BeginOperationRequest { productionId: string; expectedRevision: number; lease: Lease; logicalStepId: string; inputBindingDigest: string }
export interface DispatchPermit { operationId: string; nonce: string }
/** Optional fences of a cancellation (studio). With neither set the cancellation is unchanged. */
export interface CancelReservedOptions {
 /** Runs first, inside the cancellation transaction. Throwing refuses the cancellation with no write. */
 readonly guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void>;
 /** Also cancels a dispatching operation whose permit was issued but not consumed, so no request was sent. */
 readonly unconsumedDispatch?: boolean;
 /**
  * Also cancels a dispatching operation whose permit was consumed, for the holder of that permit who proves its request never
  * reached the wire: the spend authority refused the scope's one HTTP request before it was made. The permit's nonce must match.
  * A recovery has no such proof and never sets it: a consumed permit it finds is a request that may have been sent.
  */
 readonly refusedBeforeWire?: DispatchPermit;
 /** Records why the cancellation ends in a retry: a catalog change requires a fresh admission; a greenlight that no longer stands ends the action as a hold that is asked for again. */
 readonly reason?: "catalog_changed" | "greenlight_gone" | "listening_acceptance_gone";
}
export interface OperationTransport { endpointId: string; url: string; method: string; bodyDigest: string }
export function operationTransportDigest(transport: OperationTransport): string {
 return operationInputDigest([transport.endpointId, transport.url, transport.method, transport.bodyDigest]);
}
export type OperationDisposition = "send" | "poll" | "reuse" | "held";
function disposition(operation: ProviderOperation): OperationDisposition {
 switch (operation.state) {
  case "reserved": return "send";
  case "acknowledged": return "poll";
  case "settled": return "reuse";
  default: return "held";
 }
}
const endpointIdPattern = /^[a-z0-9]+(\.[a-z0-9-]+)+$/;
function quoteValid(quote: TrustedQuote): void {
 required(quote.provider, "provider"); required(quote.model, "model"); required(quote.requestDigest, "request digest"); required(quote.quoteDigest, "quote digest");
 if (!Number.isSafeInteger(quote.credentialRevision) || quote.credentialRevision < 1 || !Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 1 || (quote.quoteKind !== undefined && quote.quoteKind !== "bounded" && quote.quoteKind !== "estimate")) throw new StateConflict("invalid trusted quote");
 if (quote.stationId !== undefined && (typeof quote.stationId !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(quote.stationId))) throw new StateConflict("invalid trusted quote");
 if (quote.endpointId !== undefined && (typeof quote.endpointId !== "string" || !endpointIdPattern.test(quote.endpointId))) throw new StateConflict("invalid trusted quote");
 if (quote.quoteSource !== undefined && !["attested", "provider_quote", "provider_facts", "provider_estimate", "account_estimate"].includes(quote.quoteSource)) throw new StateConflict("invalid trusted quote");
}

export function isReviewEstimateConsent(consent: EstimateConsent | undefined): consent is ReviewEstimateConsent {
 return !!consent && "subtype" in consent && consent.operation === "model_review";
}
export function isMediaEstimateConsent(consent: EstimateConsent | undefined): consent is MediaEstimateConsent {
 return !!consent && !("subtype" in consent) && typeof consent.operation === "string";
}

function validReviewEstimateConsent(accountId: string, operation: ProviderOperation, subtype: string): boolean {
 const c = operation.estimateConsent;
 if (!isReviewEstimateConsent(c)) return false;
 return c.version === 1 && c.allowEstimatedQuotes === true && c.accountId === accountId &&
  c.productionId === operation.productionId && c.actionId === operation.parentActionId && c.operation === "model_review" &&
  c.subtype === subtype && Number.isSafeInteger(c.settingsRevision) && c.settingsRevision > 0 &&
  c.credentialRevision === operation.credentialRevision && c.provider === operation.provider && c.model === operation.model &&
  c.requestDigest === operation.requestDigest && operation.inputBindingDigest === operation.requestDigest && c.transportDigest === operation.transportDigest &&
  c.maximumMicros === operation.maximumMicros && [c.pricingEvidenceDigest, c.countEvidenceDigest, c.modelFactsDigest, c.settingsDigest, c.transportDigest, c.requestDigest].every(v => typeof v === "string" && v.length > 0) &&
  operation.quoteDigest === reviewEstimateConsentDigest(c);
}
function validMediaEstimateConsent(accountId: string, operation: ProviderOperation, unitType: string): boolean {
 const c = operation.estimateConsent;
 if (!isMediaEstimateConsent(c)) return false;
 return c.version === 1 &&
  c.allowEstimatedQuotes === true &&
  c.accountId === accountId &&
  c.productionId === operation.productionId &&
  c.actionId === operation.parentActionId &&
  c.operation === unitType &&
  Number.isSafeInteger(c.settingsRevision) && c.settingsRevision > 0 &&
  typeof c.settingsDigest === "string" && c.settingsDigest.length > 0 &&
  c.credentialRevision === operation.credentialRevision &&
  c.provider === operation.provider &&
  c.model === operation.model &&
  c.requestDigest === operation.requestDigest &&
  operation.inputBindingDigest === operation.requestDigest &&
  c.transportDigest === operation.transportDigest &&
  c.maximumMicros === operation.maximumMicros &&
  c.estimateDigest === operation.quoteDigest;
}

/** Only server-recorded media generation results under explicit user estimate
 * consent may advance with unknown cost. Reservations remain held. */
export async function verifyPendingMediaResultInTransaction(tx: StateTransaction, input: {
 accountId: string; productionId: string; actionId: string; unitType: string;
 operationId: string; outputDigest: string;
}): Promise<ProviderOperation> {
 const operation = await tx.get<ProviderOperation>(hostedOperationPath(input.accountId, input.operationId));
 if (!operation || operation.id !== input.operationId || operation.productionId !== input.productionId || operation.parentActionId !== input.actionId ||
  operation.state !== "result_ready" || operation.quoteKind !== "estimate" || operation.actualMicros !== null || operation.costEvidenceDigest !== null ||
  !operation.dispatchNonce || operation.dispatchConsumed !== true || operation.resultDigest !== input.outputDigest || (!operation.providerJobId && !["elevenlabs.tts", "fal.flux"].includes(operation.provider)) ||
  !validMediaEstimateConsent(input.accountId, operation, input.unitType)) throw new StateConflict("pending media operation not authorized");
 const reservation = await tx.get<Reservation>(reservationPath(input.accountId, operation.id));
 if (!reservation || reservation.actionId !== operation.id || reservation.productionId !== input.productionId || reservation.status !== "reserved" ||
  reservation.maximumMicros !== operation.maximumMicros || reservation.actualMicros !== null || reservation.settlementEvidence !== null) throw new StateConflict("pending media reservation unavailable");
 validateReservationBudgetKind(reservation);
 if (reservation.feeApproval !== undefined) {
  if (reservation.feeApproval.actionId !== input.actionId) throw new StateConflict("pending media reservation unavailable");
 } else {
  const production = await tx.get<Budget>(productionBudgetPath(input.accountId, input.productionId));
  if (!production || !Number.isSafeInteger(production.reservedMicros) || production.reservedMicros < operation.maximumMicros) throw new StateConflict("pending media reservation unavailable");
 }
 return operation;
}

/** Only server-recorded, consumed review responses may advance with unknown cost.
 * Semantic challenge/result and content grants are verified by the caller. */
export async function verifyPendingReviewResultInTransaction(tx: StateTransaction, input: {
 accountId: string; productionId: string; actionId: string; subtype: string;
 operationId: string; resultDigest: string; requestDigest?: string;
}): Promise<ProviderOperation> {
 const operation = await tx.get<ProviderOperation>(hostedOperationPath(input.accountId, input.operationId));
 if (!operation || operation.id !== input.operationId || operation.productionId !== input.productionId || operation.parentActionId !== input.actionId ||
  operation.state !== "result_ready" || operation.quoteKind !== "estimate" || operation.actualMicros !== null || operation.costEvidenceDigest !== null ||
  !operation.dispatchNonce || operation.dispatchConsumed !== true || !operation.providerJobId || operation.resultDigest !== input.resultDigest ||
  (input.requestDigest !== undefined && operation.requestDigest !== input.requestDigest) || !validReviewEstimateConsent(input.accountId, operation, input.subtype)) throw new StateConflict("pending review operation not authorized");
 const path = `hostedAccounts/${hostedAccountKey(input.accountId)}/reviewResponses/${Buffer.from(operation.id).toString("base64url")}`;
 const saved = await tx.get<{ operationId: string; nonce: string; digest: string; response: { body: string; receipt: string; providerJobId: string } }>(path);
 if (!saved || saved.operationId !== operation.id || saved.nonce !== operation.dispatchNonce || saved.digest !== operation.resultDigest ||
  !saved.response || typeof saved.response.body !== "string" || !saved.response.body || typeof saved.response.receipt !== "string" || !saved.response.receipt ||
  Buffer.from(saved.response.receipt, "base64").toString("base64") !== saved.response.receipt || saved.response.providerJobId !== operation.providerJobId ||
  `sha256:${createHash("sha256").update(JSON.stringify(saved.response)).digest("hex")}` !== operation.resultDigest) throw new StateConflict("pending review response unavailable");
 if (operation.provider !== "openai.responses") throw new StateConflict("pending review receipt provider unsupported");
 try {
  const receipt = parseOpenAIReviewReceipt(Buffer.from(saved.response.receipt, "base64"));
  if (receipt.id !== operation.providerJobId || receipt.model !== operation.model || receipt.status !== "completed" || receipt.body !== saved.response.body) throw new Error("receipt mismatch");
 } catch { throw new StateConflict("pending review response receipt invalid"); }
 const reservation = await tx.get<Reservation>(reservationPath(input.accountId, operation.id));
 if (!reservation || reservation.actionId !== operation.id || reservation.productionId !== input.productionId || reservation.status !== "reserved" ||
  reservation.maximumMicros !== operation.maximumMicros || reservation.actualMicros !== null || reservation.settlementEvidence !== null) throw new StateConflict("pending review reservation unavailable");
 validateReservationBudgetKind(reservation);
 if (reservation.feeApproval !== undefined) {
  if (reservation.feeApproval.actionId !== input.actionId) throw new StateConflict("pending review reservation unavailable");
 } else {
  const production = await tx.get<Budget>(productionBudgetPath(input.accountId, input.productionId));
  if (!production || !Number.isSafeInteger(production.reservedMicros) || production.reservedMicros < operation.maximumMicros) throw new StateConflict("pending review reservation unavailable");
 }
 return operation;
}

/** The producer record supplies authority; a lease epoch only fences the claim. */
async function reviewedOperationRelease(tx: StateTransaction, accountId: string, productionId: string, action: OperationContext["action"], lease: Lease, now: number, skew: number): Promise<string | undefined> {
 const epoch = lease.workEpoch ?? null;
 const address = { accountId, productionId };
 const actionScope = studioReleaseScope(action, epoch);
 const payload = action.payload;
 if (action.studioWorkId !== undefined) {
  const work = await readAgentWork(tx, address, action.studioWorkId);
  if (!work || work.state !== "running" || work.executor !== "studio" || work.lease === null
   || work.lease.owner !== lease.owner || work.lease.claimId !== lease.claimId || work.lease.expiresAtMs <= now + skew || (work.lease.workEpoch ?? null) !== epoch) {
   throw new StateConflict("agent work operation provenance unavailable");
  }
  if (action.kind === STUDIO_AGENT_WORK_ACTION_KIND) {
   if (typeof payload !== "object" || payload === null || Array.isArray(payload)
    || payload["format"] !== STUDIO_AGENT_WORK_ACTION_FORMAT || payload["workId"] !== work.workId) throw new StateConflict("agent work action binding changed");
  } else if (action.kind !== STUDIO_GATE_ACTION_KIND || work.subject?.kind !== "gate" || work.subject.actionId !== action.id) {
   throw new StateConflict("agent work action binding changed");
  }
  const scope = studioReleaseScope(work, epoch);
  if (scope === null) {
   if ((actionScope !== null || action.studioWorkHandoff !== undefined)
    && !await studioGateRetryAuthorizes(tx, address, action as Action, work, epoch)) throw new StateConflict("agent action release provenance unavailable");
   return undefined;
  }
  const act = await readStudioReviewedRelease(tx, address, epoch);
  const reviewed = act?.agentWork.find((entry) => entry.workId === work.workId);
  if (!reviewed || reviewed.inputBindingDigest !== work.inputBindingDigest || reviewed.executor !== "studio") throw new StateConflict("reviewed agent work binding changed");
  if (action.authorizedEpoch === epoch) {
   if (action.releaseHoldId !== scope) throw new StateConflict("agent action release provenance unavailable");
  } else if (action.kind !== STUDIO_GATE_ACTION_KIND || work.subject?.kind !== "gate" || work.subject.actionId !== action.id) {
   throw new StateConflict("retained agent action is not a gate");
  }
  return scope;
 }
 if (epoch !== null && (action.kind === STUDIO_AGENT_WORK_ACTION_KIND || (action.kind === STUDIO_GATE_ACTION_KIND
  && typeof payload === "object" && payload !== null && !Array.isArray(payload) && payload["authority"] === "agent"))) {
  throw new StateConflict("agent work action binding unavailable");
 }
 if (action.kind === STUDIO_GATE_ACTION_KIND && typeof payload === "object" && payload !== null && !Array.isArray(payload)) {
  const gate = payload as unknown as StudioGateActionPayload;
  if (gate.authority === "instrument" && gate.cost === "judged" && gate.shotAcceptance !== undefined) {
   const accepted = await assertStudioShotAcceptanceOrigin(tx, address, gate.shotAcceptance, epoch);
   if ((action.authorizedEpoch ?? null) !== epoch
    && ((action.authorizedEpoch ?? null) !== accepted.authorizedEpoch || accepted.authorizedEpoch === epoch)) {
    throw new StateConflict("judged gate release provenance unavailable");
   }
   return accepted.authorizedEpoch !== epoch ? epoch ?? undefined : actionScope ?? undefined;
  }
 }
 const study = action.studioStudySource;
 if (study !== undefined) {
  const act = await readStudioReviewedRelease(tx, address, epoch);
  const named = act?.studies?.find((entry) => entry.stageId === study.stageId && entry.trigger === study.trigger
   && entry.jobs.some((job) => job.logicalStepId === study.logicalStepId && job.inputDigest === study.inputDigest));
  if (actionScope === null || action.authorizedEpoch !== epoch || action.releaseHoldId !== actionScope || action.kind !== "studio.media"
   || typeof payload !== "object" || payload === null || Array.isArray(payload) || payload["logicalStepId"] !== study.logicalStepId || payload["inputDigest"] !== study.inputDigest
   || named === undefined) {
   throw new StateConflict("study release provenance unavailable");
  }
  // The class the release names for this job: board studies for a storyboard release, proof-of-concept studies otherwise.
  if (payload["operationClass"] !== (named.stageId === "storyboard" ? "board-study" : "poc-study")) throw new StateConflict("study operation class does not match its release");
  return actionScope;
 }
 if (actionScope === null) return undefined;
 if (action.authorizedEpoch !== epoch || action.releaseHoldId !== actionScope) throw new StateConflict("renderer release provenance unavailable");
 const act = await readStudioReviewedRelease(tx, address, epoch);
 const origin = action.studioRendererSource;
 if (!origin || action.kind !== STUDIO_GENERATE_ACTION_KIND || typeof payload !== "object" || payload === null || Array.isArray(payload)
  || payload["format"] !== STUDIO_GENERATE_ACTION_FORMAT || payload["mode"] !== "transform"
  || payload["logicalStepId"] !== origin.logicalStepId || payload["inputDigest"] !== origin.inputDigest
  || !act?.rendererWaits.some((entry) => entry.logicalStepId === origin.logicalStepId && entry.actionId === origin.actionId && entry.inputDigest === origin.inputDigest)) {
  throw new StateConflict("renderer release provenance unavailable");
 }
 return actionScope;
}

/** A repository is scoped to the authenticated account, not request-supplied ownership.
 * Authority callbacks are server-owned and perform only transaction reads. */
export class OperationRepository {
 private readonly budget: BudgetRepository;
 private readonly clock: () => number;
 constructor(private readonly db: StateDatabase, private readonly accountId: string, private readonly options: OperationOptions) {
  hostedAccountKey(accountId);
  if (!Number.isSafeInteger(options.maxClockSkewMs) || options.maxClockSkewMs < 0 || !options.authority) throw new Error("invalid operation authority");
  this.budget = new BudgetRepository(db, accountId); this.clock = options.clock ?? Date.now;
 }
 private now(): number {
  const now = this.clock(); if (!Number.isSafeInteger(now) || now < 0) throw new Error("invalid server clock"); return now;
 }
 private async preflight(productionId: string, lease: Lease): Promise<void> {
  const production = await this.db.get<Production>(hostedProductionPath(this.accountId, productionId));
  if (production && isStudioState(production.state)) await assertStudioWorkActive(this.db, { accountId: this.accountId, productionId }, lease.workEpoch ?? null);
 }
 /** Legacy archive listings predate hold epochs. They may expose an already
  * settled result to the same live claim, but never admit or dispatch work. */
 private async archivedRecordedReplay(request: BeginOperationRequest): Promise<ProviderOperation | null> {
  return this.db.transaction(async (tx) => {
   const address = { accountId: this.accountId, productionId: request.productionId };
   const [production, action, fence] = await Promise.all([
    tx.get<Production>(hostedProductionPath(this.accountId, request.productionId)),
    tx.get<Action>(hostedActionPath(this.accountId, request.lease.actionId)),
    readStudioWorkFence(tx, address),
   ]);
   if (fence.state !== "archived" || fence.epoch !== null || (request.lease.workEpoch ?? null) !== null
    || !production || !isStudioState(production.state) || !Number.isSafeInteger(request.expectedRevision) || production.revision !== request.expectedRevision
    || request.lease.productionId !== request.productionId || !action || action.id !== request.lease.actionId || action.productionId !== request.productionId
    || action.kind === "model_review" || action.paid || production.status !== "active"
    || action.status !== "running" || action.owner !== request.lease.owner || action.claimId !== request.lease.claimId
    || action.epoch !== request.lease.epoch || (action.workEpoch ?? null) !== null || action.expiresAtMs === null || action.expiresAtMs !== request.lease.expiresAtMs
    || action.expiresAtMs <= this.now() + this.options.maxClockSkewMs) return null;
   const admission = admissionRecord(await tx.get<OperationAdmission>(hostedOperationAdmissionPath(this.accountId, request.productionId, request.logicalStepId)), request);
   const id = admission?.operationId ?? hostedOperationId(request.productionId, request.logicalStepId, 0);
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(this.accountId, id));
   if (!operation || operation.id !== id || operation.state !== "settled" || operation.productionId !== request.productionId
    || operation.parentActionId !== action.id || operation.logicalStepId !== request.logicalStepId
    || operation.inputBindingDigest !== request.inputBindingDigest || (operation.workEpoch ?? null) !== null
    || operation.releaseHoldId !== undefined || expectedHostedOperationId(operation) !== id) return null;
   const reservation = await tx.get<Reservation>(reservationPath(this.accountId, id));
   if (!reservation || reservation.actionId !== id || reservation.productionId !== operation.productionId
    || reservation.maximumMicros !== operation.maximumMicros || reservation.releaseHoldId !== undefined) return null;
   validateReservationBudgetKind(reservation);
   validateAccountedOperation(operation, reservation);
   await prepareOperationIndexTransition(tx, this.accountId, operation, operation.state);
   return operation;
  });
 }
 private async assertOperationActive(tx: StateTransaction, operation: ProviderOperation): Promise<void> {
  const production = await tx.get<Production>(hostedProductionPath(this.accountId, operation.productionId));
  if (production && isStudioState(production.state)) await assertStudioWorkActive(tx, { accountId: this.accountId, productionId: operation.productionId }, operation.workEpoch ?? null);
 }
 private async assertReleaseBacking(tx: StateTransaction, operation: ProviderOperation): Promise<void> {
  if (operation.releaseHoldId === undefined) return;
  const address = { accountId: this.accountId, productionId: operation.productionId };
  const [reservation, balance, act] = await Promise.all([
   tx.get<Reservation>(reservationPath(this.accountId, operation.id)),
   readStudioResumeBalance(tx, address, operation.releaseHoldId),
   readStudioReviewedRelease(tx, address, operation.workEpoch ?? null),
  ]);
  if (!reservation || reservation.actionId !== operation.id || reservation.productionId !== operation.productionId
   || reservation.maximumMicros !== operation.maximumMicros || reservation.releaseHoldId !== operation.releaseHoldId
   || act === null || act.holdId !== operation.releaseHoldId || balance === null || balance.approvedHeadroomMicros !== act.approvedHeadroomMicros) {
   throw new StateConflict("operation release backing unavailable");
  }
  validateReservationBudgetKind(reservation);
  validateAccountedOperation(operation, reservation);
  if (reservation.status === "reserved" && balance.reservedMicros < reservation.maximumMicros) throw new StateConflict("operation release backing unavailable");
 }
 private async assertOperationRelease(tx: StateTransaction, context: OperationContext, operation: ProviderOperation): Promise<void> {
  if (!isStudioState(context.production.state)) return;
  const releaseHoldId = await reviewedOperationRelease(tx, this.accountId, operation.productionId, context.action, context.lease, this.now(), this.options.maxClockSkewMs);
  if (operation.releaseHoldId !== releaseHoldId) throw new StateConflict("operation release provenance changed");
  await this.assertReleaseBacking(tx, operation);
 }
 private async context(tx: StateTransaction, productionId: string, expectedRevision: number, lease: Lease, preparedAuthority: unknown): Promise<OperationContext> {
  const production = await tx.get<Production>(hostedProductionPath(this.accountId, productionId));
  const action = await tx.get<OperationContext["action"]>(hostedActionPath(this.accountId, lease.actionId));
  if (!production || !Number.isSafeInteger(expectedRevision) || production.revision !== expectedRevision) throw new StateConflict("production revision or status conflict");
  if (lease.productionId !== productionId || !action || action.productionId !== productionId || action.status !== "running" || action.owner !== lease.owner || action.claimId !== lease.claimId || action.epoch !== lease.epoch || action.expiresAtMs === null || action.expiresAtMs <= this.now() + this.options.maxClockSkewMs) throw new StateConflict("stale or expired lease");
  if (action.kind === "model_review" ? production.status !== "awaiting_review" : production.status !== "active") throw new StateConflict("production revision or status conflict");
  if (action.paid) throw new StateConflict("child operation requires unreserved parent action");
  if (isStudioState(production.state)) {
   if ((action.workEpoch ?? null) !== (lease.workEpoch ?? null)) throw new StateConflict("stale or expired lease");
   await assertStudioWorkActive(tx, { accountId: this.accountId, productionId }, lease.workEpoch ?? null);
  }
  return { production, action, lease, preparedAuthority };
 }
 getOperation(id: string): Promise<ProviderOperation | null> { return this.db.get(hostedOperationPath(this.accountId, id)); }
 async beginOperation(request: BeginOperationRequest): Promise<{ disposition: OperationDisposition; operation: ProviderOperation }> {
  required(request.inputBindingDigest, "input binding digest"); required(request.productionId, "production id"); required(request.logicalStepId, "logical step id");
  try {
   await this.preflight(request.productionId, request.lease);
   const studio = studioProduction(await this.db.get<Production>(hostedProductionPath(this.accountId, request.productionId)));
   const admissionPath = studio ? hostedOperationAdmissionPath(this.accountId, request.productionId, request.logicalStepId) : null;
   const admission = admissionPath ? admissionRecord(await this.db.get<OperationAdmission>(admissionPath), request) : null;
   const ordinal = studio ? await studioAdmissionOrdinal(this.db, this.accountId, request, admission) : 0;
   const id = hostedOperationId(request.productionId, request.logicalStepId, ordinal), path = hostedOperationPath(this.accountId, id);
   const observed = this.options.authority.prepare ? await this.db.get<ProviderOperation>(path) : null;
   const feeMembership = request.productionId === STUDIO_LIBRARY_PRODUCTION_ID ? await prepareActionOperationMembership(this.db, this.accountId, request.productionId, request.lease.actionId) : undefined;
   const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: id, expectedRevision: request.expectedRevision, lease: request.lease, phase: observed ? "observe" : "begin" });
   return await this.db.transaction(async (tx) => {
    const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
    if (studioProduction(context.production) !== studio) throw new StateConflict("operation admission moved");
    const current = admissionPath ? admissionRecord(await tx.get<OperationAdmission>(admissionPath), request) : null;
    if (admissionPath && (!sameAdmission(current, admission) || await studioAdmissionOrdinal(tx, this.accountId, request, current) !== ordinal)) throw new StateConflict("operation admission moved");
    const existing = await tx.get<ProviderOperation>(path);
    const index = await readActionOperationIndexInTransaction(tx, this.accountId, request.productionId, context.action.id);
    const releaseHoldId = isStudioState(context.production.state)
     ? await reviewedOperationRelease(tx, this.accountId, request.productionId, context.action, request.lease, this.now(), this.options.maxClockSkewMs)
     : undefined;
    if (existing) {
     await prepareOperationIndexTransition(tx, this.accountId, existing, existing.state);
     if (isStudioState(context.production.state) && (existing.workEpoch ?? null) !== (request.lease.workEpoch ?? null)) throw new StateConflict("operation work epoch changed");
     if (existing.productionId !== request.productionId || existing.logicalStepId !== request.logicalStepId || existing.parentActionId !== context.action.id || existing.inputBindingDigest !== request.inputBindingDigest) throw new StateConflict("operation binding conflict");
     if (existing.releaseHoldId !== releaseHoldId) throw new StateConflict("operation release provenance changed");
     await this.assertReleaseBacking(tx, existing);
     if (request.productionId === STUDIO_LIBRARY_PRODUCTION_ID && existing.state === "reserved") {
      if (!feeMembership || !isStudioLibrary(context.production)) throw new StateConflict("asset generation library is unavailable");
      await verifyStudioFeeDispatchInTransaction(tx, this.accountId, { requestId: assetGenerationRequestIdOf(context.action), operation: existing, membership: feeMembership });
     }
     if (context.action.kind === "model_review") await this.options.authority.dispatch(tx, { ...context, operation: existing, phase: "replay" });
     return { disposition: disposition(existing), operation: existing };
    }
    const append = await prepareOperationIndexAppend(tx, this.accountId, index, id);
    const quote = await this.options.authority.quote(tx, { ...context, logicalStepId: request.logicalStepId, inputBindingDigest: request.inputBindingDigest });
    if ("releaseHoldId" in quote) throw new StateConflict("quote cannot supply release provenance");
    const payload = context.action.payload;
    const namedClass = typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload["operationClass"] : undefined;
    const actionClass = typeof namedClass === "string" && (OPERATION_CLASS_IDS as readonly string[]).includes(namedClass) ? namedClass as OperationClass : undefined;
    if (quote.operationClass !== undefined && namedClass !== undefined && quote.operationClass !== actionClass) throw new StateConflict("operation class does not match its action");
    const operationClass = quote.operationClass ?? actionClass;
    if (isStudioLibrary(context.production) && (operationClass === undefined || !OPERATION_CLASSES[operationClass].sharedLibrary || quote.stationId !== undefined)) throw new StateConflict("operation is not permitted at the shared library");
    if (isStudioChecks(context.production) && (operationClass !== "gate-instrument" || quote.stationId !== undefined)) throw new StateConflict("operation is not permitted at the checks address");
    quoteValid(quote);
    // SR1-PROOF-SPEND-CAPS and SR1-PROOF-KEY-PROVENANCE: every studio provider operation is admitted here, so a proof-marked
    // account's request, run and account ceilings and its key provenance are checked in the transaction that reserves it. They
    // only read, and every other read of the admission has happened.
    let chargeBudget: () => void = () => {};
    if (studio) {
     await assertStudioProofAdmission(tx, { accountId: this.accountId, productionId: request.productionId, operationClass, provider: quote.provider, credentialRevision: quote.credentialRevision, maximumMicros: quote.maximumMicros, now: this.now() });
     // The price the person confirmed for the call that started this work is a cap on it: the reservation counts against it here.
     const instrument = operationClass === "gate-instrument"
      ? await assertStudioGateInstrumentAuthority(tx, { accountId: this.accountId, productionId: request.productionId }, context.action.id, request.lease, quote.shotInstrument)
      : null;
     chargeBudget = await prepareStudioCallBudgetCharge(tx, { accountId: this.accountId, productionId: request.productionId }, context.action, quote.maximumMicros, operationClass, request.logicalStepId, id, request.inputBindingDigest, instrument);
    }
    const operation: ProviderOperation = { ...quote, ...(operationClass === undefined ? {} : { operationClass }), id, productionId: request.productionId, parentActionId: context.action.id, logicalStepId: request.logicalStepId, inputBindingDigest: request.inputBindingDigest, indexOrdinal: append.ordinal, state: "reserved", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null, actualMicros: null, createdAtMs: this.now(), accounting: { schema: 1, basis: "pending" }, ...(studio ? { admissionOrdinal: ordinal } : {}), ...(isStudioState(context.production.state) ? { workEpoch: request.lease.workEpoch ?? null } : {}), ...(releaseHoldId === undefined ? {} : { releaseHoldId }) };
    if (operation.estimateConsent) {
     if (operation.quoteKind !== "estimate") throw new StateConflict("estimate consent requires estimate quoteKind");
     const valid = isReviewEstimateConsent(operation.estimateConsent)
      ? validReviewEstimateConsent(this.accountId, operation, operation.estimateConsent.subtype)
      : validMediaEstimateConsent(this.accountId, operation, operation.estimateConsent.operation);
     if (!valid) throw new StateConflict("estimate consent invalid");
    }
    const scope = (quote as TrustedQuote & { readonly scope?: OperationLedgerLayer | null }).scope;
    const ledger = await appendOperationLedgerEntry(tx, this.accountId, request.productionId, {
     operationId: id, actionId: context.action.id, operationClass: operationClass ?? context.action.kind,
     stationId: quote.stationId ?? null, createdAtMs: operation.createdAtMs!,
     ...(scope === undefined ? {} : { scope }),
    });
    if (!ledger.appended) throw new StateConflict("operation already exists in ledger");
    if (request.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
     if (!feeMembership || !isStudioLibrary(context.production)) throw new StateConflict("asset generation library is unavailable");
     const fee = await prepareStudioFeeReservationInTransaction(tx, this.accountId, { requestId: assetGenerationRequestIdOf(context.action), operation, membership: feeMembership });
     fee.commit();
    } else await this.budget.reserveInTransaction(tx, request.productionId, id, quote.maximumMicros, quote.stationId === undefined ? undefined : { stationId: quote.stationId, ...(studio ? { optional: true as const } : {}) }, isStudioState(context.production.state) ? request.lease.workEpoch ?? null : undefined, releaseHoldId);
    chargeBudget();
    tx.create(path, operation);
    if (admissionPath) {
     const record: OperationAdmission = { format: "operation-admission-v1", productionId: request.productionId, logicalStepId: request.logicalStepId, ordinal, operationId: id };
     if (current) tx.set(admissionPath, record); else tx.create(admissionPath, record);
    }
    append.commit();
    ledger.commit();
    return { disposition: "send", operation };
   });
  } catch (error) {
   if (error instanceof StudioWorkStopped && error.fence.state === "archived" && error.fence.epoch === null && (request.lease.workEpoch ?? null) === null) {
    const operation = await this.archivedRecordedReplay(request);
    if (operation !== null) return { disposition: "reuse", operation };
    error.message = "production archived";
    throw error;
   }
   throw error;
  }
 }
 /** The transaction is the dispatch linearization point. A permit cannot be
  * reissued, even after a crash. Cancellation cannot revoke an issued permit. */
 async authorizeDispatch(request: { operationId: string; productionId: string; expectedRevision: number; lease: Lease }): Promise<DispatchPermit> {
  await this.preflight(request.productionId, request.lease);
  const nonce = randomUUID(), path = hostedOperationPath(this.accountId, request.operationId);
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: request.operationId, expectedRevision: request.expectedRevision, lease: request.lease, phase: "dispatch" });
  const feeMembership = request.productionId === STUDIO_LIBRARY_PRODUCTION_ID ? await prepareActionOperationMembership(this.db, this.accountId, request.productionId, request.lease.actionId) : undefined;
  return this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const operation = await tx.get<ProviderOperation>(path);
   if (!operation || operation.id !== request.operationId || operation.productionId !== request.productionId || operation.parentActionId !== context.action.id || operation.state !== "reserved") throw new StateConflict("operation not dispatchable");
   if (isStudioState(context.production.state) && (operation.workEpoch ?? null) !== (request.lease.workEpoch ?? null)) throw new StateConflict("operation work epoch changed");
   await this.assertOperationRelease(tx, context, operation);
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "dispatching");
   if (request.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
    if (!feeMembership || !isStudioLibrary(context.production)) throw new StateConflict("asset generation library is unavailable");
    await verifyStudioFeeDispatchInTransaction(tx, this.accountId, { requestId: assetGenerationRequestIdOf(context.action), operation, membership: feeMembership });
   }
   await this.options.authority.dispatch(tx, { ...context, operation, phase: "dispatch" });
   tx.set(path, { ...operation, state: "dispatching", dispatchNonce: nonce, dispatchConsumed: false } satisfies ProviderOperation);
   transition();
   return { operationId: operation.id, nonce };
  });
 }
 /** Atomically consume the issued nonce only for the exact transport selected
  * by trusted quote authority. This check precedes the external HTTP call. */
 async consumeDispatch(request: { permit: DispatchPermit; productionId: string; expectedRevision: number; lease: Lease; transport: OperationTransport }): Promise<void> {
  await this.preflight(request.productionId, request.lease);
  const path = hostedOperationPath(this.accountId, request.permit.operationId);
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: request.permit.operationId, expectedRevision: request.expectedRevision, lease: request.lease, phase: "dispatch" });
  const feeMembership = request.productionId === STUDIO_LIBRARY_PRODUCTION_ID ? await prepareActionOperationMembership(this.db, this.accountId, request.productionId, request.lease.actionId) : undefined;
  await this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const operation = await this.observation(tx, request.permit);
   if (operation.productionId !== request.productionId || operation.parentActionId !== context.action.id || operation.state !== "dispatching" || operation.dispatchConsumed !== false) throw new StateConflict("dispatch permit unavailable");
   if (isStudioState(context.production.state) && (operation.workEpoch ?? null) !== (request.lease.workEpoch ?? null)) throw new StateConflict("operation work epoch changed");
   await this.assertOperationRelease(tx, context, operation);
   if (!operation.transportDigest || operation.transportDigest !== operationTransportDigest(request.transport)) throw new StateConflict("dispatch transport binding conflict");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "dispatching");
   if (request.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
    if (!feeMembership || !isStudioLibrary(context.production)) throw new StateConflict("asset generation library is unavailable");
    await verifyStudioFeeDispatchInTransaction(tx, this.accountId, { requestId: assetGenerationRequestIdOf(context.action), operation, membership: feeMembership });
   }
   await this.options.authority.dispatch(tx, { ...context, operation, phase: "dispatch" });
   tx.set(path, { ...operation, dispatchConsumed: true } satisfies ProviderOperation);
   transition();
  });
 }
 /** Poll only exact acknowledged KIE, Fal or Atlas job routes, never a URL
  * returned by a provider. Each GET receives its own scoped check. */
 async authorizePoll(request: { operationId: string; productionId: string; expectedRevision: number; lease: Lease; transport: OperationTransport }): Promise<void> {
  await this.preflight(request.productionId, request.lease);
  const prepared = await this.options.authority.prepare?.({ productionId: request.productionId, operationId: request.operationId, expectedRevision: request.expectedRevision, lease: request.lease, phase: "poll" });
  await this.db.transaction(async (tx) => {
   const context = await this.context(tx, request.productionId, request.expectedRevision, request.lease, prepared);
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(this.accountId, request.operationId));
   if (!operation || operation.productionId !== request.productionId || operation.parentActionId !== context.action.id || operation.state !== "acknowledged" || !operation.providerJobId) throw new StateConflict("operation not pollable");
   if (isStudioState(context.production.state) && (operation.workEpoch ?? null) !== (request.lease.workEpoch ?? null)) throw new StateConflict("operation work epoch changed");
   await this.assertOperationRelease(tx, context, operation);
   const transport = request.transport;
   let url: URL;
   try { url = new URL(transport.url); } catch { throw new StateConflict("invalid poll URL"); }
   const emptyBody = createHash("sha256").update("").digest("hex");
   const endpoint = operation.endpointId ?? operation.provider;
   const kie = (endpoint === "kie.video" || endpoint === "kie.music") && url.host === "api.kie.ai" && url.pathname === "/api/v1/jobs/recordInfo" && [...url.searchParams.keys()].length === 1 && url.searchParams.get("taskId") === operation.providerJobId;
   const parts = operation.model.split("/");
   const falRoot = parts.length >= 2 && parts.slice(0, 2).every((part) => /^[a-zA-Z0-9_-]+$/.test(part)) ? `/${parts[0]}/${parts[1]}/requests/${operation.providerJobId}` : "";
   const fal = (operation.provider === "fal.video" || (operation.provider === "fal" && endpoint === "fal.queue" && (operation.operationClass === "still-edit" || operation.operationClass === "model-3d"))) && falRoot !== "" && url.host === "queue.fal.run" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operation.providerJobId) && !url.search && (url.pathname === falRoot || url.pathname === `${falRoot}/status`);
   const atlasRoute = atlasPollRoute(operation.model);
   const atlas = (endpoint === "atlas.video" || endpoint === "atlas.image" || endpoint === "atlas.audio" || endpoint === "atlas.3d") && atlasRoute !== null && url.host === "api.atlascloud.ai" && /^[a-zA-Z0-9_-]{1,500}$/.test(operation.providerJobId) && !url.search && url.pathname === `/api/v1/model/${atlasRoute.path}/${operation.providerJobId}`;
   const oxen = endpoint === "oxen.video" && url.host === "hub.oxen.ai" && /^[A-Za-z0-9_-]+$/.test(operation.providerJobId) && !url.search && url.pathname === `/api/ai/queue/${operation.providerJobId}`;
   const sand = operation.provider === "sand" && operation.model === "magi-2" && operation.operationClass === "shot-video" && endpoint === "sand.video" && url.host === "api.sand.ai" && !url.search && url.pathname === `/compatible/ark/api/v3/contents/generations/tasks/${encodeURIComponent(operation.providerJobId)}`;
   const expectedTransport = endpoint === "oxen.video" || endpoint === "sand.video" ? `${endpoint}.poll` : endpoint;
   if ((!kie && !fal && !atlas && !oxen && !sand) || transport.endpointId !== expectedTransport || transport.method !== "GET" || transport.bodyDigest !== emptyBody || url.protocol !== "https:" || url.username || url.password || url.hash) throw new StateConflict("poll transport binding conflict");
   await this.options.authority.dispatch(tx, { ...context, operation, phase: "poll" });
  });
 }
 private async observation(tx: StateTransaction, permit: DispatchPermit): Promise<ProviderOperation> {
  required(permit.nonce, "dispatch nonce");
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(this.accountId, permit.operationId));
  if (!operation || operation.dispatchNonce !== permit.nonce) throw new StateConflict("operation nonce conflict");
  return operation;
 }
 async recordAcknowledgement(permit: DispatchPermit, providerJobId: string, acknowledgementDigest: string, options: { readonly guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> } = {}): Promise<void> {
  required(providerJobId, "provider job id"); required(acknowledgementDigest, "acknowledgement digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   await this.assertOperationActive(tx, operation);
   if (options.guard) await options.guard(tx, operation);
   if (operation.providerJobId !== null) {
    if (operation.providerJobId !== providerJobId || operation.acknowledgementDigest !== acknowledgementDigest) throw new StateConflict("acknowledgement conflict");
    return;
   }
   if (operation.state !== "dispatching" && operation.state !== "unknown") throw new StateConflict("operation cannot acknowledge");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "acknowledged");
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, state: "acknowledged", providerJobId, acknowledgementDigest } satisfies ProviderOperation);
   transition();
  });
 }
 async markUnknown(permit: DispatchPermit): Promise<void> {
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   await this.assertOperationActive(tx, operation);
   if (operation.state === "unknown") return;
   if (operation.state !== "dispatching") throw new StateConflict("operation is not awaiting submission");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "unknown");
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, state: "unknown" } satisfies ProviderOperation);
   transition();
  });
 }
 /** Store a result whose cost remains unknown without releasing its reservation. */
 async recordResultPendingCost(permit: DispatchPermit, resultDigest: string, options: { readonly guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> } = {}): Promise<void> {
  required(resultDigest, "result digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   await this.assertOperationActive(tx, operation);
   if (options.guard) await options.guard(tx, operation);
   if (operation.resultDigest !== null && operation.resultDigest !== resultDigest) throw new StateConflict("result conflict");
   if (operation.state === "result_ready" || operation.state === "settled") return;
   if (!["dispatching", "acknowledged", "unknown"].includes(operation.state)) throw new StateConflict("operation cannot record result");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "result_ready");
   tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, resultDigest, state: "result_ready" } satisfies ProviderOperation);
   transition();
  });
 }
 async recordResultAndAccount(permit: DispatchPermit, resultDigest: string, costEvidenceDigest: string, options: { readonly guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> } = {}): Promise<void> {
  required(resultDigest, "result digest");
  return this.accountResult(permit, resultDigest, costEvidenceDigest, options);
 }
 async accountUnsavedResult(permit: DispatchPermit, costEvidenceDigest: string, options: { readonly guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> } = {}): Promise<void> {
  return this.accountResult(permit, null, costEvidenceDigest, options);
 }
 private async accountResult(permit: DispatchPermit, resultDigest: string | null, costEvidenceDigest: string, options: { readonly guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> }): Promise<void> {
  required(costEvidenceDigest, "cost evidence digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (resultDigest === null && operation.state === "acknowledged" && !options.guard) throw new StateConflict("unsaved result requires guard");
   if (options.guard) await options.guard(tx, operation);
   if (resultDigest === null) {
    if (operation.resultDigest !== null) throw new StateConflict("operation result conflict");
    if (operation.state !== "acknowledged" && operation.state !== "settled") throw new StateConflict("operation cannot account unsaved result");
   } else {
    if (operation.resultDigest !== null && operation.resultDigest !== resultDigest) throw new StateConflict("operation result conflict");
    if (operation.state !== "settled" && !["dispatching", "acknowledged", "unknown", "result_ready"].includes(operation.state)) {
     throw new StateConflict("operation cannot record result");
    }
   }
   const observation = await this.options.authority.cost(tx, operation, costEvidenceDigest, "result");
   if (observation.evidenceDigest !== costEvidenceDigest) throw new StateConflict("cost evidence digest mismatch");
   let transitionCommit: (() => void) | undefined;
   if (operation.state !== "settled") {
    const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "settled");
    transitionCommit = transition;
   }
   const settledView: ProviderOperation = { ...operation, state: "settled" };
   const commitSettled = this.options.onSettled ? await this.options.onSettled(tx, settledView) : undefined;
   const reservation = await this.budget.accountInTransaction(tx, operation.id, observation, operation);
   if (
    operation.state === "settled" &&
    operation.costEvidenceDigest === reservation.settlementEvidence &&
    operation.actualMicros === reservation.actualMicros &&
    JSON.stringify(operation.accounting) === JSON.stringify(reservation.accounting)
   ) {
    commitSettled?.();
    return;
   }
   const settled = {
    ...operation,
    resultDigest,
    costEvidenceDigest: reservation.settlementEvidence,
    actualMicros: reservation.actualMicros,
    state: "settled",
    ...(reservation.accounting ? { accounting: reservation.accounting } : {}),
   } satisfies ProviderOperation;
   tx.set(hostedOperationPath(this.accountId, operation.id), settled);
   transitionCommit?.();
   commitSettled?.();
  });
 }
 /** A never-authorized operation is known not to have been submitted. Racing dispatch and cancellation conflict on the
  * same operation document. The guard and the unconsumed-permit option are described on CancelReservedOptions. */
 async cancelReservedOperation(id: string, options: CancelReservedOptions = {}): Promise<void> {
  const path = hostedOperationPath(this.accountId, id);
  const refused = options.refusedBeforeWire;
  const evidence = refused === undefined ? "hosted:cancelled-before-dispatch" : "hosted:refused-before-wire";
  await this.db.transaction(async (tx) => {
   const operation = await tx.get<ProviderOperation>(path);
   if (!operation) throw new StateConflict("operation not found");
   await this.assertOperationActive(tx, operation);
   if (options.guard) await options.guard(tx, operation);
   if (operation.state === "not_submitted" && operation.costEvidenceDigest === evidence) return;
   const unconsumed = options.unconsumedDispatch === true && operation.state === "dispatching" && operation.dispatchNonce !== null && operation.dispatchConsumed === false;
   const refusedHere = refused !== undefined && operation.id === refused.operationId && operation.state === "dispatching" && operation.dispatchNonce === refused.nonce && operation.dispatchConsumed === true;
   if (refused !== undefined ? !refusedHere : (!unconsumed && (operation.state !== "reserved" || operation.dispatchNonce !== null))) throw new StateConflict("operation already dispatched");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "not_submitted");
   const observation: VerifiedAccountingObservation = {
    basis: "proven_not_submitted",
    micros: 0,
    evidenceDigest: evidence,
   };
   const reservation = await this.budget.accountInTransaction(tx, operation.id, observation, operation);
   tx.set(path, {
    ...operation,
    state: "not_submitted",
    actualMicros: reservation.actualMicros,
    costEvidenceDigest: reservation.settlementEvidence,
    ...(options.reason === undefined ? {} : { notSubmittedReason: options.reason }),
    ...(reservation.accounting ? { accounting: reservation.accounting } : {}),
   } satisfies ProviderOperation);
   transition();
  });
 }
 /** Only trusted authoritative non-submission evidence can release an uncertain
  * dispatched request. The operation is terminal, never silently resubmitted. */
 async reconcileOperation(permit: DispatchPermit, evidenceDigest: string): Promise<void> {
  required(evidenceDigest, "non-submission evidence digest");
  await this.db.transaction(async (tx) => {
   const operation = await this.observation(tx, permit);
   if (operation.state === "not_submitted") {
    if (operation.costEvidenceDigest !== evidenceDigest) throw new StateConflict("reconciliation conflict");
    return;
   }
   if (!["dispatching", "unknown"].includes(operation.state)) throw new StateConflict("operation cannot be reconciled as not submitted");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "not_submitted");
   const observation = await this.options.authority.cost(tx, operation, evidenceDigest, "not_submitted");
   if (observation.basis !== "proven_not_submitted" || observation.micros !== 0) throw new StateConflict("non-submission must have zero cost");
   if (observation.evidenceDigest !== evidenceDigest) throw new StateConflict("non-submission evidence digest mismatch");
   const reservation = await this.budget.accountInTransaction(tx, operation.id, observation, operation);
   tx.set(hostedOperationPath(this.accountId, operation.id), {
    ...operation,
    costEvidenceDigest: reservation.settlementEvidence,
    actualMicros: reservation.actualMicros,
    state: "not_submitted",
    ...(reservation.accounting ? { accounting: reservation.accounting } : {}),
   } satisfies ProviderOperation);
   transition();
  });
 }
 /** Owner write-off of an operation whose cost is unknowable: it settles at its reserved maximum, so the
  * applicable budgets never underpay. `states` is the caller's list of states it may write off
  * from. The guard runs first, inside the same transaction. The finish hook, when given, runs last, after every read and write of the write-off, so whatever it writes commits or rolls back with the settlement. The budget breach flag is never changed. */
 async writeOffOperation(request: { operationId: string; evidenceDigest: string; states: readonly ProviderOperation["state"][]; basis?: "owner_write_off" | "owner_unverified"; guard?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void>; finish?: (tx: StateTransaction, operation: ProviderOperation) => Promise<void> }): Promise<void> {
  required(request.evidenceDigest, "owner write-off evidence digest");
  const path = hostedOperationPath(this.accountId, request.operationId);
  await this.db.transaction(async (tx) => {
   const operation = await tx.get<ProviderOperation>(path);
   if (!operation) throw new StateConflict("operation not found");
   if (operation.id !== request.operationId) throw new StateConflict("operation identity mismatch");
   if (request.guard) await request.guard(tx, operation);
   if (!request.states.includes(operation.state)) throw new StateConflict("operation cannot be written off from its state");
   const transition = await prepareOperationIndexTransition(tx, this.accountId, operation, "settled");
   const observation: VerifiedAccountingObservation = { basis: request.basis ?? "owner_write_off", micros: operation.maximumMicros, evidenceDigest: request.evidenceDigest };
   const reservation = await this.budget.accountInTransaction(tx, operation.id, observation, operation);
   tx.set(path, {
    ...operation,
    state: "settled",
    costEvidenceDigest: reservation.settlementEvidence,
    actualMicros: reservation.actualMicros,
    ...(reservation.accounting ? { accounting: reservation.accounting } : {}),
   } satisfies ProviderOperation);
   transition();
   if (request.finish) await request.finish(tx, operation);
  });
 }
 /** Write off several operations with one read phase and one atomic write phase. */
 async writeOffManyOperations(request: { readonly items: readonly { readonly operationId: string; readonly evidenceDigest: string; readonly basis?: "owner_write_off" | "owner_unverified" | undefined }[]; readonly states: readonly ProviderOperation["state"][]; readonly guard?: (tx: StateTransaction) => Promise<void>; readonly finish?: (tx: StateTransaction, operations: readonly ProviderOperation[]) => Promise<void> }): Promise<void> {
  if (request.items.length < 1 || request.items.length > 50 || new Set(request.items.map((item) => item.operationId)).size !== request.items.length) throw new StateConflict("invalid write-off operations");
  for (const item of request.items) { required(item.operationId, "operation id"); required(item.evidenceDigest, "owner write-off evidence digest"); }
  await this.db.transaction(async (tx) => {
   const loaded: ProviderOperation[] = [];
   for (const item of request.items) {
    const operation = await tx.get<ProviderOperation>(hostedOperationPath(this.accountId, item.operationId));
    if (!operation) throw new StateConflict("operation not found");
    if (operation.id !== item.operationId) throw new StateConflict("operation identity mismatch");
    loaded.push(operation);
   }
   if (request.guard) await request.guard(tx);
   const operations: ProviderOperation[] = [];
   const indexes = new Map<string, ActionOperationIndex>();
   for (const operation of loaded) {
    if (!request.states.includes(operation.state)) throw new StateConflict("operation cannot be written off from its state");
    await prepareOperationIndexTransition(tx, this.accountId, operation, "settled");
    const path = hostedActionOperationIndexPath(this.accountId, operation.parentActionId);
    const head = indexes.get(path) ?? await readActionOperationIndexInTransaction(tx, this.accountId, operation.productionId, operation.parentActionId);
    if (head.productionId !== operation.productionId || head.stateCounts[operation.state] < 1) throw new StateConflict("operation index state count conflict");
    const counts = { ...head.stateCounts, [operation.state]: head.stateCounts[operation.state] - 1, settled: head.stateCounts.settled + 1 };
    if (!Number.isSafeInteger(head.revision + 1)) throw new StateConflict("operation index overflow");
    indexes.set(path, { ...head, revision: head.revision + 1, stateCounts: counts });
    operations.push(operation);
   }
   const accounting = await this.budget.prepareOwnerWriteOffManyInTransaction(tx, operations.map((operation, index) => ({ operation, evidenceDigest: request.items[index]!.evidenceDigest, basis: request.items[index]!.basis })));
   accounting.commit();
   for (const [index, operation] of operations.entries()) {
    const reservation = accounting.reservations[index]!;
    tx.set(hostedOperationPath(this.accountId, operation.id), { ...operation, state: "settled", costEvidenceDigest: reservation.settlementEvidence, actualMicros: reservation.actualMicros, ...(reservation.accounting ? { accounting: reservation.accounting } : {}) } satisfies ProviderOperation);
   }
   for (const [path, head] of indexes) tx.set(path, head);
   if (request.finish) await request.finish(tx, operations);
  });
 }
}
