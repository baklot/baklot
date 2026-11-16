/**
 * Slice E11b: a studio fal still settles from its evidence (L42, L51). A billing event settles it `provider_billed`, and
 * an operator invoice (a signed cost attestation for the operation) settles it `operator_invoice`, as every endpoint's
 * invoice does. An invoice above the reservation breaches every budget it drew on. A digest that names neither is refused.
 * The billing reads go to a local fetch, since the fal wire fake serves no billing route. The outbox path is pinned by
 * `hosted-fal-billing.test.ts`, which runs unchanged.
 */
import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import type { ArtifactStore } from "../../core/src/ports.ts";
import { BudgetRepository, reservationPath, type Reservation } from "../src/hosted/budget-state.ts";
import { CostAttestationRepository, costAttestationSigningBytes, type SignedCostAttestation, type VerifiedCostAttestationStatement } from "../src/hosted/cost-attestation.ts";
import { reconcileHostedFalBilling } from "../src/hosted/fal-billing.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareOperationIndexAppend, readActionOperationIndexInTransaction, type ActionOperationIndex } from "../src/hosted/operation-index.ts";
import { hostedOperationId, hostedOperationPath, type ProviderOperation } from "../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Json, type StateDatabase } from "../src/hosted/production-state.ts";
import { createStudioCostVerifier, settleStudioOperation } from "../src/hosted/studio/settlement.ts";
import { STUDIO_ADMISSION } from "../src/hosted/studio/kind.ts";

const ACCOUNT = "fal-studio-account";
const PRODUCTION = "fal-studio-production";
const STATION = "stills";
const PARENT = "action-fal-studio-still";
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const REQUEST_ID = "fal-req-studio-1";
const KEY = "fal-test-key";
const SIGNER = "fal-invoice-signer";
const DISPATCH_NONCE = "dispatch-nonce-fal";
const RESULT_DIGEST = `sha256:${createHash("sha256").update("studio-still-bytes").digest("hex")}`;
const FIRST = "shot/SH01/still/1";
const SECOND = "shot/SH02/still/1";

/** A store the fal settlement never reads: no metered record is involved in a fal settlement. */
const UNUSED_STORE: ArtifactStore = {
 put: async () => {
  throw new Error("a fal settlement stores nothing");
 },
 get: async () => null,
 verify: async () => false,
};

/** A studio-v1 production whose still parent action has finished, with its three budgets. */
async function seed(db: StateDatabase): Promise<BudgetRepository> {
 await db.transaction(async (tx) => {
  tx.create(hostedProductionPath(ACCOUNT, PRODUCTION), { id: PRODUCTION, revision: 1, status: "active", state: { hostedAdmission: STUDIO_ADMISSION }, updatedAtMs: CLOCK_MS } as unknown as Json);
  tx.create(hostedActionPath(ACCOUNT, PARENT), { id: PARENT, productionId: PRODUCTION, kind: "studio.generate", paid: false, status: "succeeded", createdAtMs: CLOCK_MS } as unknown as Json);
 });
 const budget = new BudgetRepository(db, ACCOUNT);
 await budget.createAccountBudget(2_000_000);
 await budget.createProductionBudget(PRODUCTION, 2_000_000);
 await budget.createStationBudget(PRODUCTION, STATION, 2_000_000);
 return budget;
}

/** A fal still as admission leaves it at result_ready: dispatch consumed, request acknowledged, result recorded. */
function stillOperation(name: string, maximumMicros: number): ProviderOperation {
 const id = hostedOperationId(PRODUCTION, name, 0);
 return {
  id,
  productionId: PRODUCTION,
  parentActionId: PARENT,
  logicalStepId: name,
  inputBindingDigest: `sha256:${"1".repeat(64)}`,
  state: "result_ready",
  dispatchNonce: DISPATCH_NONCE,
  providerJobId: REQUEST_ID,
  acknowledgementDigest: `sha256:${"2".repeat(64)}`,
  resultDigest: RESULT_DIGEST,
  costEvidenceDigest: null,
  actualMicros: null,
  provider: "fal",
  model: "fal-ai/flux/dev",
  credentialRevision: 1,
  requestDigest: `sha256:${"3".repeat(64)}`,
  quoteDigest: `sha256:${"4".repeat(64)}`,
  quoteKind: "bounded",
  quoteSource: "attested",
  transportDigest: `sha256:${"5".repeat(64)}`,
  maximumMicros,
  endpointId: "fal.flux",
  dispatchConsumed: true,
  createdAtMs: CLOCK_MS,
  accounting: { schema: 1, basis: "pending" },
 } as unknown as ProviderOperation;
}

/** Admits a still as admission does: its reservation, its membership in the parent action's index, and the index's counts. */
async function admit(db: StateDatabase, budget: BudgetRepository, operation: ProviderOperation): Promise<void> {
 await db.transaction(async (tx) => {
  if ((await tx.get(hostedActionOperationIndexPath(ACCOUNT, PARENT))) === null) tx.create(hostedActionOperationIndexPath(ACCOUNT, PARENT), emptyActionOperationIndex(PRODUCTION, PARENT));
 });
 await db.transaction(async (tx) => {
  const head = await readActionOperationIndexInTransaction(tx, ACCOUNT, PRODUCTION, PARENT);
  const append = await prepareOperationIndexAppend(tx, ACCOUNT, head, operation.id);
  await budget.reserveInTransaction(tx, PRODUCTION, operation.id, operation.maximumMicros, { stationId: STATION });
  tx.create(hostedOperationPath(ACCOUNT, operation.id), { ...operation, indexOrdinal: append.ordinal });
  append.commit();
 });
 await db.transaction(async (tx) => {
  const head: ActionOperationIndex = await readActionOperationIndexInTransaction(tx, ACCOUNT, PRODUCTION, PARENT);
  tx.set(hostedActionOperationIndexPath(ACCOUNT, PARENT), { ...head, stateCounts: { reserved: 0, dispatching: 0, acknowledged: 0, result_ready: head.count, settled: 0, unknown: 0, not_submitted: 0 } });
 });
}

/** A billing read that answers with the given events. The fal billing route is not in the wire fake, so this is the test's own fetch. */
function billingFetch(events: readonly Record<string, unknown>[]): typeof fetch {
 return (async () => new Response(JSON.stringify({ billing_events: events, has_more: false }), { status: 200, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
}

function reconcile(db: StateDatabase, operationId: string, fetchImpl: typeof fetch) {
 return reconcileHostedFalBilling({
  db,
  accountId: ACCOUNT,
  operationId,
  expectedProductionId: PRODUCTION,
  resolveCredential: async (provider) => (provider === "fal" ? KEY : null),
  fetchImpl,
  clock: () => CLOCK_MS,
  maxClockSkewMs: 0,
 });
}

/** An operator invoice for a fal still, signed by a trusted key the test holds. */
function signedInvoice(operationId: string, actualMicros: number, invoiceReference: string, privateKey: Parameters<typeof sign>[2]): SignedCostAttestation {
 const statement: VerifiedCostAttestationStatement = {
  schema: 1,
  accountId: ACCOUNT,
  operationId,
  dispatchNonce: DISPATCH_NONCE,
  providerJobId: REQUEST_ID,
  provider: "fal",
  model: "fal-ai/flux/dev",
  credentialRevision: 1,
  actualMicros,
  invoiceReference,
  invoiceDate: "2026-11-12",
  signerId: SIGNER,
 };
 return { statement, signature: sign(null, costAttestationSigningBytes(statement), privateKey).toString("base64") };
}

const keys = generateKeyPairSync("ed25519");
const trusted = { [SIGNER]: keys.publicKey };

function invoiceOptions(attestations: readonly SignedCostAttestation[]) {
 return {
  store: UNUSED_STORE,
  readBytes: async () => {
   throw new Error("a fal settlement reads no bytes");
  },
  resolveCredential: async () => null,
  attestations,
  trustedCostSignerKeys: trusted,
  clock: () => CLOCK_MS,
 };
}

describe("E11b: a studio fal still settles from its billing event or its operator invoice", () => {
 test("a fal still settles provider_billed at its billed 0.035 USD (35 000 micro-USD) and spends it on account, production and takes", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  const result = await reconcile(db, op.id, billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]));
  expect(result).toMatchObject({ status: "settled", operationId: op.id, actualMicros: 35_000 });
  expect(await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id))).toMatchObject({ state: "settled", accounting: { basis: "provider_billed" } });
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "settled", actualMicros: 35_000, accounting: { basis: "provider_billed" } });
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
  expect(await budget.getStationBudget(PRODUCTION, STATION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
 });

 test("a fal queue operation reconciles its own billing event", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  expect(await reconcile(db, op.id, billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]))).toMatchObject({ status: "settled", actualMicros: 35_000 });
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
 });

 test("a fal still whose billing event has not appeared yet stays result_ready with its reservation held", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  expect(await reconcile(db, op.id, billingFetch([]))).toMatchObject({ status: "pending", reason: "billing_event_pending" });
  expect(await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id))).toMatchObject({ state: "result_ready", costEvidenceDigest: null });
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "reserved", actualMicros: null });
 });

 test("a fal billing event for another request does not settle the still", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  expect(await reconcile(db, op.id, billingFetch([{ request_id: "some-other-request", cost_total: 0.035 }]))).toMatchObject({ status: "pending" });
 });

 test("a signed operator invoice settles a fal studio still as operator_invoice with no priorMetered, and spends it", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  const outcome = await settleStudioOperation(db, { accountId: ACCOUNT, productionId: PRODUCTION }, op.id, invoiceOptions([signedInvoice(op.id, 20_000, "INV-FAL-1", keys.privateKey)]));
  expect(outcome).toMatchObject({ status: "settled", basis: "operator_invoice", micros: 20_000 });
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "settled", actualMicros: 20_000, accounting: { basis: "operator_invoice", priorMetered: null } });
  expect(await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id))).toMatchObject({ state: "settled", accounting: { basis: "operator_invoice" } });
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 20_000, reservedMicros: 0, breached: false });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 20_000, reservedMicros: 0 });
  expect(await budget.getStationBudget(PRODUCTION, STATION)).toMatchObject({ spentMicros: 20_000, reservedMicros: 0 });
 });

 test("a signed invoice above the reservation breaches account, production and takes, and the next reservation is refused budget breached", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  expect(await settleStudioOperation(db, { accountId: ACCOUNT, productionId: PRODUCTION }, op.id, invoiceOptions([signedInvoice(op.id, 60_000, "INV-FAL-2", keys.privateKey)]))).toMatchObject({ status: "settled", basis: "operator_invoice", micros: 60_000 });
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 60_000, breached: true });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 60_000, breached: true });
  expect(await budget.getStationBudget(PRODUCTION, STATION)).toMatchObject({ spentMicros: 60_000, breached: true });

  const next = hostedOperationId(PRODUCTION, SECOND, 0);
  await expect(db.transaction((tx) => budget.reserveInTransaction(tx, PRODUCTION, next, 50_000, { stationId: STATION }))).rejects.toThrow("budget breached");
 });

 test("an unknown digest that names neither an invoice nor a billing event is refused", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  const unknown = `sha256:${"e".repeat(64)}`;
  const verifier = createStudioCostVerifier({ accountId: ACCOUNT, store: UNUSED_STORE, costAttestations: new CostAttestationRepository(db, ACCOUNT, trusted) });
  await expect(db.transaction((tx) => verifier(tx, op, unknown, "result"))).rejects.toThrow("fal billing evidence unavailable or mismatch");
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "reserved", actualMicros: null });
 });
});
