/**
 * Settlement of studio operations (Phase E step 11b; L51, L52; Q1 A, Q2 A).
 *
 * An operation that reached `result_ready` settles from one of three kinds of evidence, and from nothing else:
 * - a metered list price from a KIE success (`data.creditsConsumed` at the rate bound to its original quote).
 *   The record is written outside the settlement transaction and checked again inside it, against the poll evidence it names;
 * - fal's billing event for the request id, through the fal billing reconciliation (basis `provider_billed`);
 * - an operator invoice, a signed cost attestation, which replaces a metered settlement and records its `priorMetered`.
 * ElevenLabs speech uses the captured character-cost header; Atlas and routes without a documented charge stay reserved.
 * A missing field is never a zero charge.
 */
import { createHash, type KeyLike } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import type { FetchImpl } from "../../../../core/src/spend-authority.ts";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { CostAttestationRepository, type SignedCostAttestation } from "../cost-attestation.ts";
import { markStudioShotReadSlotsSettled } from "./call-budget.ts";
import { readFalBillingRecord, reconcileHostedFalBilling, recordFalNoRequestIdEvidence, validateFalNoRequestIdOperation, validatePostActionFalOperation, verifyFalBillingCostInTransaction, verifyFalBillingPendingEvidence, verifyFalBillingRefusedEvidence, verifyFalNoRequestIdEvidence } from "../fal-billing.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { OperationRepository, hostedOperationPath, type ProviderOperation, type VerifiedAccountingObservation } from "../operation-state.ts";
import { ledgerAmounts, readOperationLedger } from "../operation-ledger.ts";
import type { ProviderPollEvidence } from "../provider-poll-evidence.ts";
import type { ProviderCatalog } from "../provider-catalog.ts";
import { studioDigest, type StudioRunValue, type StudioSynchronousReceipt } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import { studioQuoteDigest, type StudioQuoteBinding, type StudioQuotedSettlementRate } from "./quotes.ts";
import { PROVIDER_POLL_EVIDENCE_MAX_BYTES } from "./poll-limits.ts";

export const STUDIO_COST_EVIDENCE_FORMAT = "studio-cost-evidence-v1";
export const STUDIO_POLL_EVIDENCE_POINTER_FORMAT = "studio-poll-evidence-pointer-v1";


export type MeteredKind = "atlas-prediction-price-v1" | "kie-credits-v1" | "elevenlabs-characters-v1";

/** The endpoints with a metered price in their captured response. Every other endpoint settles from an attestation only. */
const METERED_KINDS: Readonly<Record<string, MeteredKind>> = {
 "atlas.image": "atlas-prediction-price-v1",
 "atlas.video": "atlas-prediction-price-v1",
 "atlas.audio": "atlas-prediction-price-v1",
 "atlas.3d": "atlas-prediction-price-v1",
 "elevenlabs.tts": "elevenlabs-characters-v1",
 "kie.video": "kie-credits-v1",
 "kie.music": "kie-credits-v1",
};

/** The record a metered settlement is priced from. Its digest is the evidence digest the operation names. */
export interface StudioCostEvidence {
 readonly format: typeof STUDIO_COST_EVIDENCE_FORMAT;
 readonly operationId: string;
 readonly endpointId: string;
 readonly kind: MeteredKind;
 readonly pollEvidenceDigest: string;
 readonly quantity: number;
 readonly rateMicros: number | null;
 readonly micros: number;
 readonly catalogRevision: string;
}

/** The poll evidence of a studio operation, named by its operation. The poll capture writes it (see recordStudioPollEvidence). */
export interface StudioPollEvidencePointer {
 readonly format: typeof STUDIO_POLL_EVIDENCE_POINTER_FORMAT;
 readonly operationId: string;
 readonly pollEvidenceDigest: string;
}

export interface StudioMeteredSettlement {
 readonly kind: MeteredKind;
 readonly quantity: number;
 readonly rateMicros: number | null;
 readonly micros: number;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isSha256Digest = (digest: string): boolean => /^sha256:[a-f0-9]{64}$/.test(digest);

/** Where an installed operator invoice lives. This mirrors `attestationPath` in cost-attestation.ts, which is not exported. */
const attestationDocPath = (accountId: string, digest: string): string => `hostedAccounts/${hostedAccountKey(accountId)}/costAttestations/${digest.slice(7)}`;

export const studioCostEvidencePath = (accountId: string, digest: string): string => `hostedAccounts/${hostedAccountKey(accountId)}/studioCostEvidence/${Buffer.from(digest, "utf8").toString("base64url")}`;

export const studioPollEvidencePointerPath = (accountId: string, operationId: string): string => `hostedAccounts/${hostedAccountKey(accountId)}/studioPollEvidence/${Buffer.from(operationId, "utf8").toString("base64url")}`;

export interface StudioSynchronousReceiptRecord {
 readonly format: "studio-synchronous-receipt-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly operationId: string;
 readonly endpointId: string;
 readonly provider: string;
 readonly credentialRevision: number;
 readonly dispatchNonce: string;
 readonly providerJobId: string | null;
 readonly httpStatus: number;
 readonly headers: { readonly "character-cost"?: string };
}

export const studioSynchronousReceiptPath = (accountId: string, operationId: string): string =>
 `hostedAccounts/${hostedAccountKey(accountId)}/studioSynchronousReceipts/${Buffer.from(operationId, "utf8").toString("base64url")}`;

/** Persist a synchronous response before publishing its result or finishing its action. */
export async function captureStudioSynchronousReceipt(db: StateDatabase, accountId: string, operation: ProviderOperation, nonce: string, receipt: StudioSynchronousReceipt, guard?: (tx: StateTransaction, current: ProviderOperation) => Promise<void>): Promise<string> {
 const characterCost = receipt.headers?.["character-cost"];
 if (!Number.isSafeInteger(receipt.httpStatus) || receipt.httpStatus < 100 || receipt.httpStatus > 599 || (characterCost !== undefined && (typeof characterCost !== "string" || characterCost.length > 100))) throw new StateConflict("invalid synchronous provider receipt");
 return db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(accountId, operation.id));
  const path = studioSynchronousReceiptPath(accountId, operation.id);
  const existing = await tx.get<StudioSynchronousReceiptRecord>(path);
  if (!current || current.productionId !== operation.productionId || current.parentActionId !== operation.parentActionId || current.provider !== operation.provider || current.credentialRevision !== operation.credentialRevision || current.endpointId !== operation.endpointId || current.dispatchNonce !== nonce || !current.dispatchConsumed || !["dispatching", "acknowledged"].includes(current.state) || current.endpointId === undefined) throw new StateConflict("synchronous receipt operation changed");
  if (guard) await guard(tx, current);
  const record: StudioSynchronousReceiptRecord = {
   format: "studio-synchronous-receipt-v1", accountId, productionId: current.productionId,
   operationId: current.id, endpointId: current.endpointId, provider: current.provider,
   credentialRevision: current.credentialRevision, dispatchNonce: nonce, providerJobId: current.providerJobId,
   httpStatus: receipt.httpStatus, headers: characterCost === undefined ? {} : { "character-cost": characterCost },
  };
  const digest = studioDigest(record);
  if (existing !== null && studioDigest(existing) !== digest) throw new StateConflict("synchronous receipt conflict");
  if (existing === null) tx.create(path, record);
  return digest;
 });
}

export interface StudioSettlementHold { readonly reason: "unreported" | "billing_pending" | "billing_unreadable" | "unrated"; readonly evidenceDigest: string; readonly revision?: number }

/** Complete server-written reason and action lines for settlement holds. */
export const STUDIO_SETTLEMENT_HOLD_LINES: Readonly<Record<StudioSettlementHold["reason"], string>> = {
 unreported: "The provider does not report what it charged. It records the reserved amounts as spent.",
 billing_pending: "The provider has not reported a charge yet. It records the reserved amounts as spent.",
 billing_unreadable: "The studio could not read the provider's charge with this key. It records the reserved amounts as spent.",
 unrated: "The provider reported its usage, but the studio could not price it. It records the reserved amounts as spent.",
};

/** The routes an owner may write off without provider proof. */
export type UnverifiedHoldRoute = "A" | "B" | "C" | "D" | "E" | "F";
/** A: unattested terminal failure. B: fetch refused while polling. C: unusable polls past the limit.
 * D: fetch refused after acknowledgement. E: send failed after acknowledgement. F: synchronous result not saved. */
export const UNVERIFIED_HOLD_REASON: Readonly<Record<UnverifiedHoldRoute, "submission_unknown" | "route_unavailable">> = {
 A: "submission_unknown", B: "route_unavailable", C: "submission_unknown", D: "route_unavailable", E: "submission_unknown", F: "submission_unknown",
};

export const UNSAVED_RESULT_DETAIL = "The provider accepted this job, but its result was not saved. The reservation remains until it is resolved.";

export interface UnverifiedHold { readonly route: UnverifiedHoldRoute; readonly reason: "submission_unknown" | "route_unavailable"; readonly detail: string }

/** The hold a finished media action recorded, when it is a route an owner may write off. Any other result is null. */
export function unverifiedHoldOf(result: unknown): UnverifiedHold | null {
 if (typeof result !== "object" || result === null || Array.isArray(result)) return null;
 const value = result as Record<string, unknown>;
 const route = value["route"];
 if (typeof route !== "string" || !Object.prototype.hasOwnProperty.call(UNVERIFIED_HOLD_REASON, route)) return null;
 const reason = UNVERIFIED_HOLD_REASON[route as UnverifiedHoldRoute];
 const detail = value["detail"];
 if (value["outcome"] !== "held" || value["reason"] !== reason || typeof detail !== "string") return null;
 return { route: route as UnverifiedHoldRoute, reason, detail };
}

/** The evidence an owner write-off records: the hold it settles, the operation and action it binds, the admission ordinal, and the signed challenge. */
export function unverifiedWriteOffEvidence(input: { readonly challengeId: string; readonly operationId: string; readonly actionId: string; readonly admissionOrdinal: number; readonly hold: UnverifiedHold }): string {
 return studioDigest({ schema: "owner-unverified-write-off-v1", challengeId: input.challengeId, operationId: input.operationId, actionId: input.actionId, admissionOrdinal: input.admissionOrdinal, route: input.hold.route, reason: input.hold.reason, detail: input.hold.detail });
}

export interface StudioModelUsageEvidence {
 readonly format: "studio-model-usage-evidence-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly operationId: string;
 readonly endpointId: string;
 readonly provider: string;
 readonly model: string;
 readonly credentialRevision: number;
 readonly dispatchNonce: string;
 readonly resultDigest: string;
 readonly reason: "unreported" | "unrated";
 readonly usage: { readonly present: false } | { readonly present: true; readonly value: Json } | { readonly present: true; readonly withheld: "credential" | "unrepresentable" };
}

export function studioModelUsageEvidencePath(accountId: string, evidenceDigest: string): string {
 if (!isSha256Digest(evidenceDigest)) throw new StateConflict("invalid model usage evidence digest");
 return `hostedAccounts/${hostedAccountKey(accountId)}/studioModelUsageEvidence/${evidenceDigest.slice(7)}`;
}

/** Read and fence the operation and reservation before the caller commits its result and hold together. */
export async function prepareStudioSettlementHold(
 tx: StateTransaction,
 accountId: string,
 operation: ProviderOperation,
 input: { readonly reason: StudioSettlementHold["reason"]; readonly evidenceDigest: string; readonly resultDigest: string; readonly guard: (tx: StateTransaction, current: ProviderOperation) => Promise<void>; readonly acknowledgement?: { readonly providerJobId: string; readonly acknowledgementDigest: string } },
): Promise<() => void> {
 if (!["unreported", "billing_pending", "billing_unreadable", "unrated"].includes(input.reason) || !isSha256Digest(input.evidenceDigest) || !isSha256Digest(input.resultDigest) || typeof input.guard !== "function") throw new StateConflict("invalid studio settlement hold");
 const path = hostedOperationPath(accountId, operation.id);
 const current = await tx.get<ProviderOperation & { settlementHold?: StudioSettlementHold }>(path);
 const reservation = await tx.get<Reservation>(reservationPath(accountId, operation.id));
 if (!current || current.id !== operation.id || current.productionId !== operation.productionId || current.parentActionId !== operation.parentActionId ||
  current.provider !== operation.provider || current.model !== operation.model || current.endpointId !== operation.endpointId || current.credentialRevision !== operation.credentialRevision ||
  current.dispatchNonce === null || current.dispatchNonce !== operation.dispatchNonce ||
  (current.providerJobId !== operation.providerJobId && !(input.acknowledgement && current.providerJobId === input.acknowledgement.providerJobId && current.acknowledgementDigest === input.acknowledgement.acknowledgementDigest)) ||
  !["dispatching", "acknowledged", "unknown", "result_ready"].includes(current.state) ||
  (current.state !== "result_ready" && current.dispatchConsumed !== true) ||
  (current.resultDigest !== null && current.resultDigest !== input.resultDigest)) throw new StateConflict("settlement operation changed");
 const acknowledgement = input.acknowledgement;
 if (acknowledgement !== undefined && (!acknowledgement.providerJobId.trim() || Buffer.byteLength(acknowledgement.providerJobId, "utf8") > 500 ||
  !acknowledgement.acknowledgementDigest.trim() || Buffer.byteLength(acknowledgement.acknowledgementDigest, "utf8") > 500 ||
  (current.providerJobId !== null && (current.providerJobId !== acknowledgement.providerJobId || current.acknowledgementDigest !== acknowledgement.acknowledgementDigest)))) throw new StateConflict("settlement acknowledgement conflict");
 if (!reservation || reservation.actionId !== current.id || reservation.productionId !== current.productionId || reservation.maximumMicros !== current.maximumMicros ||
  reservation.status !== "reserved" || ledgerAmounts(reservation).reservedMicros !== current.maximumMicros) throw new StateConflict("settlement reservation is not open");
 await input.guard(tx, current);
 const hold: StudioSettlementHold = { reason: input.reason, evidenceDigest: input.evidenceDigest, revision: (current.settlementHold?.revision ?? 0) + 1 };
 if (current.settlementHold !== undefined) {
  if (current.state !== "result_ready" || current.resultDigest !== input.resultDigest) throw new StateConflict("studio settlement hold conflict");
  if (current.settlementHold.reason === hold.reason && current.settlementHold.evidenceDigest === hold.evidenceDigest) return () => { };
  if (!["billing_pending", "billing_unreadable"].includes(current.settlementHold.reason) || !["billing_pending", "billing_unreadable"].includes(hold.reason)) throw new StateConflict("studio settlement hold conflict");
 }
 return () => tx.set(path, { ...current, ...(acknowledgement === undefined ? {} : acknowledgement), state: "result_ready", resultDigest: input.resultDigest, settlementHold: hold });
}

/** Only a result still awaiting settlement exposes its verified hold reason. */
export async function readStudioSettlementHold(reader: Pick<StateDatabase, "get">, accountId: string, operationId: string): Promise<StudioSettlementHold | null> {
 const operation = await reader.get<ProviderOperation & { settlementHold?: StudioSettlementHold }>(hostedOperationPath(accountId, operationId));
 const hold = operation?.settlementHold;
 if (operation?.state !== "result_ready" || !hold || !isSha256Digest(hold.evidenceDigest)) return null;
 if (operation.endpointId === "fal.flux" || operation.endpointId === "fal.queue") {
  if (hold.reason === "billing_pending" && await verifyFalBillingPendingEvidence(reader, accountId, operation, hold.evidenceDigest)) return hold;
  if (hold.reason === "billing_unreadable" && await verifyFalBillingRefusedEvidence(reader, accountId, operation, hold.evidenceDigest)) return hold;
  if (hold.reason === "unreported" && await verifyFalNoRequestIdEvidence(reader, accountId, operation, hold.evidenceDigest)) return hold;
  return null;
 }
 if ((hold.reason === "unreported" || hold.reason === "unrated") && (operation.endpointId === "openai.responses" || operation.endpointId === "gemini.generate-content")) {
  const evidence = await reader.get<StudioModelUsageEvidence>(studioModelUsageEvidencePath(accountId, hold.evidenceDigest));
  if (evidence === null || evidence.format !== "studio-model-usage-evidence-v1" || evidence.accountId !== accountId || evidence.productionId !== operation.productionId ||
   evidence.operationId !== operation.id || evidence.endpointId !== operation.endpointId || evidence.provider !== operation.provider || evidence.model !== operation.model ||
   evidence.credentialRevision !== operation.credentialRevision || evidence.dispatchNonce !== operation.dispatchNonce || evidence.resultDigest !== operation.resultDigest || evidence.reason !== hold.reason ||
   !isObject(evidence.usage)) return null;
  const usage = evidence.usage as Record<string, unknown>;
  const usageKeys = Object.keys(usage).sort().join(",");
  if (hold.reason === "unreported" ? usage.present !== false || usageKeys !== "present" :
   usage.present !== true || !((usageKeys === "present,value") || (usageKeys === "present,withheld" && (usage.withheld === "credential" || usage.withheld === "unrepresentable")))) return null;
  try { return studioDigest(evidence) === hold.evidenceDigest ? hold : null; } catch { return null; }
 }
 if ((METERED_KINDS[operation.endpointId ?? ""] === "atlas-prediction-price-v1" && hold.reason === "unreported") ||
  (operation.provider === "sand" && operation.endpointId === "sand.video" && hold.reason === "unreported") ||
  ((operation.endpointId === "kie.video" || operation.endpointId === "kie.music") && (hold.reason === "unreported" || hold.reason === "unrated"))) {
  return await verifiedPollEvidence(reader, accountId, operation, hold.evidenceDigest) === null ? null : hold;
 }
 return hold.reason === "unreported" ? hold : null;
}

/** The poll evidence record a digest names, at the path `captureProviderPollEvidence` writes it. */
function pollEvidencePath(accountId: string, digest: string): string {
 if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw new StateConflict("invalid poll evidence digest");
 return `hostedAccounts/${hostedAccountKey(accountId)}/providerPollEvidence/${digest.slice(7)}`;
}

/** Records which poll evidence a studio operation's completed poll produced. Called inside the poll capture's transaction. */
export async function recordStudioPollEvidence(tx: StateTransaction, accountId: string, operationId: string, pollEvidenceDigest: string): Promise<void> {
 if (!/^sha256:[a-f0-9]{64}$/.test(pollEvidenceDigest)) throw new StateConflict("invalid poll evidence digest");
 const path = studioPollEvidencePointerPath(accountId, operationId);
 const existing = await tx.get<StudioPollEvidencePointer>(path);
 if (existing && existing.pollEvidenceDigest !== pollEvidenceDigest) throw new StateConflict("studio poll evidence conflict");
 if (!existing) tx.create(path, { format: STUDIO_POLL_EVIDENCE_POINTER_FORMAT, operationId, pollEvidenceDigest });
}

/** Multiply a reported decimal by an integer rate and round once in integer arithmetic. */
function decimalCostMicros(value: number, multiplier: number): number | null {
 if (!Number.isFinite(value) || value < 0 || value > Number.MAX_SAFE_INTEGER || !Number.isSafeInteger(multiplier) || multiplier < 0) return null;
 const match = /^(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i.exec(value.toString());
 if (match === null) return null;
 const fractional = match[2] ?? "";
 const exponent = Number(match[3] ?? 0) - fractional.length;
 const digits = BigInt(match[1]! + fractional) * BigInt(multiplier);
 const denominator = exponent < 0 ? 10n ** BigInt(-exponent) : 1n;
 const micros = exponent >= 0 ? digits * 10n ** BigInt(exponent) : (digits + denominator - 1n) / denominator;
 return micros <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(micros) : null;
}

/** The charge from a response and its bound rate, or null when the endpoint has no documented metered charge. */
export function studioMeteredSettlement(endpointId: string, response: unknown, quotedRate?: StudioQuotedSettlementRate): StudioMeteredSettlement | null {
 const kind = METERED_KINDS[endpointId];
 if (kind === undefined || !isObject(response)) return null;
 if (kind === "elevenlabs-characters-v1") {
  if (quotedRate?.kind !== "elevenlabs-characters" || !isObject(response["headers"])) return null;
  const header = response["headers"]["character-cost"];
  if (typeof header !== "string" || !/^\d+$/.test(header)) return null;
  const quantity = Number(header);
  const rate = quotedRate.amountMicros;
  if (!Number.isSafeInteger(quantity) || quantity < 0 || !Number.isSafeInteger(rate) || rate <= 0) return null;
  const micros = (BigInt(quantity) * BigInt(rate) + 999n) / 1000n;
  return micros > BigInt(Number.MAX_SAFE_INTEGER) ? null : { kind, quantity, rateMicros: rate, micros: Number(micros) };
 }
 if (!isObject(response["data"])) return null;
 const data = response["data"];
 if (kind === "atlas-prediction-price-v1") return null;
 if (data["state"] !== "success") return null;
 const credits = data["creditsConsumed"];
 if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0 || credits > Number.MAX_SAFE_INTEGER) return null;
 if (quotedRate?.kind !== "kie-credit") return null;
 const rate = quotedRate.amountMicros;
 if (rate === undefined || !Number.isSafeInteger(rate) || rate < 0) return null;
 const micros = decimalCostMicros(credits, rate);
 return micros === null ? null : { kind, quantity: credits, rateMicros: rate, micros };
}

export function studioSettlementOperationIds(run: StudioRunValue): string[] {
 const ids = (run.attempts ?? []).filter((attempt) => attempt.outcome === "result" && attempt.operationId !== null).map((attempt) => attempt.operationId as string);
 return [...new Set(ids)];
}

export interface StudioCostVerifierOptions {
 readonly accountId: string;
 readonly store: ArtifactStore;
 /** Verifies operator invoices. Absent, only metered and fal evidence settles. */
 readonly costAttestations?: CostAttestationRepository | undefined;
 readonly catalog?: (() => ProviderCatalog) | undefined;
 readonly readBytes?: ((digest: string) => Promise<Uint8Array>) | undefined;
}

export type StudioCostVerifier = (tx: StateTransaction, operation: ProviderOperation, evidenceDigest: string, kind: "result" | "not_submitted") => Promise<VerifiedAccountingObservation>;

/** The settlement authority's `cost` for a studio operation. Re-reads its evidence inside the transaction (L51). */
export function createStudioCostVerifier(options: StudioCostVerifierOptions): StudioCostVerifier {
 const { accountId, store } = options;

 return async (tx, operation, evidenceDigest, kind) => {
  if (kind !== "result") throw new StateConflict("studio settlement establishes no non-submission");
  const endpointId = operation.endpointId;
  if (endpointId === undefined) throw new StateConflict("studio cost verifier needs a studio operation");
  if (endpointId === "fal.flux" || endpointId === "fal.queue") {
   // An operator invoice for a fal still settles as any endpoint's does (L51). A digest that names no invoice is a
   // billing event, checked against its fal evidence. An unknown digest matches neither and is refused by that check.
   if (options.costAttestations !== undefined && isSha256Digest(evidenceDigest) && (await tx.get(attestationDocPath(accountId, evidenceDigest))) !== null) {
    const invoiced = await options.costAttestations.verifyCostInTransaction(tx, operation, evidenceDigest, kind);
    return { basis: "operator_invoice", micros: invoiced, evidenceDigest };
   }
   const micros = await verifyFalBillingCostInTransaction(tx, accountId, operation, evidenceDigest, kind);
   return { basis: "provider_billed", micros, evidenceDigest };
  }
  const record = await tx.get<StudioCostEvidence>(studioCostEvidencePath(accountId, evidenceDigest));
  if (record !== null) {
   await verifyMeteredRecord(tx, accountId, operation, evidenceDigest, record, store, options.readBytes);
   return { basis: "metered_list_price", micros: record.micros, evidenceDigest };
  }
  if (options.costAttestations === undefined) throw new StateConflict("studio cost evidence unavailable");
  const micros = await options.costAttestations.verifyCostInTransaction(tx, operation, evidenceDigest, kind);
  return { basis: "operator_invoice", micros, evidenceDigest };
 };
}

type StoredStudioOperation = ProviderOperation & Partial<Pick<StudioQuoteBinding, "catalogRevision" | "quoteRef" | "scope" | "settlementRate">>;

function boundRate(operation: ProviderOperation): StudioQuotedSettlementRate | undefined {
 const saved = operation as StoredStudioOperation;
 if (saved.settlementRate === undefined) return undefined;
 if (saved.quoteRef === undefined || saved.catalogRevision === undefined || saved.endpointId === undefined || saved.quoteSource === undefined || saved.transportDigest === undefined ||
  studioQuoteDigest({ provider: saved.provider, model: saved.model, endpointId: saved.endpointId, quoteSource: saved.quoteSource, quoteRef: saved.quoteRef, maximumMicros: saved.maximumMicros, catalogRevision: saved.catalogRevision, requestDigest: saved.requestDigest, transportDigest: saved.transportDigest, ...(saved.scope === undefined ? {} : { scope: saved.scope }), ...(saved.settlementRate === undefined ? {} : { settlementRate: saved.settlementRate }) }) !== saved.quoteDigest) throw new StateConflict("studio bound quote changed");
 return saved.settlementRate;
}


function receiptMatches(receipt: StudioSynchronousReceiptRecord, accountId: string, operation: ProviderOperation): boolean {
 return receipt.format === "studio-synchronous-receipt-v1" && receipt.accountId === accountId && receipt.productionId === operation.productionId && receipt.operationId === operation.id &&
  receipt.endpointId === operation.endpointId && receipt.provider === operation.provider && receipt.providerJobId === operation.providerJobId &&
  receipt.dispatchNonce === operation.dispatchNonce && receipt.credentialRevision === operation.credentialRevision && receipt.httpStatus >= 200 && receipt.httpStatus < 300;
}

async function isUnsavedRouteF(reader: Pick<StateTransaction, "get">, accountId: string, operation: ProviderOperation): Promise<boolean> {
 const parent = await reader.get<Action>(hostedActionPath(accountId, operation.parentActionId));
 // The route predicate imports this module; defer the import to avoid its initialization cycle.
 const { unverifiedWriteOffHold } = await import("./unverified-write-off.ts");
 return unverifiedWriteOffHold(operation, parent, null)?.route === "F";
}

export type StudioRecordedCharge = { readonly kind: "fal_bill" | "synchronous_receipt"; readonly evidenceDigest: string };

export async function readStudioRecordedCharge(reader: Pick<StateTransaction, "get">, accountId: string, operation: ProviderOperation): Promise<StudioRecordedCharge | null> {
 if ((operation.endpointId === "fal.flux" || operation.endpointId === "fal.queue") && operation.providerJobId !== null) {
  const bill = await readFalBillingRecord(reader, accountId, operation);
  return bill === null ? null : { kind: "fal_bill", evidenceDigest: bill.evidenceDigest };
 }
 if (operation.endpointId !== "elevenlabs.tts" || !(await isUnsavedRouteF(reader, accountId, operation))) return null;
 const receipt = await reader.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(accountId, operation.id));
 if (receipt === null || !receiptMatches(receipt, accountId, operation) || (operation as StoredStudioOperation).catalogRevision === undefined ||
  studioMeteredSettlement(operation.endpointId, receipt, boundRate(operation)) === null) return null;
 return { kind: "synchronous_receipt", evidenceDigest: studioDigest(receipt) };
}

function pollMatches(poll: ProviderPollEvidence, accountId: string, operation: ProviderOperation): boolean {
 return poll.accountId === accountId && poll.productionId === operation.productionId && poll.logicalStepId === operation.logicalStepId &&
  poll.operationId === operation.id && poll.provider === operation.provider && poll.providerJobId === operation.providerJobId &&
  poll.dispatchNonce === operation.dispatchNonce && poll.credentialRevision === operation.credentialRevision && poll.endpointId === operation.endpointId && poll.httpStatus === 200;
}

/** Reconstruct the poll capture's original field order before checking its content-addressed identity. */
async function verifiedPollEvidence(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, evidenceDigest: string): Promise<ProviderPollEvidence | null> {
 if (!isSha256Digest(evidenceDigest)) return null;
 const pointer = await reader.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
 if (pointer?.format !== STUDIO_POLL_EVIDENCE_POINTER_FORMAT || pointer.operationId !== operation.id || pointer.pollEvidenceDigest !== evidenceDigest) return null;
 const poll = await reader.get<ProviderPollEvidence>(pollEvidencePath(accountId, evidenceDigest));
 if (poll === null || !pollMatches(poll, accountId, operation)) return null;
 const evidence = {
  accountId: poll.accountId, operationId: poll.operationId, productionId: poll.productionId, logicalStepId: poll.logicalStepId,
  provider: poll.provider, providerJobId: poll.providerJobId, dispatchNonce: poll.dispatchNonce, credentialRevision: poll.credentialRevision,
  httpStatus: poll.httpStatus, responseDigest: poll.responseDigest, ...(poll.endpointId === undefined ? {} : { endpointId: poll.endpointId }),
 };
 return `sha256:${createHash("sha256").update(JSON.stringify(evidence)).digest("hex")}` === evidenceDigest ? poll : null;
}

export type SavedSandPoll = { readonly kind: "absent" | "invalid" | "unavailable" } | { readonly kind: "terminal"; readonly status: "succeeded" | "failed" | "cancelled" | "expired"; readonly evidenceDigest: string };

/** Verify the persisted response bytes and the account, job, nonce and credential that captured them. */
export async function readSavedSandPoll(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, readBytes: ((digest: string) => Promise<Uint8Array>) | undefined): Promise<SavedSandPoll> {
 const pointer = await reader.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
 if (pointer === null) return { kind: "absent" };
 if (operation.provider !== "sand" || operation.endpointId !== "sand.video" || operation.model !== "magi-2" || operation.state !== "acknowledged") return { kind: "invalid" };
 const poll = await verifiedPollEvidence(reader, accountId, operation, pointer.pollEvidenceDigest);
 if (poll === null) return { kind: "invalid" };
 if (readBytes === undefined) return { kind: "unavailable" };
 let bytes: Uint8Array;
 try { bytes = await readBytes(poll.responseDigest); } catch { return { kind: "unavailable" }; }
 try {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 1 || bytes.byteLength > PROVIDER_POLL_EVIDENCE_MAX_BYTES || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== poll.responseDigest) return { kind: "invalid" };
  const body: unknown = JSON.parse(new TextDecoder().decode(bytes));
  if (!isObject(body) || (body.id !== undefined && body.id !== operation.providerJobId)) return { kind: "invalid" };
  if (body.status !== "succeeded" && body.status !== "failed" && body.status !== "cancelled" && body.status !== "expired") return { kind: "invalid" };
  if (body.status === "succeeded" && (!isObject(body.content) || typeof body.content.video_url !== "string" || !body.content.video_url)) return { kind: "invalid" };
  return { kind: "terminal", status: body.status, evidenceDigest: pointer.pollEvidenceDigest };
 } catch { return { kind: "invalid" }; }
}

/** Fence a recovered receipt again inside the action's finishing transaction. */
export async function savedSandPollStillBound(reader: Pick<StateDatabase, "get">, accountId: string, operation: ProviderOperation, evidenceDigest: string): Promise<boolean> {
 const current = await reader.get<ProviderOperation>(hostedOperationPath(accountId, operation.id));
 if (!current || current.state !== "acknowledged" || current.id !== operation.id || current.productionId !== operation.productionId ||
  current.parentActionId !== operation.parentActionId || current.provider !== operation.provider || current.model !== operation.model ||
  current.operationClass !== operation.operationClass || current.endpointId !== operation.endpointId || current.logicalStepId !== operation.logicalStepId ||
  current.requestDigest !== operation.requestDigest || current.transportDigest !== operation.transportDigest || current.providerJobId !== operation.providerJobId ||
  current.dispatchNonce !== operation.dispatchNonce || current.credentialRevision !== operation.credentialRevision) return false;
 return await verifiedPollEvidence(reader, accountId, current, evidenceDigest) !== null;
}

export type StudioOxenPollStatus = "failed" | "cancelled" | "succeeded" | "pending" | "unparseable";

type StudioFailureEndpoint = "oxen.video" | "fal.queue" | "atlas.image";

function supportsFailureEvidence(operation: ProviderOperation): operation is ProviderOperation & { readonly endpointId: StudioFailureEndpoint; readonly operationClass: string } {
 return (operation.provider === "oxen" && operation.endpointId === "oxen.video" && operation.operationClass === "shot-video") ||
  (operation.provider === "fal" && operation.endpointId === "fal.queue" && operation.operationClass === "still-edit") ||
  (operation.provider === "atlasCloud" && operation.endpointId === "atlas.image" && operation.operationClass === "still-edit");
}

export interface StudioVerifiedPollResponse {
 readonly pollEvidenceDigest: string;
 readonly responseDigest: string;
 readonly responseBytes: number;
 readonly status: StudioOxenPollStatus;
}

export interface StudioProviderFailureRecord {
 readonly format: "studio-provider-failure-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly operationId: string;
 readonly parentActionId: string;
 readonly endpointId: StudioFailureEndpoint;
 readonly provider: string;
 readonly model: string;
 readonly operationClass: string;
 readonly transportDigest: string;
 readonly providerJobId: string;
 readonly dispatchNonce: string;
 readonly credentialRevision: number;
 readonly pollEvidenceDigest: string;
 readonly responseDigest: string;
 readonly responseBytes: number;
 readonly status: "failed" | "cancelled";
 readonly recordedAtMs: number;
}

export interface StudioProviderFailureSnapshot {
 readonly format: "studio-provider-failure-snapshot-v1";
 readonly accountId: string;
 readonly productionId: string;
 readonly operationId: string;
 readonly parentActionId: string;
 readonly parentTerminal: "succeeded" | "failed" | "production_terminal";
 readonly parentStatus: Action["status"];
 readonly productionStatus: Production["status"];
 readonly providerJobId: string;
 readonly dispatchNonce: string;
 readonly operationClass: string;
 readonly transportDigest: string;
 readonly credentialRevision: number;
 readonly failureRecordDigest: string;
 readonly pollEvidenceDigest: string;
 readonly responseDigest: string;
 readonly responseBytes: number;
 readonly status: "failed" | "cancelled";
}

export function studioProviderFailurePath(accountId: string, operationId: string): string {
 return `${hostedOperationPath(accountId, operationId)}/studioProviderFailure/current`;
}

export function studioProviderFailureSnapshotDigest(snapshot: StudioProviderFailureSnapshot): string {
 return studioDigest(snapshot);
}

function describesTimeout(value: Record<string, unknown>): boolean {
 const error = value["error"];
 const details = isObject(error) ? [error["message"], error["code"], error["type"]] : [error];
 return [...details, value["error_type"]].some((part) => typeof part === "string" && /time(?:d)?[ _-]*out|deadline[ _-]*exceeded/i.test(part));
}

/** Parse only the failure shapes used by the matching provider transport. A missing body ID is
 * permitted for fal and Atlas because their authenticated, authorized poll is bound to the job;
 * an ID supplied by the provider must still agree. No response proves an amount charged. */
function providerPollStatus(endpointId: StudioFailureEndpoint, providerJobId: string, bytes: Uint8Array): StudioOxenPollStatus {
 let value: unknown;
 try { value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
 catch { return "unparseable"; }
 if (!isObject(value)) return "unparseable";
 if (endpointId === "oxen.video") {
  if (value["generation_id"] !== providerJobId) return "unparseable";
  const status = value["status"];
  return status === "failed" || status === "cancelled" || status === "succeeded" ? status : status === "queued" || status === "processing" ? "pending" : "unparseable";
 }
 if (endpointId === "fal.queue") {
  if ("request_id" in value && value["request_id"] !== providerJobId) return "unparseable";
  const status = value["status"];
  if (status === "IN_QUEUE" || status === "IN_PROGRESS") return "pending";
  // fal documents a failure only as COMPLETED with a non-empty error (fal-queue.md:182-196). Its FAILED status is undocumented, so it is held.
  const error = value["error"];
  if (status !== "COMPLETED" || typeof error !== "string" || error.trim().length === 0 || describesTimeout(value)) return "unparseable";
  return "failed";
 }
 if ("code" in value && value["code"] !== 200 && value["code"] !== "200") return "unparseable";
 const nested = value["data"];
 const data: Record<string, unknown> = isObject(nested) ? nested : value;
 if ("id" in data && data["id"] !== providerJobId) return "unparseable";
 const rawStatus = data["status"];
 const status = typeof rawStatus === "string" ? rawStatus.toLowerCase() : "";
 if (status === "created" || status === "pending" || status === "processing") return "pending";
 return status === "failed" && !describesTimeout(value) && !describesTimeout(data) ? "failed" : "unparseable";
}

/** Read and hash a bounded, production-granted response without creating a cache file. */
async function readProviderPollResponse(media: Pick<StudioMediaStore, "stat" | "readRange">, address: StudioAddress, endpointId: StudioFailureEndpoint, providerJobId: string, responseDigest: string): Promise<{ readonly responseBytes: number; readonly status: StudioOxenPollStatus }> {
 if (!providerJobId || !isSha256Digest(responseDigest)) throw new StateConflict("invalid provider response binding");
 const item = await media.stat(address, responseDigest);
 if (item === null || item.digest !== responseDigest || !Number.isSafeInteger(item.bytes) || item.bytes < 1 || item.bytes > 1_048_576) throw new StateConflict("provider response is unavailable or too large");
 const bytes = await media.readRange(address, responseDigest, { start: 0, end: item.bytes - 1 });
 if (bytes === null || bytes.byteLength !== item.bytes || `sha256:${createHash("sha256").update(bytes).digest("hex")}` !== responseDigest) throw new StateConflict("provider response does not match its digest");
 return { responseBytes: item.bytes, status: providerPollStatus(endpointId, providerJobId, bytes) };
}

/** Oxen reconciliation also reads captured responses before a job is acknowledged. */
export async function readStudioUnknownFailureResponse(media: Pick<StudioMediaStore, "stat" | "readRange">, address: StudioAddress, providerJobId: string, responseDigest: string): Promise<{ readonly responseBytes: number; readonly status: StudioOxenPollStatus }> {
 return readProviderPollResponse(media, address, "oxen.video", providerJobId, responseDigest);
}

/** Resolve an operation-bound poll response outside the state transaction. */
export async function readStudioPollResponse(db: StateDatabase, media: Pick<StudioMediaStore, "stat" | "readRange">, address: StudioAddress, operation: ProviderOperation): Promise<StudioVerifiedPollResponse | null> {
 if (operation.productionId !== address.productionId || !supportsFailureEvidence(operation) ||
  operation.state !== "acknowledged" || operation.dispatchConsumed !== true || !operation.providerJobId || !operation.dispatchNonce) throw new StateConflict("invalid provider poll operation");
 const pointer = await db.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(address.accountId, operation.id));
 if (pointer === null) return null;
 const poll = await verifiedPollEvidence(db, address.accountId, operation, pointer.pollEvidenceDigest);
 if (poll === null) throw new StateConflict("studio poll evidence does not bind this operation");
 const response = await readProviderPollResponse(media, address, operation.endpointId, operation.providerJobId, poll.responseDigest);
 return { pollEvidenceDigest: pointer.pollEvidenceDigest, responseDigest: poll.responseDigest, ...response };
}

function sameFailureOperation(current: ProviderOperation | null, expected: ProviderOperation, address: StudioAddress): current is ProviderOperation & { readonly endpointId: StudioFailureEndpoint; readonly operationClass: string } {
 return current !== null && supportsFailureEvidence(current) && current.id === expected.id && current.productionId === address.productionId && current.productionId === expected.productionId &&
  current.parentActionId === expected.parentActionId && current.logicalStepId === expected.logicalStepId && current.state === "acknowledged" &&
  current.provider === expected.provider && current.endpointId === expected.endpointId &&
  current.model === expected.model && current.operationClass === expected.operationClass &&
  typeof current.transportDigest === "string" && current.transportDigest.length > 0 && current.transportDigest === expected.transportDigest &&
  typeof current.providerJobId === "string" && current.providerJobId.length > 0 && current.providerJobId === expected.providerJobId &&
  typeof current.dispatchNonce === "string" && current.dispatchNonce.length > 0 && current.dispatchNonce === expected.dispatchNonce &&
  current.dispatchConsumed === true && current.resultDigest === null && current.actualMicros === null && current.costEvidenceDigest === null &&
  Number.isSafeInteger(current.credentialRevision) && current.credentialRevision > 0 && current.credentialRevision === expected.credentialRevision;
}

function matchesFailureRecord(record: StudioProviderFailureRecord | null, address: StudioAddress, operation: ProviderOperation): record is StudioProviderFailureRecord {
 return record !== null && record.format === "studio-provider-failure-v1" && record.accountId === address.accountId && record.productionId === address.productionId &&
  supportsFailureEvidence(operation) && record.operationId === operation.id && record.parentActionId === operation.parentActionId && record.provider === operation.provider &&
  record.endpointId === operation.endpointId && record.model === operation.model &&
  record.operationClass === operation.operationClass && record.transportDigest === operation.transportDigest &&
  record.providerJobId === operation.providerJobId && record.dispatchNonce === operation.dispatchNonce && record.credentialRevision === operation.credentialRevision &&
  isSha256Digest(record.pollEvidenceDigest) && isSha256Digest(record.responseDigest) && Number.isSafeInteger(record.responseBytes) &&
  record.responseBytes > 0 && record.responseBytes <= 1_048_576 && Number.isSafeInteger(record.recordedAtMs) && record.recordedAtMs >= 0 &&
  (record.status === "failed" || (record.status === "cancelled" && operation.provider === "oxen"));
}

/** Store a claim-fenced attestation referring to the already captured poll response. */
export async function recordStudioProviderFailure(db: StateDatabase, address: StudioAddress, operation: ProviderOperation, verified: StudioVerifiedPollResponse, guard: (tx: StateTransaction) => Promise<void>): Promise<string> {
 if ((verified.status !== "failed" && verified.status !== "cancelled") || !isSha256Digest(verified.pollEvidenceDigest) || !isSha256Digest(verified.responseDigest) ||
  !Number.isSafeInteger(verified.responseBytes) || verified.responseBytes < 1 || verified.responseBytes > 1_048_576 || typeof guard !== "function") throw new StateConflict("invalid provider failure evidence");
 const status = verified.status;
 const recordedAtMs = Date.now();
 return db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
  if (!sameFailureOperation(current, operation, address)) throw new StateConflict("provider failure operation changed");
  if (status === "cancelled" && current.provider !== "oxen") throw new StateConflict("provider failure status changed");
  const poll = await verifiedPollEvidence(tx, address.accountId, current, verified.pollEvidenceDigest);
  const path = studioProviderFailurePath(address.accountId, operation.id);
  const existing = await tx.get<StudioProviderFailureRecord>(path);
  if (poll === null || poll.responseDigest !== verified.responseDigest) throw new StateConflict("provider failure poll evidence changed");
  await guard(tx);
  const record: StudioProviderFailureRecord = {
   format: "studio-provider-failure-v1", accountId: address.accountId, productionId: address.productionId,
   operationId: current.id, parentActionId: current.parentActionId, endpointId: current.endpointId, provider: current.provider, model: current.model,
   operationClass: current.operationClass!, transportDigest: current.transportDigest!,
   providerJobId: current.providerJobId!, dispatchNonce: current.dispatchNonce!, credentialRevision: current.credentialRevision,
   pollEvidenceDigest: verified.pollEvidenceDigest, responseDigest: verified.responseDigest, responseBytes: verified.responseBytes,
   status, recordedAtMs: existing?.recordedAtMs ?? recordedAtMs,
  };
  if (existing !== null && (!matchesFailureRecord(existing, address, current) || studioDigest(existing) !== studioDigest(record))) throw new StateConflict("provider failure evidence conflict");
  if (existing === null) tx.create(path, record);
  return studioDigest(record);
 });
}

/** Attest the exact response captured by an authorized poll while its worker lease still holds. */
export async function recordStudioCapturedProviderFailure(db: StateDatabase, address: StudioAddress, operation: ProviderOperation, pollEvidenceDigest: string, responseBytes: Uint8Array, guard: (tx: StateTransaction) => Promise<void>): Promise<boolean> {
 if (!supportsFailureEvidence(operation) || !operation.providerJobId || !(responseBytes instanceof Uint8Array) || responseBytes.byteLength < 1 || responseBytes.byteLength > 1_048_576) return false;
 const status = providerPollStatus(operation.endpointId, operation.providerJobId, responseBytes);
 if (status !== "failed" && status !== "cancelled") return false;
 const responseDigest = `sha256:${createHash("sha256").update(responseBytes).digest("hex")}`;
 const poll = await verifiedPollEvidence(db, address.accountId, operation, pollEvidenceDigest);
 if (poll === null || poll.responseDigest !== responseDigest) return false;
 await recordStudioProviderFailure(db, address, operation, { pollEvidenceDigest, responseDigest, responseBytes: responseBytes.byteLength, status }, guard);
 return true;
}
function failureParentTerminal(action: Action, production: Production): StudioProviderFailureSnapshot["parentTerminal"] | null {
 if (action.status === "succeeded" || action.status === "failed") return action.status;
 return (action.status === "pending" || action.status === "running") && (production.status === "completed" || production.status === "cancelled") ? "production_terminal" : null;
}


/** Re-read only durable documents; called inside the transaction that uses a prepared snapshot. */
export async function verifyStudioProviderFailureInTransaction(tx: Pick<StateTransaction, "get">, snapshot: StudioProviderFailureSnapshot): Promise<void> {
 const address = { accountId: snapshot.accountId, productionId: snapshot.productionId };
 if (snapshot.format !== "studio-provider-failure-snapshot-v1" || !isSha256Digest(snapshot.failureRecordDigest) ||
  !isSha256Digest(snapshot.pollEvidenceDigest) || !isSha256Digest(snapshot.responseDigest)) throw new StateConflict("invalid provider failure snapshot");
 const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, snapshot.operationId));
 const record = await tx.get<StudioProviderFailureRecord>(studioProviderFailurePath(address.accountId, snapshot.operationId));
 const reservation = await tx.get<Reservation>(reservationPath(address.accountId, snapshot.operationId));
 const action = await tx.get<Action>(hostedActionPath(address.accountId, snapshot.parentActionId));
 const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (operation === null || operation.id !== snapshot.operationId || !sameFailureOperation(operation, operation, address) || operation.parentActionId !== snapshot.parentActionId ||
  operation.operationClass !== snapshot.operationClass || operation.transportDigest !== snapshot.transportDigest ||
  operation.providerJobId !== snapshot.providerJobId || operation.dispatchNonce !== snapshot.dispatchNonce || operation.credentialRevision !== snapshot.credentialRevision ||
  !matchesFailureRecord(record, address, operation) || studioDigest(record) !== snapshot.failureRecordDigest ||
  record.pollEvidenceDigest !== snapshot.pollEvidenceDigest || record.responseDigest !== snapshot.responseDigest || record.responseBytes !== snapshot.responseBytes || record.status !== snapshot.status ||
  reservation === null || reservation.actionId !== operation.id || reservation.productionId !== address.productionId || reservation.status !== "reserved" ||
  reservation.actualMicros !== null || reservation.settlementEvidence !== null || reservation.maximumMicros !== operation.maximumMicros || ledgerAmounts(reservation).reservedMicros !== operation.maximumMicros ||
  action === null || action.id !== snapshot.parentActionId || action.productionId !== address.productionId || action.status !== snapshot.parentStatus ||
  production === null || production.id !== address.productionId || production.status !== snapshot.productionStatus ||
  failureParentTerminal(action, production) !== snapshot.parentTerminal) throw new StateConflict("provider failure binding moved");
 const poll = await verifiedPollEvidence(tx, address.accountId, operation, snapshot.pollEvidenceDigest);
 if (poll === null || poll.responseDigest !== snapshot.responseDigest) throw new StateConflict("provider failure poll evidence moved");
}

/** Prepare a server-owned snapshot from the actual response, then fence its documents. */
export async function prepareStudioProviderFailure(db: StateDatabase, media: Pick<StudioMediaStore, "stat" | "readRange">, address: StudioAddress, operationId: string): Promise<StudioProviderFailureSnapshot | null> {
 const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, operationId));
 if (operation === null || operation.id !== operationId || !sameFailureOperation(operation, operation, address)) return null;
 const record = await db.get<StudioProviderFailureRecord>(studioProviderFailurePath(address.accountId, operationId));
 if (!matchesFailureRecord(record, address, operation)) return null;
 const reservation = await db.get<Reservation>(reservationPath(address.accountId, operation.id));
 if (reservation === null || reservation.actionId !== operation.id || reservation.productionId !== address.productionId ||
  reservation.status !== "reserved" || reservation.actualMicros !== null || reservation.settlementEvidence !== null ||
  reservation.maximumMicros !== operation.maximumMicros || ledgerAmounts(reservation).reservedMicros !== operation.maximumMicros) return null;
 const action = await db.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
 if (action === null || action.id !== operation.parentActionId || action.productionId !== address.productionId) return null;
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null || production.id !== address.productionId) return null;
 const parentTerminal = failureParentTerminal(action, production);
 if (parentTerminal === null) return null;
 const response = await readStudioPollResponse(db, media, address, operation);
 if (response === null || response.pollEvidenceDigest !== record.pollEvidenceDigest || response.responseDigest !== record.responseDigest ||
  response.responseBytes !== record.responseBytes || response.status !== record.status) return null;
 const snapshot: StudioProviderFailureSnapshot = {
  format: "studio-provider-failure-snapshot-v1", accountId: address.accountId, productionId: address.productionId,
  operationId, parentActionId: operation.parentActionId, parentTerminal, parentStatus: action.status, productionStatus: production.status,
  operationClass: record.operationClass, transportDigest: record.transportDigest,
  providerJobId: operation.providerJobId!, dispatchNonce: operation.dispatchNonce!, credentialRevision: operation.credentialRevision,
  failureRecordDigest: studioDigest(record), pollEvidenceDigest: record.pollEvidenceDigest, responseDigest: record.responseDigest,
  responseBytes: record.responseBytes, status: record.status,
 };
 await db.transaction((tx) => verifyStudioProviderFailureInTransaction(tx, snapshot));
 return snapshot;
}

/** Re-read the captured response and the operation's original bound rate before touching a budget. */
async function verifyMeteredRecord(tx: StateTransaction, accountId: string, operation: ProviderOperation, digest: string, record: StudioCostEvidence, store: ArtifactStore, readBytes?: (digest: string) => Promise<Uint8Array>): Promise<void> {
 const endpointId = operation.endpointId ?? "";
 const kind = METERED_KINDS[endpointId];
 if (kind === undefined || kind === "atlas-prediction-price-v1") throw new StateConflict("this endpoint has no metered price: it settles on an attestation");
 const rate = boundRate(operation);
 if (kind === "kie-credits-v1" && rate?.kind !== "kie-credit") throw new StateConflict("KIE settlement has no bound credit rate");
 const expectedRevision = (operation as StoredStudioOperation).catalogRevision;
 if (expectedRevision === undefined || record.format !== STUDIO_COST_EVIDENCE_FORMAT || record.operationId !== operation.id || record.endpointId !== endpointId || record.kind !== kind || record.catalogRevision !== expectedRevision || studioDigest(record) !== digest) throw new StateConflict("studio cost evidence mismatch");
 let response: unknown;
 if (kind === "elevenlabs-characters-v1") {
  const receipt = await tx.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(accountId, operation.id));
  if (receipt === null || !receiptMatches(receipt, accountId, operation) || studioDigest(receipt) !== record.pollEvidenceDigest) throw new StateConflict("synchronous receipt does not bind this operation");
  response = receipt;
 } else {
  const poll = await verifiedPollEvidence(tx, accountId, operation, record.pollEvidenceDigest);
  if (poll === null) throw new StateConflict("studio poll evidence does not bind this operation");
  if (!(await store.verify(poll.responseDigest as ArtifactDigest)) || readBytes === undefined) throw new StateConflict("studio poll response is not intact");
  try {
   const bytes = await readBytes(poll.responseDigest);
   if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== poll.responseDigest) throw new StateConflict("studio poll response is not intact");
   response = JSON.parse(new TextDecoder().decode(bytes));
  } catch (error) {
   if (error instanceof StateConflict) throw error;
   throw new StateConflict("studio poll response is not JSON");
  }
  if (!isObject(response) || !isObject(response["data"]) || response["data"]["taskId"] !== operation.providerJobId) throw new StateConflict("studio poll response does not bind this operation");
 }
 const derived = studioMeteredSettlement(endpointId, response, rate);
 if (derived === null || derived.kind !== record.kind || derived.quantity !== record.quantity || derived.rateMicros !== record.rateMicros || derived.micros !== record.micros) throw new StateConflict("studio cost evidence amount does not re-derive");
}

export interface StudioSettlementOptions {
 readonly store: ArtifactStore;
 /** The verified bytes of an artifact, read by its digest. The process reads the file at the artifact's path. */
 readonly readBytes: (digest: string) => Promise<Uint8Array>;
 readonly resolveCredential: (provider: string, revision: number, operationId: string) => Promise<string | null>;
 readonly attestations?: readonly SignedCostAttestation[] | undefined;
 readonly trustedCostSignerKeys?: Readonly<Record<string, KeyLike>> | undefined;
 readonly fetchImpl?: FetchImpl | undefined;
 readonly catalog?: (() => ProviderCatalog) | undefined;
 readonly clock?: (() => number) | undefined;
 readonly maxClockSkewMs?: number | undefined;
}

export type StudioSettlementOutcome =
 | { readonly status: "settled"; readonly operationId: string; readonly basis: VerifiedAccountingObservation["basis"]; readonly micros: number; readonly evidenceDigest: string }
 | { readonly status: "waiting"; readonly operationId: string; readonly reason: string };

const refuse = async (): Promise<never> => {
 throw new StateConflict("studio settlement cannot quote or dispatch");
};

/** Records the settlement of one operation under the verifier, with the permit its dispatch consumed. */
async function recordSettlement(db: StateDatabase, accountId: string, options: StudioSettlementOptions, operation: ProviderOperation, evidenceDigest: string, costs?: CostAttestationRepository): Promise<void> {
 const operations = new OperationRepository(db, accountId, {
  maxClockSkewMs: options.maxClockSkewMs ?? 0,
  clock: options.clock ?? Date.now,
  onSettled: (tx, settled) => markStudioShotReadSlotsSettled(tx, { accountId, productionId: settled.productionId }, settled),
  authority: {
   quote: refuse,
   dispatch: refuse,
   cost: createStudioCostVerifier({ accountId, store: options.store, readBytes: options.readBytes, costAttestations: costs, catalog: options.catalog }),
  },
 });
 const permit = { operationId: operation.id, nonce: operation.dispatchNonce ?? "" };
 if (operation.resultDigest !== null) {
  await operations.recordResultAndAccount(permit, operation.resultDigest, evidenceDigest);
 } else {
  await operations.accountUnsavedResult(permit, evidenceDigest, {
   guard: async (tx, current) => {
    if (!(await isUnsavedRouteF(tx, accountId, current))) throw new StateConflict("unsaved settlement route changed");
   }
  });
 }
}

/**
 * Settles one studio operation of a production from the evidence its endpoint allows (L51). An attestation for the
 * operation replaces any metered settlement. Anything short of evidence leaves the operation as it is, `result_ready`
 * with its reservation held, and says why.
 */
export async function settleStudioOperation(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, operationId: string, options: StudioSettlementOptions): Promise<StudioSettlementOutcome> {
 const { accountId, productionId } = address;
 const operation = await db.get<ProviderOperation>(hostedOperationPath(accountId, operationId));
 if (!operation || operation.productionId !== productionId || operation.endpointId === undefined) {
  return { status: "waiting", operationId, reason: "not a studio operation of this production" };
 }
 const endpointId = operation.endpointId;
 const attestation = options.attestations?.find((candidate) => candidate.statement.operationId === operation.id);
 if (attestation !== undefined) {
  if (operation.state !== "result_ready" && operation.state !== "settled") {
   return { status: "waiting", operationId: operation.id, reason: `operation is ${operation.state}, not result_ready` };
  }
  const costs = new CostAttestationRepository(db, accountId, options.trustedCostSignerKeys ?? {});
  const digest = await costs.install(attestation);
  await recordSettlement(db, accountId, options, operation, digest, costs);
  return { status: "settled", operationId: operation.id, basis: "operator_invoice", micros: attestation.statement.actualMicros, evidenceDigest: digest };
 }
 if (operation.state === "acknowledged") {
  const unsaved = await settleStudioUnsavedResult(db, address, operation, options);
  if (unsaved !== null) return unsaved;
 }
 if (operation.state !== "result_ready") return { status: "waiting", operationId: operation.id, reason: `operation is ${operation.state}, not result_ready` };
 if (endpointId === "fal.flux" || endpointId === "fal.queue") {
  if (endpointId === "fal.flux" && operation.providerJobId === null) {
   let evidenceDigest: string;
   try {
    evidenceDigest = await recordFalNoRequestIdEvidence(db, accountId, productionId, operation.id);
   } catch (error) {
    if (!(error instanceof StateConflict)) throw error;
    return { status: "waiting", operationId: operation.id, reason: error.message };
   }
   await db.transaction(async (tx) => {
    const commit = await prepareStudioSettlementHold(tx, accountId, operation, {
     reason: "unreported", evidenceDigest, resultDigest: operation.resultDigest ?? "",
     guard: async (guardTx, current) => {
      await validateFalNoRequestIdOperation(guardTx, accountId, productionId, current.id);
      if (!(await verifyFalNoRequestIdEvidence(guardTx, accountId, current, evidenceDigest))) throw new StateConflict("fal no-request-id evidence changed");
     },
    });
    commit();
   });
   return { status: "waiting", operationId: operation.id, reason: "fal_request_id_absent" };
  }
  const result = await reconcileHostedFalBilling({
   db,
   accountId,
   operationId: operation.id,
   expectedProductionId: productionId,
   resolveCredential: options.resolveCredential,
   ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
   ...(options.clock === undefined ? {} : { clock: options.clock }),
   ...(options.maxClockSkewMs === undefined ? {} : { maxClockSkewMs: options.maxClockSkewMs }),
  });
  if (result.status === "settled") return { status: "settled", operationId: operation.id, basis: "provider_billed", micros: result.actualMicros, evidenceDigest: result.evidenceDigest };
  if (result.status === "pending" && result.evidenceDigest !== undefined && (result.reason === "billing_access_refused" || result.reason === "billing_event_pending")) {
   const evidenceDigest = result.evidenceDigest;
   const refused = result.reason === "billing_access_refused";
   try {
    await db.transaction(async (tx) => {
     const commit = await prepareStudioSettlementHold(tx, accountId, operation, {
      reason: refused ? "billing_unreadable" : "billing_pending", evidenceDigest, resultDigest: operation.resultDigest ?? "",
      guard: async (guardTx, current) => {
       const previousHold = (operation as ProviderOperation & { settlementHold?: StudioSettlementHold }).settlementHold;
       const currentHold = (current as ProviderOperation & { settlementHold?: StudioSettlementHold }).settlementHold;
       const identical = currentHold?.reason === (refused ? "billing_unreadable" : "billing_pending") && currentHold.evidenceDigest === evidenceDigest;
       if (!identical && (previousHold?.revision ?? 0) !== (currentHold?.revision ?? 0)) throw new StateConflict("fal billing hold moved");
       const validated = await validatePostActionFalOperation(guardTx, accountId, productionId, current.id);
       const verified = refused ? await verifyFalBillingRefusedEvidence(guardTx, accountId, current, evidenceDigest) : await verifyFalBillingPendingEvidence(guardTx, accountId, current, evidenceDigest);
       if (validated.operation.state !== "result_ready" || !verified) throw new StateConflict("fal billing evidence changed");
      },
     });
     commit();
    });
   } catch (error) {
    if (!(error instanceof StateConflict)) throw error;
    const current = await db.get<ProviderOperation & { settlementHold?: StudioSettlementHold }>(hostedOperationPath(accountId, operation.id));
    const previousHold = (operation as ProviderOperation & { settlementHold?: StudioSettlementHold }).settlementHold;
    if (current?.state !== "result_ready" || (current.settlementHold?.revision ?? 0) !== (previousHold?.revision ?? 0)) {
     return { status: "waiting", operationId: operation.id, reason: "billing_hold_superseded" };
    }
    throw error;
   }
  }
  return { status: "waiting", operationId: operation.id, reason: result.reason };
 }
 if (METERED_KINDS[endpointId] === undefined && endpointId !== "oxen.video" && endpointId !== "sand.video" && endpointId !== "elevenlabs.sfx") return { status: "waiting", operationId: operation.id, reason: "no metered price for this endpoint: needs an operator attestation" };
 return settleMetered(db, address, operation, options);
}

async function settleStudioUnsavedResult(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, operation: ProviderOperation, options: StudioSettlementOptions): Promise<StudioSettlementOutcome | null> {
 if ((operation.endpointId !== "elevenlabs.tts" && operation.endpointId !== "fal.flux") || !(await isUnsavedRouteF(db, address.accountId, operation))) return null;
 if (operation.endpointId === "elevenlabs.tts") return settleMetered(db, address, operation, options, true);
 const result = await reconcileHostedFalBilling({
  db, accountId: address.accountId, operationId: operation.id, expectedProductionId: address.productionId,
  resolveCredential: options.resolveCredential,
  ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  ...(options.clock === undefined ? {} : { clock: options.clock }),
  ...(options.maxClockSkewMs === undefined ? {} : { maxClockSkewMs: options.maxClockSkewMs }),
 });
 return result.status === "settled"
  ? { status: "settled", operationId: operation.id, basis: "provider_billed", micros: result.actualMicros, evidenceDigest: result.evidenceDigest }
  : { status: "waiting", operationId: operation.id, reason: result.reason };
}

/** Persist a missing or unrateable charge backed by a completed, operation-bound response. */
async function markCostHold(db: StateDatabase, accountId: string, operation: ProviderOperation, reason: "unreported" | "unrated", evidenceDigest: string, source: "poll" | "sync"): Promise<void> {
 await db.transaction(async (tx) => {
  const commit = await prepareStudioSettlementHold(tx, accountId, operation, {
   reason, evidenceDigest, resultDigest: operation.resultDigest ?? "",
   guard: async (guardTx, current) => {
    if (current.state !== "result_ready") throw new StateConflict("settlement operation changed");
    if (source === "sync") {
     const receipt = await guardTx.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(accountId, operation.id));
     if (receipt === null || !receiptMatches(receipt, accountId, current) || studioDigest(receipt) !== evidenceDigest) throw new StateConflict("synchronous receipt changed");
    } else {
     if (await verifiedPollEvidence(guardTx, accountId, current, evidenceDigest) === null) throw new StateConflict("studio poll evidence changed");
    }
   },
  });
  commit();
 });
}

/** Settle from a captured response and the rate recorded with the admitted quote. */
async function settleMetered(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, operation: ProviderOperation, options: StudioSettlementOptions, unsaved = false): Promise<StudioSettlementOutcome> {
 const { accountId } = address;
 const endpointId = operation.endpointId ?? "";
 const waiting = (reason: string): StudioSettlementOutcome => ({ status: "waiting", operationId: operation.id, reason });
 const sync = endpointId === "elevenlabs.tts" || endpointId === "elevenlabs.sfx";
 let response: unknown;
 let evidenceDigest: string;
 if (sync) {
  const receipt = await db.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(accountId, operation.id));
  if (receipt === null) return waiting("synchronous receipt not recorded");
  if (!receiptMatches(receipt, accountId, operation)) return waiting("synchronous receipt does not bind this operation");
  evidenceDigest = studioDigest(receipt);
  response = receipt;
 } else {
  const pointer = await db.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
  if (pointer === null) return waiting("poll evidence not recorded");
  const poll = await verifiedPollEvidence(db, accountId, operation, pointer.pollEvidenceDigest);
  if (poll === null) return waiting("poll evidence does not bind this operation");
  if (!(await options.store.verify(poll.responseDigest as ArtifactDigest))) return waiting("poll response is not intact");
  try {
   const bytes = await options.readBytes(poll.responseDigest);
   if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== poll.responseDigest) return waiting("poll response is not intact");
   response = JSON.parse(new TextDecoder().decode(bytes));
  } catch { return waiting("poll response is not JSON"); }
  evidenceDigest = pointer.pollEvidenceDigest;
 }
 const data = isObject(response) && isObject(response["data"]) ? response["data"] : null;
 const unreported = endpointId === "elevenlabs.sfx" ||
  (endpointId === "elevenlabs.tts" && isObject(response) && isObject(response["headers"]) && response["headers"]["character-cost"] === undefined) ||
  ((endpointId === "kie.video" || endpointId === "kie.music") && data?.["state"] === "success" && data["taskId"] === operation.providerJobId && data["creditsConsumed"] == null) ||
  (endpointId.startsWith("atlas.") && data?.["status"] === "completed" && data["id"] === operation.providerJobId) ||
  (endpointId === "oxen.video" && isObject(response) && response["status"] === "succeeded" && response["generation_id"] === operation.providerJobId) ||
  (endpointId === "sand.video" && operation.provider === "sand" && isObject(response) && response["status"] === "succeeded" && (response["id"] === undefined || response["id"] === operation.providerJobId));
 if (unreported) {
  if (!unsaved) await markCostHold(db, accountId, operation, "unreported", evidenceDigest, sync ? "sync" : "poll");
  return waiting(endpointId === "oxen.video" || endpointId === "elevenlabs.sfx" ? "no metered price for this endpoint: needs an operator attestation" : "the completed response reports no metered price");
 }
 if (endpointId.startsWith("atlas.")) return waiting("the completed response reports no metered price");
 const kie = endpointId === "kie.video" || endpointId === "kie.music";
 if (kie && (data?.["state"] !== "success" || data["taskId"] !== operation.providerJobId)) return waiting("the completed response does not bind this operation");
 const rate = boundRate(operation);
 if (kie && rate?.kind !== "kie-credit") {
  const credits = data?.["creditsConsumed"];
  if (typeof credits !== "number" || !Number.isFinite(credits) || credits < 0 || credits > Number.MAX_SAFE_INTEGER) return waiting("the completed response reports no metered price");
  await markCostHold(db, accountId, operation, "unrated", evidenceDigest, "poll");
  return waiting("the completed response reports usage without a bound credit rate");
 }
 const metered = studioMeteredSettlement(endpointId, response, rate);
 if (metered === null) return waiting("the completed response reports no metered price");
 const catalogRevision = (operation as StoredStudioOperation).catalogRevision;
 if (catalogRevision === undefined) return waiting("the original settlement rate is not bound to a catalog revision");
 const record: StudioCostEvidence = {
  format: STUDIO_COST_EVIDENCE_FORMAT, operationId: operation.id, endpointId, kind: metered.kind,
  pollEvidenceDigest: evidenceDigest, quantity: metered.quantity, rateMicros: metered.rateMicros, micros: metered.micros, catalogRevision,
 };
 const digest = studioDigest(record);
 const path = studioCostEvidencePath(accountId, digest);
 await db.transaction(async (tx) => {
  const existing = await tx.get<StudioCostEvidence>(path);
  if (existing && studioDigest(existing) !== digest) throw new StateConflict("studio cost evidence conflict");
  if (!existing) tx.create(path, record);
 });
 await recordSettlement(db, accountId, options, operation, digest);
 return { status: "settled", operationId: operation.id, basis: "metered_list_price", micros: metered.micros, evidenceDigest: digest };
}

/** The sweep: settles every operation of a run's attempts that has evidence, leaving the rest as they are. */
export async function settleStudioOperations(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, run: StudioRunValue, options: StudioSettlementOptions): Promise<StudioSettlementOutcome[]> {
 const outcomes: StudioSettlementOutcome[] = [];
 for (const operationId of studioSettlementOperationIds(run)) outcomes.push(await settleStudioOperation(db, address, operationId, options));
 return outcomes;
}

/** Sweep the lasting ledger, including operations whose actions have finished. */
export async function settleStudioOpenOperations(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, options: StudioSettlementOptions): Promise<StudioSettlementOutcome[]> {
 const outcomes: StudioSettlementOutcome[] = [];
 for (const entry of await readOperationLedger(db, address.accountId, address.productionId)) {
  const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, entry.operationId));
  if (operation?.productionId === address.productionId && operation.state === "result_ready") outcomes.push(await settleStudioOperation(db, address, operation.id, options));
  else if (operation?.productionId === address.productionId && operation.state === "acknowledged") {
   const outcome = await settleStudioUnsavedResult(db, address, operation, options);
   if (outcome !== null) outcomes.push(outcome);
  }
 }
 return outcomes;
}
