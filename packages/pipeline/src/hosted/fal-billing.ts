import { createHash } from "node:crypto";
import type { FetchImpl } from "../../../core/src/spend-authority.ts";
import { OperationRepository, expectedHostedOperationId, hostedOperationPath, type ProviderOperation, type VerifiedAccountingObservation } from "./operation-state.ts";
import { prepareActionOperationMembership, hostedActionOperationIndexPath, type ActionOperationIndex } from "./operation-index.ts";
import { reservationPath, type Reservation } from "./budget-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { STUDIO_ADMISSION } from "./studio/kind.ts";
import { isStudioLibrary } from "./studio/library.ts";

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

export interface FalBillingEvent {
 readonly request_id: string;
 readonly endpoint_id?: string;
 readonly timestamp?: string;
 readonly cost_estimate_nano_usd?: number | null;
 readonly cost_total?: number | null;
 readonly cost_subtotal?: number | null;
 readonly cost_discount?: number | null;
 readonly quantity?: number | null;
 readonly unit?: string | null;
 readonly unit_price?: number | null;
}

export interface FalBillingEventsResponse {
 readonly billing_events?: readonly FalBillingEvent[];
 readonly next_cursor?: string | null;
 readonly has_more?: boolean;
}

export interface FalBillingEvidence {
 readonly schema: 1;
 readonly kind: "fal-billing-event-v1";
 readonly accountId: string;
 readonly operationId: string;
 readonly provider: string;
 readonly model: string;
 readonly providerJobId: string;
 readonly observedAtMs: number;
 readonly nanoUsd: number;
 readonly actualMicros: number;
 readonly raw: string;
 readonly digest: string;
}

interface FalBillingPendingEvidence {
 readonly format: "fal-billing-pending-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly operationId: string;
 readonly providerJobId: string;
 readonly dispatchNonce: string;
 readonly pageDigests: readonly string[];
}
function pendingEvidenceDigest(evidence: FalBillingPendingEvidence): string {
 return `sha256:${createHash("sha256").update(JSON.stringify([evidence.format, evidence.accountId, evidence.productionId, evidence.operationId, evidence.providerJobId, evidence.dispatchNonce, evidence.pageDigests])).digest("hex")}`;
}
function pendingEvidencePath(accountId: string, digest: string): string {
 return `hostedAccounts/${hostedAccountKey(accountId)}/falBillingPendingEvidence/${digest.slice(7)}`;
}
interface FalHoldEvidence {
 readonly format: "fal-billing-refused-v1" | "fal-no-request-id-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly operationId: string;
 readonly endpointId: string;
 readonly provider: string;
 readonly model: string;
 readonly credentialRevision: number;
 readonly dispatchNonce: string;
 readonly providerJobId: string | null;
 readonly resultDigest: string;
 readonly httpStatus?: 401 | 403;
}

function holdEvidence(accountId: string, operation: ProviderOperation, status?: 401 | 403): FalHoldEvidence {
 return {
  format: status === undefined ? "fal-no-request-id-v1" : "fal-billing-refused-v1",
  accountId, productionId: operation.productionId, operationId: operation.id,
  endpointId: operation.endpointId!, provider: operation.provider, model: operation.model,
  credentialRevision: operation.credentialRevision, dispatchNonce: operation.dispatchNonce!,
  providerJobId: operation.providerJobId, resultDigest: operation.resultDigest!,
  ...(status === undefined ? {} : { httpStatus: status }),
 };
}

function holdEvidenceDigest(evidence: FalHoldEvidence): string {
 return `sha256:${createHash("sha256").update(JSON.stringify([evidence.format, evidence.accountId, evidence.productionId, evidence.operationId, evidence.endpointId, evidence.provider, evidence.model, evidence.credentialRevision, evidence.dispatchNonce, evidence.providerJobId, evidence.resultDigest, evidence.httpStatus ?? null])).digest("hex")}`;
}

function holdEvidencePath(accountId: string, digest: string, kind: FalHoldEvidence["format"]): string {
 const collection = kind === "fal-billing-refused-v1" ? "falBillingRefusedEvidence" : "falNoRequestIdEvidence";
 return `hostedAccounts/${hostedAccountKey(accountId)}/${collection}/${digest.slice(7)}`;
}

async function verifyHoldEvidence(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, digest: string, kind: FalHoldEvidence["format"]): Promise<boolean> {
 if (!/^sha256:[a-f0-9]{64}$/.test(digest) || operation.dispatchConsumed !== true || !operation.dispatchNonce ||
  typeof operation.resultDigest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(operation.resultDigest) ||
  (operation.endpointId !== "fal.flux" && operation.endpointId !== "fal.queue")) return false;
 const evidence = await reader.get<FalHoldEvidence>(holdEvidencePath(accountId, digest, kind));
 if (!evidence || evidence.format !== kind) return false;
 if (kind === "fal-no-request-id-v1" && (operation.endpointId !== "fal.flux" || operation.providerJobId !== null)) return false;
 if (kind === "fal-billing-refused-v1" && (!operation.providerJobId || (evidence.httpStatus !== 401 && evidence.httpStatus !== 403))) return false;
 const expected = holdEvidence(accountId, operation, kind === "fal-billing-refused-v1" ? evidence.httpStatus : undefined);
 return holdEvidenceDigest(evidence) === digest && holdEvidenceDigest(expected) === digest;
}

export async function verifyFalBillingRefusedEvidence(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, digest: string): Promise<boolean> {
 return verifyHoldEvidence(reader, accountId, operation, digest, "fal-billing-refused-v1");
}

export async function verifyFalNoRequestIdEvidence(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, digest: string): Promise<boolean> {
 return verifyHoldEvidence(reader, accountId, operation, digest, "fal-no-request-id-v1");
}

export async function validateFalNoRequestIdOperation(reader: Pick<StateDatabase, "get">, accountId: string, productionId: string, operationId: string): Promise<void> {
 const { operation } = await validateStudioFalOperation(reader, accountId, productionId, operationId, undefined, "absent");
 if (operation.state !== "result_ready") throw new StateConflict("fal billing operation moved");
}

export async function recordFalNoRequestIdEvidence(db: StateDatabase, accountId: string, productionId: string, operationId: string): Promise<string> {
 return db.transaction(async (tx) => {
  const { operation } = await validateStudioFalOperation(tx, accountId, productionId, operationId, undefined, "absent");
  if (operation.state !== "result_ready") throw new StateConflict("fal billing operation moved");
  const evidence = holdEvidence(accountId, operation);
  const digest = holdEvidenceDigest(evidence);
  const path = holdEvidencePath(accountId, digest, evidence.format);
  const existing = await tx.get<FalHoldEvidence>(path);
  if (existing && holdEvidenceDigest(existing) !== digest) throw new StateConflict("fal no-request-id evidence conflict");
  if (!existing) tx.create(path, evidence);
  return digest;
 });
}

/** A pending hold is backed by a complete, successful billing read bound to this operation. */
export async function verifyFalBillingPendingEvidence(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, digest: string): Promise<boolean> {
 if (!/^sha256:[a-f0-9]{64}$/.test(digest)) return false;
 const evidence = await reader.get<FalBillingPendingEvidence>(pendingEvidencePath(accountId, digest));
 return evidence !== null && evidence.format === "fal-billing-pending-v1" && evidence.accountId === accountId && evidence.productionId === operation.productionId &&
  evidence.operationId === operation.id && evidence.providerJobId === operation.providerJobId && evidence.dispatchNonce === operation.dispatchNonce &&
  Array.isArray(evidence.pageDigests) && evidence.pageDigests.length > 0 && evidence.pageDigests.length <= 10 &&
  evidence.pageDigests.every((page) => typeof page === "string" && /^sha256:[a-f0-9]{64}$/.test(page)) && pendingEvidenceDigest(evidence) === digest;
}


export const falBillingEvidencePath = (accountId: string, digest: string) =>
 `hostedAccounts/${hostedAccountKey(accountId)}/falBillingEvidence/${digest.replace(/^sha256:/, "")}`;

export interface FalBillingRecord {
 readonly format: "fal-billing-record-v1";
 readonly accountId: string;
 readonly operationId: string;
 readonly providerJobId: string;
 readonly dispatchNonce: string;
 readonly evidenceDigest: string;
}

export const falBillingRecordPath = (accountId: string, operationId: string) =>
 `hostedAccounts/${hostedAccountKey(accountId)}/falBillingRecords/${Buffer.from(operationId).toString("base64url")}`;

export async function readFalBillingRecord(reader: Pick<StateTransaction, "get">, accountId: string, operation: ProviderOperation): Promise<{ evidenceDigest: string; micros: number } | null> {
 const record = await reader.get<FalBillingRecord>(falBillingRecordPath(accountId, operation.id));
 if (!record) return null;
 if (record.format !== "fal-billing-record-v1" || record.accountId !== accountId || record.operationId !== operation.id ||
  !operation.providerJobId || record.providerJobId !== operation.providerJobId ||
  !operation.dispatchNonce || record.dispatchNonce !== operation.dispatchNonce || typeof record.evidenceDigest !== "string") {
  throw new StateConflict("fal billing record mismatch");
 }
 const micros = await verifyFalBillingCostInTransaction(reader, accountId, operation, record.evidenceDigest, "result");
 const evidence = await reader.get<FalBillingEvidence>(falBillingEvidencePath(accountId, record.evidenceDigest));
 let event: FalBillingEvent | undefined;
 try {
  const payload = JSON.parse(evidence!.raw) as FalBillingEventsResponse;
  event = payload.billing_events?.find((item) => item?.request_id === operation.providerJobId);
 } catch {
  throw new StateConflict("fal billing record evidence invalid");
 }
 if (!event) throw new StateConflict("fal billing record event missing");
 const nano = event.cost_estimate_nano_usd;
 const total = event.cost_total;
 if ((nano == null && total == null) ||
  (nano != null && (!Number.isSafeInteger(nano) || nano < 0)) ||
  (total != null && (typeof total !== "number" || !Number.isFinite(total) || total < 0)) ||
  (nano != null && total != null && BigInt(nano) !== usdToExactNano(total))) {
  throw new StateConflict("fal billing record cost invalid");
 }
 const expected = nano != null ? Number((BigInt(nano) + 999n) / 1000n) : usdToMicros(total);
 if (!Number.isSafeInteger(micros) || micros !== expected) throw new StateConflict("fal billing record cost mismatch");
 return { evidenceDigest: record.evidenceDigest, micros };
}

function usdToMicros(value: unknown): number {
 if (typeof value !== "number" || !Number.isFinite(value) || value < 0) throw new StateConflict("invalid fal price");
 if (value === 0) return 0;
 const match = value.toString().match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
 if (!match) throw new StateConflict("invalid fal price");
 const fraction = match[2] ?? "", exponent = Number(match[3] ?? 0) + 6 - fraction.length;
 if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) throw new StateConflict("invalid fal price");
 const integer = BigInt(match[1]! + fraction);
 const micros = exponent >= 0 ? integer * 10n ** BigInt(exponent) : (integer + 10n ** BigInt(-exponent) - 1n) / 10n ** BigInt(-exponent);
 if (micros < 0n || micros > BigInt(Number.MAX_SAFE_INTEGER)) throw new StateConflict("fal price overflow");
 return Number(micros);
}
function usdToExactNano(value: unknown): bigint | null {
 if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
 if (value === 0) return 0n;
 const match = value.toString().match(/^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i);
 if (!match) return null;
 const fraction = match[2] ?? "", exponent = Number(match[3] ?? 0) + 9 - fraction.length;
 if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 100) return null;
 const integer = BigInt(match[1]! + fraction);
 if (exponent >= 0) {
  return integer * 10n ** BigInt(exponent);
 }
 const divisor = 10n ** BigInt(-exponent);
 if (integer % divisor !== 0n) return null;
 return integer / divisor;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
 return typeof value === "object" && value !== null && !Array.isArray(value);
}

export async function verifyFalBillingCostInTransaction(
 tx: Pick<StateTransaction, "get">,
 accountId: string,
 operation: ProviderOperation,
 evidenceDigest: string,
 kind: "result" | "not_submitted"
): Promise<number> {
 if (kind !== "result") throw new StateConflict("fal billing non-submission not established");
 const endpoint = operation.endpointId ?? operation.provider;
 if (endpoint !== "fal.flux" && endpoint !== "fal.video" && endpoint !== "fal.queue") {
  throw new StateConflict("operation provider is not fal");
 }
 const path = falBillingEvidencePath(accountId, evidenceDigest);
 const evidence = await tx.get<FalBillingEvidence>(path);
 if (
  !evidence ||
  evidence.schema !== 1 ||
  evidence.kind !== "fal-billing-event-v1" ||
  evidence.accountId !== accountId ||
  evidence.operationId !== operation.id ||
  evidence.providerJobId !== operation.providerJobId ||
  evidence.digest !== evidenceDigest
 ) {
  throw new StateConflict("fal billing evidence unavailable or mismatch");
 }
 const expectedDigest = `sha256:${createHash("sha256").update(JSON.stringify(["fal-billing-event-v1", accountId, operation.id, operation.providerJobId, evidence.raw])).digest("hex")}`;
 if (evidence.digest !== expectedDigest) {
  throw new StateConflict("fal billing evidence digest changed");
 }
 return evidence.actualMicros;
}
export interface PostActionV2ValidationSnapshot {
 readonly provider: string;
 readonly model: string;
 readonly credentialRevision: number;
 readonly dispatchNonce: string;
 readonly providerJobId: string;
 readonly resultDigest: string | null;
 readonly parentActionId: string;
 readonly productionId: string;
}

export async function validatePostActionFalOperation(
 getter: { get<T>(path: string): Promise<T | null>; transaction?: StateDatabase["transaction"] },
 accountId: string,
 expectedProductionId: string,
 operationId: string,
 snapshot?: PostActionV2ValidationSnapshot
): Promise<{ operation: ProviderOperation }> {
 if (typeof getter.transaction === "function") {
  return getter.transaction((tx) =>
   validatePostActionFalOperation(tx, accountId, expectedProductionId, operationId, snapshot),
  );
 }
 const studioOperation = await getter.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (studioOperation?.endpointId !== undefined) return validateStudioFalOperation(getter, accountId, expectedProductionId, operationId, snapshot);
 const markerDocId = createHash("sha256").update(JSON.stringify([accountId, expectedProductionId])).digest("hex");
 const marker = await getter.get<{
  accountId?: string;
  productionId?: string;
  stateFormat?: string;
 }>(`hostedNewProductions/${markerDocId}`);
 if (!marker || marker.accountId !== accountId || marker.productionId !== expectedProductionId || marker.stateFormat !== "immutable-pages-v1") {
  throw new StateConflict("hosted new production marker invalid or mismatch");
 }

 const production = await getter.get<Production>(hostedProductionPath(accountId, expectedProductionId));
 if (
  !production ||
  production.id !== expectedProductionId ||
  !isJsonObject(production.state) ||
  production.state.hostedAdmission !== "outbox-v2" ||
  production.state.stateFormat !== "immutable-pages-v1"
 ) {
  throw new StateConflict("hosted production invalid or not outbox-v2");
 }

 let operation = await getter.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (!operation || operation.id !== operationId || operation.productionId !== expectedProductionId) {
  throw new StateConflict("hosted operation not found or production mismatch");
 }
 const expectedDeterministicId = expectedHostedOperationId(operation);
 if (operation.id !== expectedDeterministicId) {
  throw new StateConflict("operation deterministic id mismatch");
 }
 if (operation.provider !== "fal.flux" && operation.provider !== "fal.video") {
  throw new StateConflict("operation provider is not fal");
 }
 if (!operation.dispatchConsumed || !operation.dispatchNonce || !operation.providerJobId || !operation.resultDigest) {
  throw new StateConflict("operation dispatch incomplete or missing digests");
 }
 const isResultReady = operation.state === "result_ready" && operation.actualMicros === null && operation.costEvidenceDigest === null;
 const isMetered = operation.state === "settled" && operation.accounting?.schema === 1 && operation.accounting.basis === "metered_list_price" && operation.actualMicros === null && typeof operation.costEvidenceDigest === "string";
 const isBilledReplay = operation.state === "settled" && operation.accounting?.schema === 1 && (operation.accounting.basis === "provider_billed" || operation.accounting.basis === "operator_invoice") && typeof operation.actualMicros === "number" && typeof operation.costEvidenceDigest === "string";
 if (!isResultReady && !isMetered && !isBilledReplay) {
  throw new StateConflict(`operation state or accounting invalid for post-action validation: ${operation.state}`);
 }

 if (snapshot) {
  if (
   operation.provider !== snapshot.provider ||
   operation.model !== snapshot.model ||
   operation.credentialRevision !== snapshot.credentialRevision ||
   operation.dispatchNonce !== snapshot.dispatchNonce ||
   operation.providerJobId !== snapshot.providerJobId ||
   operation.resultDigest !== snapshot.resultDigest ||
   operation.parentActionId !== snapshot.parentActionId ||
   operation.productionId !== snapshot.productionId
  ) {
   throw new StateConflict("operation identity or binding changed during settlement");
  }
 }

 if (!operation.parentActionId) {
  throw new StateConflict("operation missing parent action id");
 }
 const parentAction = await getter.get<unknown>(hostedActionPath(accountId, operation.parentActionId));
 if (!isJsonObject(parentAction) || parentAction.id !== operation.parentActionId || parentAction.productionId !== expectedProductionId || parentAction.stateFormat !== "immutable-pages-v1") {
  throw new StateConflict("operation parent action missing, invalid, or production mismatch");
 }
 if (parentAction.status !== "succeeded" && parentAction.status !== "failed") {
  throw new StateConflict(`operation parent action not finished: ${parentAction.status}`);
 }

 const head = await getter.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, parentAction.id));
 if (!head || head.format !== "operation-index-v1" || head.productionId !== expectedProductionId || head.actionId !== parentAction.id || !Number.isSafeInteger(head.count) || head.count <= 0) {
  throw new StateConflict("action operation index head missing or invalid");
 }
 const ordinal = operation.indexOrdinal;
 if (!Number.isSafeInteger(ordinal) || ordinal === undefined || ordinal < 0 || ordinal >= head.count) {
  throw new StateConflict("operation index ordinal out of bounds");
 }
 const memberPagePath = `${hostedActionOperationIndexPath(accountId, parentAction.id)}/members/${String(ordinal).padStart(16, "0")}`;
 const page = await getter.get<{ ordinal: number; operationId: string; previousDigest: string; digest: string }>(memberPagePath);
 if (!page || page.ordinal !== ordinal || page.operationId !== operation.id) {
  throw new StateConflict("action operation index member page mismatch");
 }
 const expectedPageDigest = createHash("sha256").update(JSON.stringify(["operation-member-v1", page.previousDigest, ordinal, operation.id])).digest("hex");
 if (page.digest !== expectedPageDigest) {
  throw new StateConflict("action operation index member page digest corrupt");
 }

 const reservation = await getter.get<Reservation>(reservationPath(accountId, operation.id));
 if (
  !reservation ||
  reservation.actionId !== operation.id ||
  reservation.productionId !== expectedProductionId ||
  reservation.maximumMicros !== operation.maximumMicros
 ) {
  throw new StateConflict("reservation missing, mismatch or invalid");
 }
 if (
  reservation.status === "settled" &&
  reservation.accounting?.schema === 1 &&
  (reservation.accounting.basis === "provider_billed" || reservation.accounting.basis === "operator_invoice") &&
  operation.accounting?.basis !== reservation.accounting.basis
 ) {
  const refreshedOp = await getter.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
  if (refreshedOp && refreshedOp.accounting?.basis === reservation.accounting.basis) {
   operation = refreshedOp;
  }
 }
 const finalIsResultReady = operation.state === "result_ready" && operation.actualMicros === null && operation.costEvidenceDigest === null;
 const finalIsMetered = operation.state === "settled" && operation.accounting?.schema === 1 && operation.accounting.basis === "metered_list_price" && operation.actualMicros === null && typeof operation.costEvidenceDigest === "string";
 const finalIsBilled = operation.state === "settled" && operation.accounting?.schema === 1 && (operation.accounting.basis === "provider_billed" || operation.accounting.basis === "operator_invoice") && typeof operation.actualMicros === "number" && typeof operation.costEvidenceDigest === "string";
 if (!finalIsResultReady && !finalIsMetered && !finalIsBilled) {
  throw new StateConflict(`operation state or accounting invalid for post-action validation: ${operation.state}`);
 }
 if (snapshot) {
  if (
   operation.provider !== snapshot.provider ||
   operation.model !== snapshot.model ||
   operation.credentialRevision !== snapshot.credentialRevision ||
   operation.dispatchNonce !== snapshot.dispatchNonce ||
   operation.providerJobId !== snapshot.providerJobId ||
   operation.resultDigest !== snapshot.resultDigest ||
   operation.parentActionId !== snapshot.parentActionId ||
   operation.productionId !== snapshot.productionId
  ) {
   throw new StateConflict("operation identity or binding changed during settlement");
  }
 }
 if (finalIsResultReady) {
  if (
   reservation.status !== "reserved" ||
   reservation.actualMicros !== null ||
   reservation.settlementEvidence !== null
  ) {
   throw new StateConflict("reservation not in reserved state");
  }
 } else if (finalIsMetered) {
  if (
   reservation.status !== "settled" ||
   reservation.actualMicros !== null ||
   reservation.settlementEvidence !== operation.costEvidenceDigest ||
   reservation.accounting?.schema !== 1 ||
   reservation.accounting.basis !== "metered_list_price"
  ) {
   throw new StateConflict("reservation does not mirror metered operation");
  }
 } else {
  if (
   reservation.status !== "settled" ||
   reservation.actualMicros !== operation.actualMicros ||
   reservation.settlementEvidence !== operation.costEvidenceDigest ||
   reservation.accounting?.schema !== 1 ||
   !operation.accounting ||
   reservation.accounting.basis !== operation.accounting.basis
  ) {
   throw new StateConflict("reservation does not mirror billed operation");
  }
 }

 return { operation };
}

/** A studio fal still (L42, L48, L51). Routed here by the operation's endpoint, which only studio operations carry. The
 * production is studio-v1, and the parent action is a finished studio action, so no outbox operation index applies. */
async function validateStudioFalOperation(getter: { get<T>(path: string): Promise<T | null>; transaction?: StateDatabase["transaction"] }, accountId: string, expectedProductionId: string, operationId: string, snapshot?: PostActionV2ValidationSnapshot, requestId: "required" | "absent" = "required"): Promise<{ operation: ProviderOperation }> {
 if (typeof getter.transaction === "function") {
  return getter.transaction((tx) => validateStudioFalOperation(tx, accountId, expectedProductionId, operationId, snapshot, requestId));
 }
 const production = await getter.get<Production>(hostedProductionPath(accountId, expectedProductionId));
 if (!production || production.id !== expectedProductionId || (!isStudioLibrary(production) && (!isJsonObject(production.state) || production.state.hostedAdmission !== STUDIO_ADMISSION))) {
  throw new StateConflict("hosted production invalid or not studio-v1");
 }
 const operation = await getter.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (!operation || operation.id !== operationId || operation.productionId !== expectedProductionId) {
  throw new StateConflict("hosted operation not found or production mismatch");
 }
 if (operation.id !== expectedHostedOperationId(operation)) throw new StateConflict("operation deterministic id mismatch");
 if (operation.endpointId !== "fal.flux" && operation.endpointId !== "fal.queue") throw new StateConflict("operation endpoint is not a studio fal route");
 if (!operation.dispatchConsumed || !operation.dispatchNonce ||
  (requestId === "required" ? !operation.providerJobId : operation.endpointId !== "fal.flux" || operation.providerJobId !== null || !operation.resultDigest || !/^sha256:[a-f0-9]{64}$/.test(operation.resultDigest))) {
  throw new StateConflict("operation dispatch incomplete or missing digests");
 }
 const isResultReady = operation.state === "result_ready" && !!operation.resultDigest && operation.actualMicros === null && operation.costEvidenceDigest === null;
 const isUnsaved = operation.state === "acknowledged" && operation.endpointId === "fal.flux" && operation.resultDigest === null && operation.actualMicros === null && operation.costEvidenceDigest === null;
 const isMetered = operation.state === "settled" && !!operation.resultDigest && operation.accounting?.schema === 1 && operation.accounting.basis === "metered_list_price" && operation.actualMicros === null && typeof operation.costEvidenceDigest === "string";
 const isBilledReplay = operation.state === "settled" && (operation.resultDigest !== null || operation.endpointId === "fal.flux") && operation.accounting?.schema === 1 && (operation.accounting.basis === "provider_billed" || operation.accounting.basis === "operator_invoice") && typeof operation.actualMicros === "number" && typeof operation.costEvidenceDigest === "string";
 if (!isResultReady && !isUnsaved && !isMetered && !isBilledReplay) {
  throw new StateConflict(`operation state or accounting invalid for post-action validation: ${operation.state}`);
 }
 if (snapshot) {
  if (
   operation.provider !== snapshot.provider ||
   operation.model !== snapshot.model ||
   operation.credentialRevision !== snapshot.credentialRevision ||
   operation.dispatchNonce !== snapshot.dispatchNonce ||
   operation.providerJobId !== snapshot.providerJobId ||
   operation.resultDigest !== snapshot.resultDigest ||
   operation.parentActionId !== snapshot.parentActionId ||
   operation.productionId !== snapshot.productionId
  ) {
   throw new StateConflict("operation identity or binding changed during settlement");
  }
 }
 if (!operation.parentActionId) throw new StateConflict("operation missing parent action id");
 const parentAction = await getter.get<Action>(hostedActionPath(accountId, operation.parentActionId));
 if (!parentAction || parentAction.id !== operation.parentActionId || parentAction.productionId !== expectedProductionId) {
  throw new StateConflict("operation parent action missing or production mismatch");
 }
 if (parentAction.status !== "succeeded" && parentAction.status !== "failed") throw new StateConflict(`operation parent action not finished: ${parentAction.status}`);
 if (isUnsaved) {
  // This module participates in settlement's import cycle; defer the route check until invocation.
  const { unverifiedWriteOffHold } = await import("./studio/unverified-write-off.ts");
  if (unverifiedWriteOffHold(operation, parentAction, null)?.route !== "F") throw new StateConflict("operation is not an unsaved synchronous route F");
 }
 const reservation = await getter.get<Reservation>(reservationPath(accountId, operation.id));
 if (!reservation || reservation.actionId !== operation.id || reservation.productionId !== expectedProductionId || reservation.maximumMicros !== operation.maximumMicros) {
  throw new StateConflict("reservation missing, mismatch or invalid");
 }
 if (isResultReady || isUnsaved) {
  if (reservation.status !== "reserved" || reservation.actualMicros !== null || reservation.settlementEvidence !== null) throw new StateConflict("reservation not in reserved state");
 } else if (reservation.status !== "settled" || reservation.settlementEvidence !== operation.costEvidenceDigest) {
  throw new StateConflict("reservation does not mirror settled operation");
 }
 return { operation };
}


export interface ReconcileHostedFalBillingOptions {
 db: StateDatabase;
 accountId: string;
 operationId: string;
 expectedProductionId?: string;
 resolveCredential: (provider: string, revision: number, operationId: string) => Promise<string | null>;
 fetchImpl?: FetchImpl;
 clock?: () => number;
 maxClockSkewMs?: number;
}

export type ReconcileHostedFalBillingResult =
 | { status: "settled"; operationId: string; actualMicros: number; evidenceDigest: string }
 | { status: "pending"; operationId: string; reason: string; evidenceDigest?: string }
 | { status: "held"; operationId: string; reason: string };

/** Retrieve first-party billing event from fal.ai and idempotently settle a result_ready operation. */
export async function reconcileHostedFalBilling(options: ReconcileHostedFalBillingOptions): Promise<ReconcileHostedFalBillingResult> {
 const { db, accountId, operationId } = options;
 const opPath = hostedOperationPath(accountId, operationId);
 const operation = await db.get<ProviderOperation>(opPath);
 if (!operation) {
  return { status: "held", operationId, reason: "operation_not_found" };
 }
 if (operation.state === "settled" && operation.accounting?.basis !== "metered_list_price") {
  if (typeof operation.actualMicros !== "number" || !Number.isSafeInteger(operation.actualMicros) || operation.actualMicros < 0 || !operation.costEvidenceDigest) {
   return { status: "held", operationId: operation.id, reason: "settled_operation_missing_cost_evidence" };
  }
  if (options.expectedProductionId) {
   if (operation.productionId !== options.expectedProductionId) {
    return { status: "held", operationId: operation.id, reason: "settled_operation_production_mismatch" };
   }
   const evidence = await db.get<FalBillingEvidence>(falBillingEvidencePath(accountId, operation.costEvidenceDigest));
   if (!evidence || evidence.actualMicros !== operation.actualMicros || evidence.operationId !== operation.id) {
    return { status: "held", operationId: operation.id, reason: "settled_operation_evidence_invalid" };
   }
  }
  return {
   status: "settled",
   operationId: operation.id,
   actualMicros: operation.actualMicros,
   evidenceDigest: operation.costEvidenceDigest,
  };
 }

 let snapshot: PostActionV2ValidationSnapshot | undefined;
 if (options.expectedProductionId) {
  try {
   const validation = await validatePostActionFalOperation(db, accountId, options.expectedProductionId, operationId);
   snapshot = {
    provider: validation.operation.provider,
    model: validation.operation.model,
    credentialRevision: validation.operation.credentialRevision,
    dispatchNonce: validation.operation.dispatchNonce!,
    providerJobId: validation.operation.providerJobId!,
    resultDigest: validation.operation.resultDigest,
    parentActionId: validation.operation.parentActionId,
    productionId: validation.operation.productionId,
   };
  } catch (error) {
   return { status: "held", operationId, reason: error instanceof Error ? error.message : "validation_failed" };
  }
 }
 const isReconcilable =
  operation.state === "result_ready" ||
  (operation.state === "acknowledged" && !!options.expectedProductionId && operation.endpointId === "fal.flux") ||
  (operation.state === "settled" && operation.accounting?.schema === 1 && operation.accounting.basis === "metered_list_price");
 if (!isReconcilable) {
  return { status: "held", operationId: operation.id, reason: `operation_state_${operation.state}` };
 }
 const endpoint = operation.endpointId ?? operation.provider;
 if (endpoint !== "fal.flux" && endpoint !== "fal.video" && endpoint !== "fal.queue") {
  return { status: "held", operationId: operation.id, reason: "unsupported_provider" };
 }
 if (!operation.providerJobId || !operation.dispatchNonce || (!operation.resultDigest && operation.state !== "acknowledged")) {
  return { status: "held", operationId: operation.id, reason: "operation_identity_incomplete" };
 }

 const clock = options.clock ?? Date.now;
 const account = async (charge: { evidenceDigest: string; micros: number }): Promise<ReconcileHostedFalBillingResult> => {
  const operations = new OperationRepository(db, accountId, {
   maxClockSkewMs: options.maxClockSkewMs ?? 0,
   clock,
   authority: {
    quote: async () => { throw new StateConflict("billing reconciliation cannot quote"); },
    dispatch: async () => { throw new StateConflict("billing reconciliation cannot dispatch"); },
    cost: async (tx, op, digest, kind): Promise<VerifiedAccountingObservation> => {
     if (options.expectedProductionId && snapshot) await validatePostActionFalOperation(tx, accountId, options.expectedProductionId, op.id, snapshot);
     const micros = await verifyFalBillingCostInTransaction(tx, accountId, op, digest, kind);
     return { basis: "provider_billed", micros, evidenceDigest: digest };
    },
   },
  });
  const permit = { operationId: operation.id, nonce: operation.dispatchNonce! };
  if (operation.resultDigest) await operations.recordResultAndAccount(permit, operation.resultDigest, charge.evidenceDigest);
  else await operations.accountUnsavedResult(permit, charge.evidenceDigest, {
   guard: async (tx) => { await validatePostActionFalOperation(tx, accountId, options.expectedProductionId!, operationId, snapshot); },
  });
  return { status: "settled", operationId: operation.id, actualMicros: charge.micros, evidenceDigest: charge.evidenceDigest };
 };
 if (options.expectedProductionId && operation.endpointId !== undefined) {
  try {
   const recorded = await readFalBillingRecord(db, accountId, operation);
   if (recorded) return await account(recorded);
  } catch (error) {
   if (error instanceof StateConflict) return { status: "held", operationId, reason: error.message };
   throw error;
  }
 }
 const nowMs = clock();
 const parentAction = operation.parentActionId
  ? await db.get<Action>(hostedActionPath(accountId, operation.parentActionId))
  : null;
 const submissionTimeMs = operation.createdAtMs ?? parentAction?.createdAtMs ?? nowMs;
 const maxClockSkewMs = options.maxClockSkewMs ?? 0;
 if (submissionTimeMs > nowMs + maxClockSkewMs) {
  return { status: "held", operationId: operation.id, reason: "operation_timestamp_in_future" };
 }
 const key = await options.resolveCredential(operation.provider, operation.credentialRevision, operation.id)
  ?? await options.resolveCredential("fal", operation.credentialRevision, operation.id);
 if (!key) {
  return { status: "held", operationId: operation.id, reason: "credential_unavailable" };
 }

 if (options.expectedProductionId && snapshot) {
  try {
   await validatePostActionFalOperation(db, accountId, options.expectedProductionId, operationId, snapshot);
  } catch (error) {
   return { status: "held", operationId: operation.id, reason: error instanceof Error ? error.message : "validation_failed" };
  }
 }

 const startMs = Math.max(0, submissionTimeMs - 3_600_000);
 const endMs = Math.min(nowMs + 60_000, startMs + NINETY_DAYS_MS);

 const url = new URL("https://api.fal.ai/v1/models/billing-events");
 url.searchParams.set("request_id", operation.providerJobId);
 url.searchParams.set("start", new Date(startMs).toISOString());
 url.searchParams.set("end", new Date(endMs).toISOString());

 const fetchFn = options.fetchImpl ?? globalThis.fetch;
 let matchingEvent: FalBillingEvent | undefined;
 let rawText = "";
 let cursor: string | null = null;
 const pageDigests: string[] = [];
 let complete = false;
 const MAX_PAGES = 10;
 for (let page = 0; page < MAX_PAGES; page++) {
  if (options.expectedProductionId && snapshot) {
   try {
    await validatePostActionFalOperation(db, accountId, options.expectedProductionId, operationId, snapshot);
   } catch (error) {
    return { status: "held", operationId: operation.id, reason: error instanceof Error ? error.message : "validation_failed" };
   }
  }
  const pageUrl = new URL(url.toString());
  if (cursor) {
   pageUrl.searchParams.set("cursor", cursor);
  }
  let response: Response;
  try {
   response = await fetchFn(pageUrl.toString(), {
    method: "GET",
    headers: {
     Authorization: `Key ${key}`,
    },
    signal: AbortSignal.timeout(30_000),
   });
  } catch {
   return { status: "held", operationId: operation.id, reason: "fal_billing_fetch_failed" };
  }

  if (response.status === 401 || response.status === 403) {
   if (operation.state === "acknowledged") return { status: "held", operationId: operation.id, reason: "fal_billing_permission_denied" };
   if (options.expectedProductionId && snapshot) {
    const status = response.status;
    const digest = await db.transaction(async (tx) => {
     const { operation: current } = await validatePostActionFalOperation(tx, accountId, options.expectedProductionId!, operationId, snapshot);
     if (current.endpointId === undefined) return null;
     if (current.state !== "result_ready") throw new StateConflict("fal billing operation moved");
     const evidence = holdEvidence(accountId, current, status);
     const digest = holdEvidenceDigest(evidence);
     const path = holdEvidencePath(accountId, digest, evidence.format);
     const existing = await tx.get<FalHoldEvidence>(path);
     if (existing && holdEvidenceDigest(existing) !== digest) throw new StateConflict("fal billing refused evidence conflict");
     if (!existing) tx.create(path, evidence);
     return digest;
    });
    if (digest !== null) return { status: "pending", operationId: operation.id, reason: "billing_access_refused", evidenceDigest: digest };
   }
   return { status: "held", operationId: operation.id, reason: "fal_billing_permission_denied" };
  }
  if (!response.ok) {
   return { status: "held", operationId: operation.id, reason: `fal_billing_request_failed_${response.status}` };
  }

  let text: string;
  try {
   text = await response.text();
  } catch {
   return { status: "held", operationId: operation.id, reason: "fal_billing_body_unavailable" };
  }

  let data: unknown;
  try {
   data = JSON.parse(text);
  } catch {
   return { status: "held", operationId: operation.id, reason: "invalid_fal_billing_response_json" };
  }

  if (!data || typeof data !== "object" || !Array.isArray((data as { billing_events?: unknown }).billing_events)) {
   return { status: "held", operationId: operation.id, reason: "invalid_fal_billing_response_schema" };
  }
  pageDigests.push(`sha256:${createHash("sha256").update(text).digest("hex")}`);

  const parsedData = data as FalBillingEventsResponse;
  if ((parsedData.has_more !== undefined && typeof parsedData.has_more !== "boolean") ||
   (parsedData.next_cursor !== undefined && parsedData.next_cursor !== null && typeof parsedData.next_cursor !== "string")) {
   return { status: "held", operationId: operation.id, reason: "invalid_fal_billing_response_schema" };
  }
  const events = parsedData.billing_events ?? [];
  const found = events.find(e => e && typeof e === "object" && e.request_id === operation.providerJobId);
  if (found) {
   matchingEvent = found;
   rawText = text;
   break;
  }

  if (parsedData.has_more !== true) {
   complete = true;
   break;
  }
  if (!parsedData.next_cursor || parsedData.next_cursor === cursor) return { status: "held", operationId: operation.id, reason: "fal_billing_pagination_incomplete" };
  cursor = parsedData.next_cursor;
 }

 if (!matchingEvent) {
  if (!complete) return { status: "held", operationId: operation.id, reason: "fal_billing_pagination_incomplete" };
  if (operation.state === "acknowledged") return { status: "pending", operationId: operation.id, reason: "billing_event_pending" };
  if (options.expectedProductionId && snapshot) {
   const digest = await db.transaction(async (tx) => {
    const { operation: current } = await validatePostActionFalOperation(tx, accountId, options.expectedProductionId!, operationId, snapshot);
    // Legacy outbox operations have no studio settlement hold to support.
    if (current.endpointId === undefined) return null;
    const evidence: FalBillingPendingEvidence = { format: "fal-billing-pending-v1", accountId, productionId: current.productionId, operationId: current.id, providerJobId: current.providerJobId!, dispatchNonce: current.dispatchNonce!, pageDigests };
    const digest = pendingEvidenceDigest(evidence);
    const path = pendingEvidencePath(accountId, digest);
    const existing = await tx.get<FalBillingPendingEvidence>(path);
    if (current.state !== "result_ready") throw new StateConflict("fal billing operation moved");
    if (existing && pendingEvidenceDigest(existing) !== digest) throw new StateConflict("fal billing pending evidence conflict");
    if (!existing) tx.create(path, evidence);
    return digest;
   });
   if (digest !== null) return { status: "pending", operationId: operation.id, reason: "billing_event_pending", evidenceDigest: digest };
  }
  return { status: "pending", operationId: operation.id, reason: "billing_event_pending" };
 }

 let actualMicros: number;
 let nanoUsd: number;
 const nanoFieldPresent = matchingEvent.cost_estimate_nano_usd !== undefined && matchingEvent.cost_estimate_nano_usd !== null;
 const totalFieldPresent = matchingEvent.cost_total !== undefined && matchingEvent.cost_total !== null;

 if (!nanoFieldPresent && !totalFieldPresent) {
  return { status: "held", operationId: operation.id, reason: "invalid_fal_billing_cost" };
 }

 if (nanoFieldPresent) {
  if (
   typeof matchingEvent.cost_estimate_nano_usd !== "number" ||
   !Number.isSafeInteger(matchingEvent.cost_estimate_nano_usd) ||
   matchingEvent.cost_estimate_nano_usd < 0
  ) {
   return { status: "held", operationId: operation.id, reason: "invalid_fal_billing_cost" };
  }
 }

 if (totalFieldPresent) {
  if (
   typeof matchingEvent.cost_total !== "number" ||
   !Number.isFinite(matchingEvent.cost_total) ||
   matchingEvent.cost_total < 0
  ) {
   return { status: "held", operationId: operation.id, reason: "invalid_fal_billing_cost" };
  }
 }

 if (nanoFieldPresent && totalFieldPresent) {
  const nanoInt = BigInt(matchingEvent.cost_estimate_nano_usd!);
  const totalNanoInt = usdToExactNano(matchingEvent.cost_total!);
  if (totalNanoInt === null || nanoInt !== totalNanoInt) {
   return { status: "held", operationId: operation.id, reason: "fal_billing_cost_mismatch" };
  }
  nanoUsd = Number(nanoInt);
  actualMicros = Number((nanoInt + 999n) / 1000n);
 } else if (nanoFieldPresent) {
  nanoUsd = matchingEvent.cost_estimate_nano_usd!;
  actualMicros = Number((BigInt(nanoUsd) + 999n) / 1000n);
 } else {
  actualMicros = usdToMicros(matchingEvent.cost_total!);
  nanoUsd = Number(usdToExactNano(matchingEvent.cost_total!) ?? BigInt(Math.round(matchingEvent.cost_total! * 1_000_000_000)));
 }

 const evidenceDigest = `sha256:${createHash("sha256").update(JSON.stringify(["fal-billing-event-v1", accountId, operation.id, operation.providerJobId, rawText])).digest("hex")}`;
 const evidence: FalBillingEvidence = {
  schema: 1,
  kind: "fal-billing-event-v1",
  accountId,
  operationId: operation.id,
  provider: operation.provider,
  model: operation.model,
  providerJobId: operation.providerJobId,
  observedAtMs: nowMs,
  nanoUsd,
  actualMicros,
  raw: rawText,
  digest: evidenceDigest,
 };

 if (options.expectedProductionId && snapshot) {
  try {
   await validatePostActionFalOperation(db, accountId, options.expectedProductionId, operationId, snapshot);
  } catch (error) {
   return { status: "held", operationId: operation.id, reason: error instanceof Error ? error.message : "validation_failed" };
  }
 }

 let charge: { evidenceDigest: string; micros: number };
 try {
  charge = await db.transaction(async tx => {
   if (options.expectedProductionId && snapshot) {
    const { operation: current } = await validatePostActionFalOperation(tx, accountId, options.expectedProductionId, operationId, snapshot);
    if (current.endpointId !== undefined) {
     const recorded = await readFalBillingRecord(tx, accountId, current);
     if (recorded) return recorded;
    }
   }
   const evidenceDocPath = falBillingEvidencePath(accountId, evidenceDigest);
   const existing = await tx.get<FalBillingEvidence>(evidenceDocPath);
   if (existing && existing.digest !== evidenceDigest) throw new StateConflict("fal billing evidence conflict");
   if (!existing) tx.create(evidenceDocPath, evidence);
   if (options.expectedProductionId && snapshot && operation.endpointId !== undefined) {
    const record: FalBillingRecord = { format: "fal-billing-record-v1", accountId, operationId, providerJobId: operation.providerJobId!, dispatchNonce: operation.dispatchNonce!, evidenceDigest };
    tx.create(falBillingRecordPath(accountId, operationId), record);
   }
   return { evidenceDigest, micros: actualMicros };
  });
 } catch (error) {
  if (error instanceof StateConflict) return { status: "held", operationId, reason: error.message };
  throw error;
 }
 return account(charge);
}
export async function reconcileHostedFalBillingForAction(options: {
 db: StateDatabase;
 accountId: string;
 productionId: string;
 actionId: string;
 resolveCredential: (provider: string, revision: number, operationId: string) => Promise<string | null>;
 fetchImpl?: FetchImpl;
 clock?: () => number;
 maxClockSkewMs?: number;
}): Promise<ReconcileHostedFalBillingResult[]> {
 const membership = await prepareActionOperationMembership(options.db, options.accountId, options.productionId, options.actionId);
 const results: ReconcileHostedFalBillingResult[] = [];
 for (const operationId of membership.operationIds) {
  const result = await reconcileHostedFalBilling({ ...options, operationId });
  results.push(result);
 }
 return results;
}
