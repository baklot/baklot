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
import { falBillingEvidencePath, falBillingRecordPath, reconcileHostedFalBilling } from "../src/hosted/fal-billing.ts";
import { appendOperationLedgerEntry } from "../src/hosted/operation-ledger.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareOperationIndexAppend, readActionOperationIndexInTransaction, type ActionOperationIndex } from "../src/hosted/operation-index.ts";
import { hostedOperationId, hostedOperationPath, type ProviderOperation } from "../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Json, type StateDatabase } from "../src/hosted/production-state.ts";
import { createStudioCostVerifier, readStudioSettlementHold, settleStudioOpenOperations, settleStudioOperation } from "../src/hosted/studio/settlement.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../src/hosted/studio/owner-acts.ts";
import { studioSpendPage } from "../src/hosted/studio/spend.ts";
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

/** A studio-v1 production whose still parent action has finished, with production and station budgets. */
async function seed(db: StateDatabase): Promise<BudgetRepository> {
 await db.transaction(async (tx) => {
  tx.create(hostedProductionPath(ACCOUNT, PRODUCTION), { id: PRODUCTION, revision: 1, status: "active", state: { hostedAdmission: STUDIO_ADMISSION }, updatedAtMs: CLOCK_MS } as unknown as Json);
  tx.create(hostedActionPath(ACCOUNT, PARENT), { id: PARENT, productionId: PRODUCTION, kind: "studio.generate", paid: false, status: "succeeded", createdAtMs: CLOCK_MS } as unknown as Json);
 });
 const budget = new BudgetRepository(db, ACCOUNT);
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

function refusedBilling(status: 401 | 403, before?: () => void | Promise<void>): typeof fetch {
 return Object.assign(async () => {
  await before?.();
  return new Response("secret body", { status });
 }, { preconnect() { throw new Error("billing fixtures never connect"); } });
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
function signedInvoice(operationId: string, actualMicros: number, invoiceReference: string, privateKey: Parameters<typeof sign>[2], providerJobId: string | null = REQUEST_ID): SignedCostAttestation {
 const statement: VerifiedCostAttestationStatement = {
  schema: 1,
  accountId: ACCOUNT,
  operationId,
  dispatchNonce: DISPATCH_NONCE,
  providerJobId,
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
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
  expect(await budget.getStationBudget(PRODUCTION, STATION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
 });

 test("fal decimal billing rounds sub-micro amounts upward without binary overcharge at exact micro boundaries", async () => {
  // The billing fetch is synthetic: no raw fal billing recording is committed.
  for (const { price, expected, breached } of [{ price: 0.000253, expected: 253, breached: false }, { price: 0.0002531, expected: 254, breached: true }]) {
   const db = new MemoryStateDatabase();
   const budget = await seed(db);
   const op = stillOperation(FIRST, 253);
   await admit(db, budget, op);
   expect(await reconcile(db, op.id, billingFetch([{ request_id: REQUEST_ID, cost_total: price }]))).toMatchObject({ status: "settled", actualMicros: expected });
   expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: expected, reservedMicros: 0, breached });
  }
 });

 test("a fal queue operation reconciles its own billing event", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  expect(await reconcile(db, op.id, billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]))).toMatchObject({ status: "settled", actualMicros: 35_000 });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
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

 test("a pending studio billing read refuses evidence if the operation or parent changes during fetch", async () => {
  for (const changed of ["operation", "parent"] as const) {
   const db = new MemoryStateDatabase();
   const budget = await seed(db);
   const op = stillOperation(FIRST, 50_000);
   await admit(db, budget, op);
   const fetchImpl = (async () => {
    await db.transaction(async (tx) => {
     if (changed === "operation") {
      const path = hostedOperationPath(ACCOUNT, op.id);
      const current = await tx.get<ProviderOperation>(path);
      if (!current) throw new Error("missing operation");
      tx.set(path, { ...current, providerJobId: "another-request" });
     } else {
      const path = hostedActionPath(ACCOUNT, PARENT);
      const current = await tx.get<Record<string, Json>>(path);
      if (!current) throw new Error("missing parent");
      tx.set(path, { ...current, status: "running" });
     }
    });
    return new Response(JSON.stringify({ billing_events: [] }), { status: 200 });
   }) as unknown as typeof fetch;
   await expect(reconcile(db, op.id, fetchImpl)).rejects.toThrow(
    changed === "operation" ? "operation identity or binding changed during settlement" : "operation parent action not finished",
   );
   expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
   expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "reserved", actualMicros: null });
  }
 });

 test("an incomplete billing page or damaged pending evidence never becomes an owner settlement offer", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);
  const incomplete = (async () => new Response(JSON.stringify({ billing_events: [], has_more: true, next_cursor: null }))) as unknown as typeof fetch;
  expect(await reconcile(db, op.id, incomplete)).toMatchObject({ status: "held", reason: "fal_billing_pagination_incomplete" });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  expect(await settleStudioOperation(db, { accountId: ACCOUNT, productionId: PRODUCTION }, op.id, { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: billingFetch([]) })).toMatchObject({ status: "waiting", reason: "billing_event_pending" });
  const hold = await readStudioSettlementHold(db, ACCOUNT, op.id);
  expect(hold?.reason).toBe("billing_pending");
  const path = `hostedAccounts/${hostedAccountKey(ACCOUNT)}/falBillingPendingEvidence/${hold!.evidenceDigest.slice(7)}`;
  await db.transaction(async (tx) => {
   const record = await tx.get<Record<string, unknown>>(path);
   if (!record) throw new Error("missing pending evidence");
   tx.set(path, { ...record, providerJobId: "another-job" });
  });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  expect((await budget.getProductionBudget(PRODUCTION))?.reservedMicros).toBe(50_000);
 });

 test("a pending fal billing read is offered distinctly and an arriving event invalidates a prepared owner act", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);
  await db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, PRODUCTION, { operationId: op.id, actionId: PARENT, operationClass: "shot-still", stationId: STATION, createdAtMs: CLOCK_MS })).commit(); });
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: billingFetch([]) };
  expect(await settleStudioOpenOperations(db, address, options)).toMatchObject([{ status: "waiting", reason: "billing_event_pending" }]);
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toMatchObject({ reason: "billing_pending" });
  expect((await studioSpendPage(db, address)).toSettle).toMatchObject([{ operationId: op.id, why: "billing_pending", whyLine: "The provider has not reported a charge yet. It records the reserved amounts as spent." }]);
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  const event = billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]);
  expect(await settleStudioOpenOperations(db, address, { ...options, fetchImpl: event })).toMatchObject([{ status: "settled", basis: "provider_billed", micros: 35_000 }]);
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  expect((await studioSpendPage(db, address)).toSettle).toEqual([]);
  await expect(recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } })).rejects.toMatchObject({ code: "moved" });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
 });

 test("a pending fal run settled by its owner is final and the sweep does not read it again", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);
  await db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, PRODUCTION, { operationId: op.id, actionId: PARENT, operationClass: "shot-still", stationId: STATION, createdAtMs: CLOCK_MS })).commit(); });
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const pendingOptions = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: billingFetch([]) };
  expect(await settleStudioOperation(db, address, op.id, pendingOptions)).toMatchObject({ status: "waiting", reason: "billing_event_pending" });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toMatchObject({ reason: "billing_pending" });
  expect((await studioSpendPage(db, address)).toSettle).toMatchObject([{ operationId: op.id, why: "billing_pending", whyLine: "The provider has not reported a charge yet. It records the reserved amounts as spent." }]);
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  await recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } });
  const before = await budget.getProductionBudget(PRODUCTION);
  let requests = 0;
  const options = { ...pendingOptions, fetchImpl: (async () => { requests++; return new Response("{}"); }) as unknown as typeof fetch };
  await settleStudioOpenOperations(db, address, options);
  const current = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id));
  expect(current?.accounting).toEqual({ schema: 1, basis: "owner_write_off" });
  expect(requests).toBe(0);
  expect(await budget.getProductionBudget(PRODUCTION)).toEqual(before);
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  expect((await studioSpendPage(db, address)).toSettle).toEqual([]);
 });

 test("refused billing holds are stable, replaceable and become stale when billing arrives", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: refusedBilling(401) };
  expect(await settleStudioOperation(db, address, op.id, options)).toMatchObject({ status: "waiting", reason: "billing_access_refused" });
  const first = await readStudioSettlementHold(db, ACCOUNT, op.id);
  expect(first?.reason).toBe("billing_unreadable");
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepare = () => prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  const record = (challengeId: string) => recordOwnerAct(db, ACCOUNT, { actor, challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } });
  const old = await prepare();
  await settleStudioOperation(db, address, op.id, options);
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toEqual(first);
  const refused403 = { ...options, fetchImpl: refusedBilling(403) };
  await settleStudioOperation(db, address, op.id, refused403);
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).not.toEqual(first);
  await expect(record(old.challengeId)).rejects.toMatchObject({ code: "moved" });
  const prepared = await prepare();
  expect(await settleStudioOperation(db, address, op.id, { ...options, fetchImpl: billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]) })).toMatchObject({ status: "settled", basis: "provider_billed", micros: 35_000 });
  await expect(record(prepared.challengeId)).rejects.toMatchObject({ code: "moved" });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
 });

 test("a delayed refusal cannot replace a newer billing hold", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: refusedBilling(401, () => { entered.resolve(); return gate.promise; }) };
  const old = settleStudioOperation(db, address, op.id, options);
  await Promise.race([entered.promise, old.then(() => { throw new Error("settlement returned before reading billing"); })]);
  await settleStudioOperation(db, address, op.id, { ...options, fetchImpl: refusedBilling(403) });
  const current = await readStudioSettlementHold(db, ACCOUNT, op.id);
  gate.resolve();
  expect(await old).toMatchObject({ status: "waiting", reason: "billing_hold_superseded" });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toEqual(current);
 });

 test("an overlapping duplicate or superseded refusal leaves the next bill in the same sweep payable", async () => {
  for (const delayed of [403, 401] as const) {
   const db = new MemoryStateDatabase();
   const budget = await seed(db);
   const first = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
   const next = { ...stillOperation(SECOND, 40_000), providerJobId: "second-job" };
   const address = { accountId: ACCOUNT, productionId: PRODUCTION };
   for (const op of [first, next]) {
    await admit(db, budget, op);
    await db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, PRODUCTION, { operationId: op.id, actionId: PARENT, operationClass: "shot-still", stationId: STATION, createdAtMs: CLOCK_MS })).commit(); });
   }
   const options = { ...invoiceOptions([]), resolveCredential: async () => KEY };
   const fetchImpl = (async (input: string) => {
    if (new URL(input).searchParams.get("request_id") === next.providerJobId) {
     return Response.json({ billing_events: [{ request_id: next.providerJobId, cost_total: 0.035 }], has_more: false });
    }
    await settleStudioOperation(db, address, first.id, { ...options, fetchImpl: refusedBilling(403) });
    return new Response("", { status: delayed });
   }) as unknown as typeof fetch;
   const outcomes = await settleStudioOpenOperations(db, address, { ...options, fetchImpl });
   expect(outcomes).toMatchObject([
    { operationId: first.id, status: "waiting", reason: delayed === 403 ? "billing_access_refused" : "billing_hold_superseded" },
    { operationId: next.id, status: "settled", basis: "provider_billed", micros: 35_000 },
   ]);
   expect(await readStudioSettlementHold(db, ACCOUNT, first.id)).toMatchObject({ revision: 1, reason: "billing_unreadable" });
   expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 50_000 });
  }
 });

 test("a delayed read and passkey cannot cross an ABA hold revision", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: refusedBilling(401) };
  await settleStudioOperation(db, address, op.id, options);
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toMatchObject({ revision: 1 });
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  const entered = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const delayed = settleStudioOperation(db, address, op.id, { ...options, fetchImpl: refusedBilling(403, () => { entered.resolve(); return gate.promise; }) });
  await entered.promise;
  await settleStudioOperation(db, address, op.id, { ...options, fetchImpl: refusedBilling(403) });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toMatchObject({ revision: 2 });
  await settleStudioOperation(db, address, op.id, options);
  const current = await readStudioSettlementHold(db, ACCOUNT, op.id);
  expect(current).toMatchObject({ revision: 3 });
  gate.resolve();
  expect(await delayed).toMatchObject({ status: "waiting", reason: "billing_hold_superseded" });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toEqual(current);
  await expect(recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } })).rejects.toMatchObject({ code: "moved" });
 });

 test("an unsaved synchronous fal result settles a real bill, but not a missing or refused event", async () => {
  for (const mode of ["event", "pending", "refused"] as const) {
   const db = new MemoryStateDatabase();
   const budget = await seed(db);
   const op = { ...stillOperation(FIRST, 50_000), state: "acknowledged", resultDigest: null, operationClass: "shot-still" } as ProviderOperation;
   await admit(db, budget, op);
   await db.transaction(async tx => {
    const parent = await tx.get<Record<string, unknown>>(hostedActionPath(ACCOUNT, PARENT));
    const head = await readActionOperationIndexInTransaction(tx, ACCOUNT, PRODUCTION, PARENT);
    tx.set(hostedActionPath(ACCOUNT, PARENT), { ...parent, updatedAtMs: CLOCK_MS, result: { outcome: "held", reason: "submission_unknown", route: "F", detail: "The provider returned a result, but it could not be saved." } } as unknown as Json);
    tx.set(hostedActionOperationIndexPath(ACCOUNT, PARENT), { ...head, stateCounts: { ...head.stateCounts, result_ready: 0, acknowledged: 1 } });
   });
   const fetch = mode === "event" ? billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]) : mode === "pending" ? billingFetch([]) : refusedBilling(401);
   const outcome = await reconcile(db, op.id, fetch);
   expect(outcome.status).toBe(mode === "event" ? "settled" : mode === "pending" ? "pending" : "held");
   const current = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id));
   expect(current?.resultDigest).toBeNull();
   expect(await db.get(falBillingRecordPath(ACCOUNT, op.id)) !== null).toBe(mode === "event");
   expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject(mode === "event" ? { status: "settled", actualMicros: 35_000 } : { status: "reserved", actualMicros: null });
  }
 });

 test("a recorded bill survives an accounting crash and cannot be replaced by a later provider answer", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);
  await db.transaction(async tx => { (await appendOperationLedgerEntry(tx, ACCOUNT, PRODUCTION, { operationId: op.id, actionId: PARENT, operationClass: "shot-still", stationId: STATION, createdAtMs: CLOCK_MS })).commit(); });
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  await settleStudioOperation(db, address, op.id, { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: billingFetch([]) });
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  let rejectAccounting = true;
  const failingDb = new Proxy(db, {
   get(target, key) {
    if (key !== "transaction") {
     const value = Reflect.get(target, key, target);
     return typeof value === "function" ? value.bind(target) : value;
    }
    return (body: Parameters<StateDatabase["transaction"]>[0]) => target.transaction(tx => body(new Proxy(tx, {
     get(inner, member) {
      if (member !== "set") return Reflect.get(inner, member);
      return (path: string, value: unknown) => {
       if (rejectAccounting && path === hostedOperationPath(ACCOUNT, op.id) && value !== null && typeof value === "object" && "state" in value && value.state === "settled") throw new Error("accounting crash");
       return inner.set(path, value as Json);
      };
     },
    })));
   },
  }) as StateDatabase;
  await expect(reconcile(failingDb, op.id, billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]))).rejects.toThrow("accounting crash");
  const record = await db.get<{ evidenceDigest: string }>(falBillingRecordPath(ACCOUNT, op.id));
  expect(record).not.toBeNull();
  await expect(recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } })).rejects.toMatchObject({ code: "moved" });
  rejectAccounting = false;
  const replay = await reconcile(db, op.id, (() => { throw new Error("must not fetch"); }) as unknown as typeof fetch);
  expect(replay).toMatchObject({ status: "settled", actualMicros: 35_000, evidenceDigest: record!.evidenceDigest });
  expect(await db.get(falBillingEvidencePath(ACCOUNT, record!.evidenceDigest))).not.toBeNull();
 });

 test("an owner write-off that commits during the billing fetch prevents publishing the bill", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);
  await db.transaction(async tx => { (await appendOperationLedgerEntry(tx, ACCOUNT, PRODUCTION, { operationId: op.id, actionId: PARENT, operationClass: "shot-still", stationId: STATION, createdAtMs: CLOCK_MS })).commit(); });
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  await settleStudioOperation(db, address, op.id, { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: billingFetch([]) });
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  const fetch = (async () => {
   await recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } });
   return new Response(JSON.stringify({ billing_events: [{ request_id: REQUEST_ID, cost_total: 0.035 }] }));
  }) as unknown as typeof globalThis.fetch;
  expect(await reconcile(db, op.id, fetch)).toMatchObject({ status: "held" });
  expect(await db.get(falBillingRecordPath(ACCOUNT, op.id))).toBeNull();
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, op.id))).toMatchObject({ status: "settled", actualMicros: 50_000 });
 });

 test("identical refusals preserve a prepared single owner write-off", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  let requests = 0;
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: refusedBilling(403, () => { requests++; }) };
  await settleStudioOperation(db, address, op.id, options);
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off", operationId: op.id } }, { authority, clock: () => CLOCK_MS });
  await settleStudioOperation(db, address, op.id, options);
  await recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 50_000, reservedMicros: 0 });
  expect((await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id)))?.accounting?.basis).toBe("owner_write_off");
  await settleStudioOpenOperations(db, address, options);
  expect(requests).toBe(2);
 });

 test("refused evidence is bound to the result and cannot authorize a tampered hold", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  await admit(db, budget, op);
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: refusedBilling(403) };
  await settleStudioOperation(db, { accountId: ACCOUNT, productionId: PRODUCTION }, op.id, options);
  const hold = await readStudioSettlementHold(db, ACCOUNT, op.id);
  const path = `hostedAccounts/${hostedAccountKey(ACCOUNT)}/falBillingRefusedEvidence/${hold!.evidenceDigest.slice(7)}`;
  await db.transaction(async (tx) => {
   const evidence = await tx.get<Record<string, unknown>>(path);
   expect(JSON.stringify(evidence)).not.toContain("secret");
   tx.set(path, { ...evidence, resultDigest: `sha256:${"f".repeat(64)}` });
  });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  await expect(prepareOwnerAct(db, ACCOUNT, { actor: { kind: "person", accountId: ACCOUNT }, act: { kind: "write_off", operationId: op.id } }, { authority: personAccountAuthority, clock: () => CLOCK_MS })).rejects.toThrow();
 });

 test("a no-id synchronous result holds without credentials and a batch owner write-off spends each maximum once", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const first = { ...stillOperation(FIRST, 50_000), providerJobId: null };
  const second = { ...stillOperation(SECOND, 40_000), endpointId: "fal.queue", providerJobId: "second-job" };
  await admit(db, budget, first);
  await admit(db, budget, second);
  let keys = 0;
  let requests = 0;
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const options = { ...invoiceOptions([]), resolveCredential: async () => { keys++; return KEY; }, fetchImpl: refusedBilling(403, () => { requests++; }) };
  expect(await settleStudioOperation(db, address, first.id, options)).toMatchObject({ status: "waiting", reason: "fal_request_id_absent" });
  expect(keys).toBe(0);
  expect(requests).toBe(0);
  expect(await readStudioSettlementHold(db, ACCOUNT, first.id)).toMatchObject({ reason: "unreported" });
  await settleStudioOperation(db, address, second.id, options);
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const authority = personAccountAuthority;
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act: { kind: "write_off_many", operationIds: [first.id, second.id] } }, { authority, clock: () => CLOCK_MS });
  await recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, { authority, clock: () => CLOCK_MS, verifier: { verify: async () => ({ credentialId: "key" }) } });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 90_000, reservedMicros: 0 });
  const priorRequests = requests;
  await settleStudioOpenOperations(db, address, options);
  expect(requests).toBe(priorRequests);
 });

 test("no-id evidence rejects tampering, missing dispatch and queue operations", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = { ...stillOperation(FIRST, 50_000), providerJobId: null };
  await admit(db, budget, op);
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const options = { ...invoiceOptions([]), resolveCredential: async () => { throw new Error("credential read"); } };
  await settleStudioOperation(db, address, op.id, options);
  const hold = await readStudioSettlementHold(db, ACCOUNT, op.id);
  const path = `hostedAccounts/${hostedAccountKey(ACCOUNT)}/falNoRequestIdEvidence/${hold!.evidenceDigest.slice(7)}`;
  await db.transaction(async (tx) => {
   const evidence = await tx.get<Record<string, unknown>>(path);
   tx.set(path, { ...evidence, productionId: "other" });
  });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  await expect(prepareOwnerAct(db, ACCOUNT, { actor: { kind: "person", accountId: ACCOUNT }, act: { kind: "write_off", operationId: op.id } }, { authority: personAccountAuthority, clock: () => CLOCK_MS })).rejects.toThrow();
  await db.transaction(async (tx) => {
   const current = await tx.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id));
   tx.set(hostedOperationPath(ACCOUNT, op.id), { ...current!, endpointId: "fal.queue", settlementHold: { reason: "unreported", evidenceDigest: hold!.evidenceDigest } });
  });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
  expect(await settleStudioOperation(db, address, op.id, options)).toMatchObject({ status: "waiting" });
  await db.transaction(async (tx) => {
   const current = await tx.get<ProviderOperation>(hostedOperationPath(ACCOUNT, op.id));
   tx.set(hostedOperationPath(ACCOUNT, op.id), { ...current!, endpointId: "fal.flux", dispatchConsumed: false });
  });
  expect(await settleStudioOperation(db, address, op.id, options)).toMatchObject({ status: "waiting" });
  expect(await readStudioSettlementHold(db, ACCOUNT, op.id)).toBeNull();
 });

 test("a refused read can become pending and a no-id invoice still settles", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const first = { ...stillOperation(FIRST, 50_000), endpointId: "fal.queue" };
  const second = { ...stillOperation(SECOND, 40_000), providerJobId: null };
  await admit(db, budget, first);
  await admit(db, budget, second);
  const address = { accountId: ACCOUNT, productionId: PRODUCTION };
  const options = { ...invoiceOptions([]), resolveCredential: async () => KEY, fetchImpl: refusedBilling(403) };
  await settleStudioOperation(db, address, first.id, options);
  await settleStudioOperation(db, address, first.id, { ...options, fetchImpl: billingFetch([]) });
  expect(await readStudioSettlementHold(db, ACCOUNT, first.id)).toMatchObject({ reason: "billing_pending" });
  expect(await settleStudioOperation(db, address, second.id, invoiceOptions([signedInvoice(second.id, 20_000, "INV-NO-ID", keys.privateKey, null)]))).toMatchObject({ status: "settled", basis: "operator_invoice", micros: 20_000 });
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
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 20_000, reservedMicros: 0, breached: false });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 20_000, reservedMicros: 0 });
  expect(await budget.getStationBudget(PRODUCTION, STATION)).toMatchObject({ spentMicros: 20_000, reservedMicros: 0 });
 });

 test("a signed invoice above the reservation breaches account, production and takes, and the next reservation is refused budget breached", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  const op = stillOperation(FIRST, 50_000);
  await admit(db, budget, op);

  expect(await settleStudioOperation(db, { accountId: ACCOUNT, productionId: PRODUCTION }, op.id, invoiceOptions([signedInvoice(op.id, 60_000, "INV-FAL-2", keys.privateKey)]))).toMatchObject({ status: "settled", basis: "operator_invoice", micros: 60_000 });
  expect(await budget.getProductionBudget(PRODUCTION)).toMatchObject({ spentMicros: 60_000, breached: true });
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
