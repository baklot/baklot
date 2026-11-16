/**
 * Settlement of studio operations (Phase E step 11b; L51, L52; Q1 A, Q2 A).
 *
 * An operation that reached `result_ready` settles from one of three kinds of evidence, and from nothing else:
 * - a metered list price, read from the captured completed response of Atlas (`data.price`, dollars) or from a KIE
 *   success (`data.creditsConsumed` at the catalog's credit price). The record is written outside the settlement
 *   transaction and checked again inside it, against the poll evidence it names;
 * - fal's billing event for the request id, through the fal billing reconciliation (basis `provider_billed`);
 * - an operator invoice, a signed cost attestation, which replaces a metered settlement and records its `priorMetered`.
 * ElevenLabs speech uses the captured character-cost header; routes without a documented charge stay reserved.
 * A missing field is never a zero charge.
 */
import type { KeyLike } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import type { FetchImpl } from "../../../../core/src/spend-authority.ts";
import { CostAttestationRepository, type SignedCostAttestation } from "../cost-attestation.ts";
import { reconcileHostedFalBilling, verifyFalBillingCostInTransaction } from "../fal-billing.ts";
import { hostedAccountKey, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { OperationRepository, hostedOperationPath, type ProviderOperation, type VerifiedAccountingObservation } from "../operation-state.ts";
import { readOperationLedger } from "../operation-ledger.ts";
import type { ProviderPollEvidence } from "../provider-poll-evidence.ts";
import { loadProviderCatalog, unitPrice, type ProviderCatalog } from "../provider-catalog.ts";
import { studioDigest, type StudioRunValue, type StudioSynchronousReceipt } from "./contract.ts";
import { studioQuoteDigest, type StudioQuoteBinding, type StudioQuotedSettlementRate } from "./quotes.ts";

export const STUDIO_COST_EVIDENCE_FORMAT = "studio-cost-evidence-v1";
export const STUDIO_POLL_EVIDENCE_POINTER_FORMAT = "studio-poll-evidence-pointer-v1";

/** The credits a KIE success is priced at when its field is absent. Null: a missing field is no evidence (L51). */
export const KIE_MISSING_CREDITS_FALLBACK: number | null = null;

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

export interface StudioSettlementHold { readonly reason: "unreported"; readonly evidenceDigest: string }

/** Only a result still awaiting settlement exposes its verified unreported-charge reason. */
export async function readStudioSettlementHold(reader: Pick<StateDatabase, "get">, accountId: string, operationId: string): Promise<StudioSettlementHold | null> {
 const operation = await reader.get<ProviderOperation & { settlementHold?: StudioSettlementHold }>(hostedOperationPath(accountId, operationId));
 const hold = operation?.settlementHold;
 return operation?.state === "result_ready" && hold?.reason === "unreported" && isSha256Digest(hold.evidenceDigest) ? hold : null;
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

/**
 * The metered price a completed response reports, or null when it reports none. Atlas reports `status: "completed"` and
 * `data.price` in dollars. KIE reports `state: "success"` and `data.creditsConsumed`, priced at the catalog's credit unit.
 */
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
 if (kind === "atlas-prediction-price-v1") {
  const price = data["price"];
  if (data["status"] !== "completed" || typeof price !== "number" || !Number.isFinite(price) || price < 0) return null;
  const micros = Math.ceil(price * 1_000_000);
  return Number.isSafeInteger(micros) ? { kind, quantity: 1, rateMicros: null, micros } : null;
 }
 if (data["state"] !== "success") return null;
 const credits = data["creditsConsumed"] ?? KIE_MISSING_CREDITS_FALLBACK;
 if (typeof credits !== "number" || !Number.isSafeInteger(credits) || credits < 0) return null;
 if (quotedRate !== undefined && quotedRate.kind !== "kie-credit") return null;
 const rate = quotedRate?.amountMicros ?? unitPrice("kie", "credit")?.amountMicroUsd;
 if (rate === undefined || !Number.isSafeInteger(rate) || rate < 0) return null;
 const micros = credits * rate;
 return Number.isSafeInteger(micros) ? { kind, quantity: credits, rateMicros: rate, micros } : null;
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
 const catalog = options.catalog ?? loadProviderCatalog;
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
   await verifyMeteredRecord(tx, accountId, operation, evidenceDigest, record, catalog().revision, store, options.readBytes);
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
 if (saved.settlementRate === undefined && saved.scope === undefined) return undefined;
 if (saved.quoteRef === undefined || saved.catalogRevision === undefined || saved.endpointId === undefined || saved.quoteSource === undefined || saved.transportDigest === undefined ||
  studioQuoteDigest({ provider: saved.provider, model: saved.model, endpointId: saved.endpointId, quoteSource: saved.quoteSource, quoteRef: saved.quoteRef, maximumMicros: saved.maximumMicros, catalogRevision: saved.catalogRevision, requestDigest: saved.requestDigest, transportDigest: saved.transportDigest, ...(saved.scope === undefined ? {} : { scope: saved.scope }), ...(saved.settlementRate === undefined ? {} : { settlementRate: saved.settlementRate }) }) !== saved.quoteDigest) throw new StateConflict("studio bound quote changed");
 return saved.settlementRate;
}

function atlasMeterAllowed(operation: ProviderOperation): boolean {
 return operation.endpointId !== "atlas.3d" && (operation.operationClass === undefined || (operation.endpointId === "atlas.image" && operation.operationClass === "shot-still") || (operation.endpointId === "atlas.video" && operation.operationClass === "shot-video"));
}

function receiptMatches(receipt: StudioSynchronousReceiptRecord, accountId: string, operation: ProviderOperation): boolean {
 return receipt.format === "studio-synchronous-receipt-v1" && receipt.accountId === accountId && receipt.productionId === operation.productionId && receipt.operationId === operation.id &&
  receipt.endpointId === operation.endpointId && receipt.provider === operation.provider && receipt.providerJobId === operation.providerJobId &&
  receipt.dispatchNonce === operation.dispatchNonce && receipt.credentialRevision === operation.credentialRevision && receipt.httpStatus >= 200 && receipt.httpStatus < 300;
}

function pollMatches(poll: ProviderPollEvidence, accountId: string, operation: ProviderOperation): boolean {
 return poll.accountId === accountId && poll.productionId === operation.productionId && poll.logicalStepId === operation.logicalStepId &&
  poll.operationId === operation.id && poll.provider === operation.provider && poll.providerJobId === operation.providerJobId &&
  poll.dispatchNonce === operation.dispatchNonce && poll.credentialRevision === operation.credentialRevision && poll.endpointId === operation.endpointId && poll.httpStatus === 200;
}

/** Re-read the captured response and the operation's original bound rate before touching a budget. */
async function verifyMeteredRecord(tx: StateTransaction, accountId: string, operation: ProviderOperation, digest: string, record: StudioCostEvidence, revision: string, store: ArtifactStore, readBytes?: (digest: string) => Promise<Uint8Array>): Promise<void> {
 const endpointId = operation.endpointId ?? "";
 const kind = METERED_KINDS[endpointId];
 if (kind === undefined || (kind === "atlas-prediction-price-v1" && !atlasMeterAllowed(operation))) throw new StateConflict("this endpoint has no metered price: it settles on an attestation");
 const rate = boundRate(operation);
 const saved = operation as StoredStudioOperation;
 const expectedRevision = rate !== undefined || kind === "atlas-prediction-price-v1" ? saved.catalogRevision ?? revision : revision;
 if (record.format !== STUDIO_COST_EVIDENCE_FORMAT || record.operationId !== operation.id || record.endpointId !== endpointId || record.kind !== kind || record.catalogRevision !== expectedRevision || studioDigest(record) !== digest) throw new StateConflict("studio cost evidence mismatch");
 let response: unknown;
 if (kind === "elevenlabs-characters-v1") {
  const receipt = await tx.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(accountId, operation.id));
  if (receipt === null || !receiptMatches(receipt, accountId, operation) || studioDigest(receipt) !== record.pollEvidenceDigest) throw new StateConflict("synchronous receipt does not bind this operation");
  response = receipt;
 } else {
  const pointer = await tx.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
  if (pointer === null || pointer.pollEvidenceDigest !== record.pollEvidenceDigest) throw new StateConflict("studio poll evidence pointer mismatch");
  const poll = await tx.get<ProviderPollEvidence>(pollEvidencePath(accountId, record.pollEvidenceDigest));
  if (poll === null || !pollMatches(poll, accountId, operation)) throw new StateConflict("studio poll evidence does not bind this operation");
  if (!(await store.verify(poll.responseDigest as ArtifactDigest)) || readBytes === undefined) throw new StateConflict("studio poll response is not intact");
  try { response = JSON.parse(new TextDecoder().decode(await readBytes(poll.responseDigest))); }
  catch { throw new StateConflict("studio poll response is not JSON"); }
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
  authority: {
   quote: refuse,
   dispatch: refuse,
   cost: createStudioCostVerifier({ accountId, store: options.store, readBytes: options.readBytes, costAttestations: costs, catalog: options.catalog }),
  },
 });
 await operations.recordResultAndAccount({ operationId: operation.id, nonce: operation.dispatchNonce ?? "" }, operation.resultDigest ?? "", evidenceDigest);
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
 if (operation.state !== "result_ready") return { status: "waiting", operationId: operation.id, reason: `operation is ${operation.state}, not result_ready` };
 if (endpointId === "fal.flux" || endpointId === "fal.queue") {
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
  return { status: "waiting", operationId: operation.id, reason: result.reason };
 }
 if (METERED_KINDS[endpointId] === undefined && endpointId !== "oxen.video" && endpointId !== "elevenlabs.sfx") return { status: "waiting", operationId: operation.id, reason: "no metered price for this endpoint: needs an operator attestation" };
 return settleMetered(db, address, operation, options);
}

/** Persist only a cost absence backed by a completed, operation-bound response. */
async function markUnreported(db: StateDatabase, accountId: string, operation: ProviderOperation, evidenceDigest: string, source: "poll" | "sync"): Promise<void> {
 await db.transaction(async (tx) => {
  const current = await tx.get<ProviderOperation & { settlementHold?: StudioSettlementHold }>(hostedOperationPath(accountId, operation.id));
  if (!current || current.state !== "result_ready" || current.resultDigest !== operation.resultDigest || current.dispatchNonce !== operation.dispatchNonce || current.endpointId !== operation.endpointId || current.providerJobId !== operation.providerJobId) throw new StateConflict("settlement operation changed");
  if (source === "sync") {
   const receipt = await tx.get<StudioSynchronousReceiptRecord>(studioSynchronousReceiptPath(accountId, operation.id));
   if (receipt === null || !receiptMatches(receipt, accountId, current) || studioDigest(receipt) !== evidenceDigest) throw new StateConflict("synchronous receipt changed");
  } else {
   const pointer = await tx.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
   const poll = await tx.get<ProviderPollEvidence>(pollEvidencePath(accountId, evidenceDigest));
   if (pointer?.pollEvidenceDigest !== evidenceDigest || poll === null || !pollMatches(poll, accountId, current)) throw new StateConflict("studio poll evidence changed");
  }
  if (current.settlementHold?.reason === "unreported" && current.settlementHold.evidenceDigest === evidenceDigest) return;
  tx.set(hostedOperationPath(accountId, operation.id), { ...current, settlementHold: { reason: "unreported", evidenceDigest } });
 });
}

/** Settle from a captured response and the rate recorded with the admitted quote. */
async function settleMetered(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, operation: ProviderOperation, options: StudioSettlementOptions): Promise<StudioSettlementOutcome> {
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
  const poll = await db.get<ProviderPollEvidence>(pollEvidencePath(accountId, pointer.pollEvidenceDigest));
  if (poll === null || !pollMatches(poll, accountId, operation)) return waiting("poll evidence does not bind this operation");
  if (!(await options.store.verify(poll.responseDigest as ArtifactDigest))) return waiting("poll response is not intact");
  try { response = JSON.parse(new TextDecoder().decode(await options.readBytes(poll.responseDigest))); }
  catch { return waiting("poll response is not JSON"); }
  evidenceDigest = pointer.pollEvidenceDigest;
 }
 const data = isObject(response) && isObject(response["data"]) ? response["data"] : null;
 const unreported = endpointId === "elevenlabs.sfx" ||
  (endpointId === "elevenlabs.tts" && isObject(response) && isObject(response["headers"]) && response["headers"]["character-cost"] === undefined) ||
  ((endpointId === "kie.video" || endpointId === "kie.music") && data?.["state"] === "success" && data["creditsConsumed"] == null) ||
  (endpointId.startsWith("atlas.") && !atlasMeterAllowed(operation) && data?.["status"] === "completed") ||
  (endpointId === "oxen.video" && (data?.["status"] === "COMPLETED" || data?.["status"] === "completed"));
 if (unreported) {
  await markUnreported(db, accountId, operation, evidenceDigest, sync ? "sync" : "poll");
  return waiting(endpointId === "oxen.video" || endpointId === "elevenlabs.sfx" ? "no metered price for this endpoint: needs an operator attestation" : "the completed response reports no metered price");
 }
 if (endpointId.startsWith("atlas.") && !atlasMeterAllowed(operation)) return waiting("the completed response reports no metered price");
 const rate = boundRate(operation);
 const metered = studioMeteredSettlement(endpointId, response, rate);
 if (metered === null) return waiting("the completed response reports no metered price");
 for (let attempt = 0; ; attempt++) {
  const currentRevision = (options.catalog ?? loadProviderCatalog)().revision;
  const catalogRevision = rate !== undefined || endpointId.startsWith("atlas.") ? (operation as StoredStudioOperation).catalogRevision ?? currentRevision : currentRevision;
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
  try {
   await recordSettlement(db, accountId, options, operation, digest);
   return { status: "settled", operationId: operation.id, basis: "metered_list_price", micros: metered.micros, evidenceDigest: digest };
  } catch (error) {
   if (!(error instanceof StateConflict) || error.message !== "studio cost evidence mismatch" || attempt >= 2 || (options.catalog ?? loadProviderCatalog)().revision === currentRevision) throw error;
  }
 }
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
 }
 return outcomes;
}
