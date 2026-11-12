/**
 * Slice E11b: a studio fal still settles `provider_billed` from its billing event (L42, L51). The studio operation names
 * its endpoint `fal.flux` under the credential `fal`, so fal billing reads the endpoint, and the production's admission
 * selects the studio validation. The billing reads go to a local fetch, since the fal wire fake serves no billing route.
 * The outbox path is pinned by `hosted-fal-billing.test.ts`, which runs unchanged.
 */
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { BudgetRepository, reservationPath, type Reservation } from "../src/hosted/budget-state.ts";
import { reconcileHostedFalBilling } from "../src/hosted/fal-billing.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, prepareOperationIndexAppend, readActionOperationIndexInTransaction, type ActionOperationIndex } from "../src/hosted/operation-index.ts";
import { hostedOperationId, hostedOperationPath, type ProviderOperation } from "../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, type Json, type StateDatabase } from "../src/hosted/production-state.ts";
import { STUDIO_ADMISSION } from "../src/hosted/studio/kind.ts";

const ACCOUNT = "fal-studio-account";
const PRODUCTION = "fal-studio-production";
const STATION = "stills";
const PARENT = "action-fal-studio-still";
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const REQUEST_ID = "fal-req-studio-1";
const KEY = "fal-test-key";
const RESULT_DIGEST = `sha256:${createHash("sha256").update("studio-still-bytes").digest("hex")}`;
const OPERATION_ID = hostedOperationId(PRODUCTION, "shot/SH01/still/1", 0);

/** A studio-v1 production whose still parent action has finished. */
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

/** The fal still as admission leaves it at result_ready: dispatch consumed, the request id acknowledged, the result recorded. */
function stillOperation(): ProviderOperation {
 return {
  id: OPERATION_ID,
  productionId: PRODUCTION,
  parentActionId: PARENT,
  logicalStepId: "shot/SH01/still/1",
  inputBindingDigest: `sha256:${"1".repeat(64)}`,
  state: "result_ready",
  dispatchNonce: "dispatch-nonce-fal",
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
  maximumMicros: 50_000,
  endpointId: "fal.flux",
  dispatchConsumed: true,
  createdAtMs: CLOCK_MS,
  accounting: { schema: 1, basis: "pending" },
 } as unknown as ProviderOperation;
}

/** Admits the still as admission does: its reservation, its membership in the parent action's index, and its state count. */
async function admit(db: StateDatabase, budget: BudgetRepository, operation: ProviderOperation): Promise<void> {
 await db.transaction(async (tx) => {
  tx.create(hostedActionOperationIndexPath(ACCOUNT, PARENT), emptyActionOperationIndex(PRODUCTION, PARENT));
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

function reconcile(db: StateDatabase, fetchImpl: typeof fetch) {
 return reconcileHostedFalBilling({
  db,
  accountId: ACCOUNT,
  operationId: OPERATION_ID,
  expectedProductionId: PRODUCTION,
  resolveCredential: async (provider) => (provider === "fal" ? KEY : null),
  fetchImpl,
  clock: () => CLOCK_MS,
  maxClockSkewMs: 0,
 });
}

describe("E11b: a studio fal still settles from its billing event", () => {
 test("a fal still settles provider_billed at its billed 0.035 USD (35 000 micro-USD) and spends it on account, production and takes", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  await admit(db, budget, stillOperation());

  const result = await reconcile(db, billingFetch([{ request_id: REQUEST_ID, cost_total: 0.035 }]));
  expect(result).toMatchObject({ status: "settled", operationId: OPERATION_ID, actualMicros: 35_000 });

  const operation = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, OPERATION_ID));
  expect(operation).toMatchObject({ state: "settled", accounting: { basis: "provider_billed" } });
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, OPERATION_ID))).toMatchObject({ status: "settled", actualMicros: 35_000, accounting: { basis: "provider_billed" } });
  expect(await budget.getAccountBudget()).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
  expect(await budget.getStationBudget(PRODUCTION, STATION)).toMatchObject({ spentMicros: 35_000, reservedMicros: 0 });
 });

 test("a fal still whose billing event has not appeared yet stays result_ready with its reservation held", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  await admit(db, budget, stillOperation());

  expect(await reconcile(db, billingFetch([]))).toMatchObject({ status: "pending", reason: "billing_event_pending" });
  expect(await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, OPERATION_ID))).toMatchObject({ state: "result_ready", costEvidenceDigest: null });
  expect(await db.get<Reservation>(reservationPath(ACCOUNT, OPERATION_ID))).toMatchObject({ status: "reserved", actualMicros: null });
 });

 test("a fal billing event for another request does not settle the still", async () => {
  const db = new MemoryStateDatabase();
  const budget = await seed(db);
  await admit(db, budget, stillOperation());

  expect(await reconcile(db, billingFetch([{ request_id: "some-other-request", cost_total: 0.035 }]))).toMatchObject({ status: "pending" });
 });
});
