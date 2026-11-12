/**
 * Settlement of studio operations (Phase E step 11b; L51, L52; Q1 A, Q2 A).
 *
 * An operation that reached `result_ready` settles from one of three kinds of evidence, and from nothing else:
 * - a metered list price, read from the captured completed response of Atlas (`data.price`, dollars) or from a KIE
 *   success (`data.creditsConsumed` at the catalog's credit price). The record is written outside the settlement
 *   transaction and checked again inside it, against the poll evidence it names;
 * - fal's billing event for the request id, through the fal billing reconciliation (basis `provider_billed`);
 * - an operator invoice, a signed cost attestation, which replaces a metered settlement and records its `priorMetered`.
 * ElevenLabs and Oxen have no metered source, so they settle from an attestation only. A missing field is no evidence:
 * the KIE fallback of 50 credits in the adapter is never read here (`KIE_MISSING_CREDITS_FALLBACK`).
 */
import type { KeyLike } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import type { FetchImpl } from "../../../../core/src/spend-authority.ts";
import { CostAttestationRepository, type SignedCostAttestation } from "../cost-attestation.ts";
import { reconcileHostedFalBilling, verifyFalBillingCostInTransaction } from "../fal-billing.ts";
import { hostedAccountKey, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { OperationRepository, hostedOperationPath, type ProviderOperation, type VerifiedAccountingObservation } from "../operation-state.ts";
import type { ProviderPollEvidence } from "../provider-poll-evidence.ts";
import { loadProviderCatalog, unitPrice, type ProviderCatalog } from "../provider-catalog.ts";
import { studioDigest, type StudioRunValue } from "./contract.ts";

export const STUDIO_COST_EVIDENCE_FORMAT = "studio-cost-evidence-v1";
export const STUDIO_POLL_EVIDENCE_POINTER_FORMAT = "studio-poll-evidence-pointer-v1";

/** The credits a KIE success is priced at when its field is absent. Null: a missing field is no evidence (L51). */
export const KIE_MISSING_CREDITS_FALLBACK: number | null = null;

export type MeteredKind = "atlas-prediction-price-v1" | "kie-credits-v1";

/** The endpoints with a metered price in their captured response. Every other endpoint settles from an attestation only. */
const METERED_KINDS: Readonly<Record<string, MeteredKind>> = {
 "atlas.image": "atlas-prediction-price-v1",
 "atlas.video": "atlas-prediction-price-v1",
 "atlas.audio": "atlas-prediction-price-v1",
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
export function studioMeteredSettlement(endpointId: string, response: unknown): StudioMeteredSettlement | null {
 const kind = METERED_KINDS[endpointId];
 if (kind === undefined || !isObject(response) || !isObject(response["data"])) return null;
 const data = response["data"];
 if (kind === "atlas-prediction-price-v1") {
  const price = data["price"];
  if (data["status"] !== "completed" || typeof price !== "number" || !Number.isFinite(price) || price < 0) return null;
  const micros = Math.round(price * 1_000_000);
  return Number.isSafeInteger(micros) ? { kind, quantity: 1, rateMicros: null, micros } : null;
 }
 if (data["state"] !== "success") return null;
 const credits = data["creditsConsumed"] ?? KIE_MISSING_CREDITS_FALLBACK;
 if (typeof credits !== "number" || !Number.isSafeInteger(credits) || credits < 0) return null;
 const rate = unitPrice("kie", "credit");
 if (rate === undefined) return null;
 const micros = credits * rate.amountMicroUsd;
 return Number.isSafeInteger(micros) ? { kind, quantity: credits, rateMicros: rate.amountMicroUsd, micros } : null;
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
  if (endpointId === "fal.flux") {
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
   await verifyMeteredRecord(tx, accountId, operation, evidenceDigest, record, catalog().revision, store);
   return { basis: "metered_list_price", micros: record.micros, evidenceDigest };
  }
  if (options.costAttestations === undefined) throw new StateConflict("studio cost evidence unavailable");
  const micros = await options.costAttestations.verifyCostInTransaction(tx, operation, evidenceDigest, kind);
  return { basis: "operator_invoice", micros, evidenceDigest };
 };
}

/** A metered record binds this operation, its poll evidence and the catalog it was priced under, and re-derives its amount. */
async function verifyMeteredRecord(tx: StateTransaction, accountId: string, operation: ProviderOperation, digest: string, record: StudioCostEvidence, revision: string, store: ArtifactStore): Promise<void> {
 const endpointId = operation.endpointId ?? "";
 const kind = METERED_KINDS[endpointId];
 if (kind === undefined) throw new StateConflict("this endpoint has no metered price: it settles on an attestation");
 if (
  record.format !== STUDIO_COST_EVIDENCE_FORMAT ||
  record.operationId !== operation.id ||
  record.endpointId !== endpointId ||
  record.kind !== kind ||
  record.catalogRevision !== revision ||
  studioDigest(record) !== digest
 ) {
  throw new StateConflict("studio cost evidence mismatch");
 }
 const rate = kind === "kie-credits-v1" ? unitPrice("kie", "credit")?.amountMicroUsd ?? null : null;
 // A KIE amount re-derives from its credits and the catalog rate. An Atlas amount is the captured price itself, bound by its poll evidence.
 const derived = kind === "kie-credits-v1" && rate !== null ? record.quantity * rate : record.micros;
 if (record.rateMicros !== rate || !Number.isSafeInteger(record.micros) || record.micros < 0 || record.micros !== derived) {
  throw new StateConflict("studio cost evidence amount does not re-derive");
 }
 const pointer = await tx.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
 if (pointer === null || pointer.pollEvidenceDigest !== record.pollEvidenceDigest) throw new StateConflict("studio poll evidence pointer mismatch");
 const poll = await tx.get<ProviderPollEvidence>(pollEvidencePath(accountId, record.pollEvidenceDigest));
 if (
  poll === null ||
  poll.accountId !== accountId ||
  poll.operationId !== operation.id ||
  poll.provider !== operation.provider ||
  poll.providerJobId !== operation.providerJobId ||
  poll.dispatchNonce !== operation.dispatchNonce ||
  poll.credentialRevision !== operation.credentialRevision ||
  poll.endpointId !== endpointId ||
  poll.httpStatus !== 200
 ) {
  throw new StateConflict("studio poll evidence does not bind this operation");
 }
 if (!(await store.verify(poll.responseDigest as ArtifactDigest))) throw new StateConflict("studio poll response is not intact");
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
   cost: createStudioCostVerifier({ accountId, store: options.store, costAttestations: costs, catalog: options.catalog }),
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
 if (endpointId === "fal.flux") {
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
 if (METERED_KINDS[endpointId] === undefined) return { status: "waiting", operationId: operation.id, reason: "no metered price for this endpoint: needs an operator attestation" };
 return settleMetered(db, address, operation, options);
}

/** A metered settlement: the poll evidence this operation's completed poll captured, priced once and recorded outside the transaction. */
async function settleMetered(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, operation: ProviderOperation, options: StudioSettlementOptions): Promise<StudioSettlementOutcome> {
 const { accountId } = address;
 const waiting = (reason: string): StudioSettlementOutcome => ({ status: "waiting", operationId: operation.id, reason });
 const pointer = await db.get<StudioPollEvidencePointer>(studioPollEvidencePointerPath(accountId, operation.id));
 if (pointer === null) return waiting("poll evidence not recorded");
 const poll = await db.get<ProviderPollEvidence>(pollEvidencePath(accountId, pointer.pollEvidenceDigest));
 if (poll === null || poll.operationId !== operation.id || poll.providerJobId !== operation.providerJobId || poll.dispatchNonce !== operation.dispatchNonce || poll.endpointId !== operation.endpointId || poll.httpStatus !== 200) {
  return waiting("poll evidence does not bind this operation");
 }
 if (!(await options.store.verify(poll.responseDigest as ArtifactDigest))) return waiting("poll response is not intact");
 let response: unknown;
 try {
  response = JSON.parse(new TextDecoder().decode(await options.readBytes(poll.responseDigest)));
 } catch {
  return waiting("poll response is not JSON");
 }
 const metered = studioMeteredSettlement(operation.endpointId ?? "", response);
 if (metered === null) return waiting("the completed response reports no metered price");
 const catalog = (options.catalog ?? loadProviderCatalog)();
 const record: StudioCostEvidence = {
  format: STUDIO_COST_EVIDENCE_FORMAT,
  operationId: operation.id,
  endpointId: operation.endpointId ?? "",
  kind: metered.kind,
  pollEvidenceDigest: pointer.pollEvidenceDigest,
  quantity: metered.quantity,
  rateMicros: metered.rateMicros,
  micros: metered.micros,
  catalogRevision: catalog.revision,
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
