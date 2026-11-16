import { describe, expect, test } from "bun:test";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import { accountBudgetPath, BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, operationLedgerHeadPath, operationLedgerPagePath, type OperationLedgerEntry } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, operationTransportDigest, OperationRepository, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { formatStudioActivityRuns, studioActivity } from "../../src/hosted/studio/activity.ts";
import { STUDIO_ADMISSION, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { readStudioLedger } from "../../src/hosted/studio/provider-views.ts";
import { studioSpendPage, studioSpendTotals, studioStageSpend } from "../../src/hosted/studio/spend.ts";

const ACCOUNT = "spend-test";
const ADDRESS = { accountId: ACCOUNT, productionId: "film-a" };
const LIMIT = 10_000_000;
const NOW = Date.UTC(2026, 10, 15, 12);
const EMPTY: Budget = { limitMicros: LIMIT, spentMicros: 0, reservedMicros: 0, breached: false };

type RunBasis = "actual" | "provisional" | "write_off" | "pending" | "unknown" | "missing";
interface RunInput {
 id: string;
 productionId?: string;
 accountId?: string;
 stage?: string | null;
 operationClass?: OperationClass;
 basis: RunBasis;
 amount: number;
 createdAtMs?: number;
 actionStatus?: Action["status"];
 provider?: string;
 model?: string;
}

async function seedBudget(db: StateDatabase, productionId = ADDRESS.productionId, accountId = ACCOUNT): Promise<void> {
 await db.transaction(async (tx) => {
  const account = await tx.get<Budget>(accountBudgetPath(accountId));
  const production = await tx.get<Budget>(productionBudgetPath(accountId, productionId));
  const record = await tx.get<Production>(hostedProductionPath(accountId, productionId));
  if (account === null) tx.create(accountBudgetPath(accountId), EMPTY);
  if (production === null) tx.create(productionBudgetPath(accountId, productionId), EMPTY);
  if (record === null) tx.create(hostedProductionPath(accountId, productionId), {
   id: productionId, revision: 0, status: "active", updatedAtMs: NOW,
   state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  } satisfies Production);
 });
}

async function addRun(db: StateDatabase, input: RunInput): Promise<void> {
 const accountId = input.accountId ?? ACCOUNT;
 const productionId = input.productionId ?? ADDRESS.productionId;
 const stationId = input.stage === undefined ? "sources" : input.stage;
 const actionId = `action-${input.id}`;
 const createdAtMs = input.createdAtMs ?? NOW;
 const pending = input.basis === "pending" || input.basis === "unknown" || input.basis === "missing";
 const actualMicros = pending || input.basis === "provisional" ? null : input.amount;
 const accounting = input.basis === "provisional" ? { schema: 1 as const, basis: "metered_list_price" as const, provisionalMicros: input.amount }
  : input.basis === "write_off" ? { schema: 1 as const, basis: "owner_write_off" as const }
  : input.basis === "actual" ? { schema: 1 as const, basis: "provider_billed" as const, priorMetered: null }
  : { schema: 1 as const, basis: "pending" as const };
 const action: Action = {
  id: actionId, productionId, kind: "studio.generate", paid: false,
  payload: { format: STUDIO_GENERATE_ACTION_FORMAT, logicalStepId: input.id, shotId: "shot-1", artifact: "shot-still" },
  fingerprint: "fixture", status: input.actionStatus ?? "succeeded", epoch: 0, owner: null, claimId: null, expiresAtMs: null,
  createdAtMs, updatedAtMs: createdAtMs, result: null,
 };
 const operation: ProviderOperation = {
  id: input.id, productionId, parentActionId: actionId, logicalStepId: input.id, inputBindingDigest: "binding",
  provider: input.provider ?? "fal", model: input.model ?? "fal-ai/flux/dev", credentialRevision: 1,
  requestDigest: "request", quoteDigest: "quote", maximumMicros: input.amount,
  state: input.basis === "unknown" ? "unknown" : pending ? "reserved" : "settled",
  dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null,
  costEvidenceDigest: pending ? null : "evidence", actualMicros, accounting, createdAtMs,
 };
 const reservation: Reservation = {
  actionId: input.id, productionId, maximumMicros: input.amount, status: pending ? "reserved" : "settled",
  actualMicros, settlementEvidence: pending ? null : "evidence", accounting,
 };
 const entry: OperationLedgerEntry = { operationId: input.id, actionId, operationClass: input.operationClass ?? "shot-still", stationId, createdAtMs };
 await db.transaction(async (tx) => {
  const ledger = await appendOperationLedgerEntry(tx, accountId, productionId, entry);
  const production = await tx.get<Budget>(productionBudgetPath(accountId, productionId));
  if (production === null) throw new Error("fixture production budget missing");
  const spent = pending ? 0 : input.amount;
  const reserved = input.basis === "pending" || input.basis === "unknown" ? input.amount : 0;
  tx.set(productionBudgetPath(accountId, productionId), { ...production, spentMicros: production.spentMicros + spent, reservedMicros: production.reservedMicros + reserved });
  tx.create(hostedActionPath(accountId, actionId), action);
  tx.create(hostedOperationPath(accountId, input.id), operation);
  if (input.basis !== "missing") tx.create(reservationPath(accountId, input.id), reservation);
  ledger.commit();
 });
}

function total(rows: readonly { spentMicros: number; reservedMicros: number }[]) {
 return rows.reduce((result, row) => ({ spentMicros: result.spentMicros + row.spentMicros, reservedMicros: result.reservedMicros + row.reservedMicros }), { spentMicros: 0, reservedMicros: 0 });
}

async function fixture(db: StateDatabase): Promise<void> {
 await seedBudget(db);
 await addRun(db, { id: "actual", basis: "actual", amount: 350_000, createdAtMs: Date.UTC(2026, 10, 1) });
 await addRun(db, { id: "provisional", basis: "provisional", amount: 40_000, stage: "takes", operationClass: "shot-video", provider: "kie", model: "kling-3.0/video", createdAtMs: Date.UTC(2026, 10, 2) });
 await addRun(db, { id: "written-off", basis: "write_off", amount: 750_000, stage: "voice", operationClass: "final-voice", createdAtMs: Date.UTC(2026, 10, 3) });
 await addRun(db, { id: "pending", basis: "pending", amount: 250_000, actionStatus: "running", createdAtMs: Date.UTC(2026, 10, 4) });
 await addRun(db, { id: "unknown", basis: "unknown", amount: 750_000, createdAtMs: Date.UTC(2026, 10, 5) });
}

async function admissionWorld() {
 const db = new MemoryStateDatabase();
 const production = new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 });
 const state: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
 await production.create(ADDRESS.productionId, state);
 const budgets = new BudgetRepository(db, ACCOUNT);
 await budgets.createAccountBudget(LIMIT);
 await budgets.createProductionBudget(ADDRESS.productionId, LIMIT);
 const lease: Lease = { actionId: "racing-action", productionId: ADDRESS.productionId, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 };
 await db.transaction(async (tx) => {
  const action: Action = { id: lease.actionId, productionId: ADDRESS.productionId, kind: "studio.generate", paid: false,
   payload: { operationClass: "shot-still" }, fingerprint: "fixture", status: "running", epoch: 1, owner: lease.owner,
   claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: NOW, updatedAtMs: NOW, result: null };
  tx.create(hostedActionPath(ACCOUNT, lease.actionId), action);
  tx.create(hostedActionOperationIndexPath(ACCOUNT, lease.actionId), emptyActionOperationIndex(ADDRESS.productionId, lease.actionId));
 });
 const transport = { endpointId: "fal.flux", url: "https://example.invalid/test", method: "POST" as const, bodyDigest: "body" };
 const operations = new OperationRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority: {
  quote: async () => ({ provider: "fal", model: "fal-ai/flux/dev", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote",
   operationClass: "shot-still", stationId: "sources", maximumMicros: 50_000, transportDigest: operationTransportDigest(transport) }),
  dispatch: async () => {},
  cost: async (_tx, _op, evidenceDigest) => ({ basis: "provider_billed", micros: 0, evidenceDigest }),
 } });
 const admit = () => operations.beginOperation({ productionId: ADDRESS.productionId, expectedRevision: 0, lease, logicalStepId: "racing-step", inputBindingDigest: "binding" });
 return { db, admit };
}

class PausedSnapshot implements StateDatabase {
 readonly reached = Promise.withResolvers<void>();
 readonly proceed = Promise.withResolvers<void>();
 private paused = false;
 constructor(private readonly inner: MemoryStateDatabase) {}
 get<T>(path: string): Promise<T | null> { return this.inner.get<T>(path); }
 listActions(accountKey: string, productionId?: string): Promise<Action[]> { return this.inner.listActions(accountKey, productionId); }
 transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  return this.inner.transaction((tx) => body({
   get: async <V>(path: string) => {
    const value = await tx.get<V>(path);
    if (!this.paused && path === productionBudgetPath(ACCOUNT, ADDRESS.productionId)) {
     this.paused = true;
     this.reached.resolve();
     await this.proceed.promise;
    }
    return value;
   },
   create: (path, value) => tx.create(path, value),
   set: (path, value) => tx.set(path, value),
   delete: (path) => tx.delete(path),
  }));
 }
}

describe("lasting spend and activity views", () => {
 test("finished operations and all 501 indexed entries remain visible with their accounting", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await db.transaction(async (tx) => {
   const entries: OperationLedgerEntry[] = [];
   for (let i = 0; i < 501; i++) {
    const id = `page-op-${i}`, actionId = `page-action-${i}`;
    entries.push({ operationId: id, actionId, operationClass: "shot-still", stationId: "sources", createdAtMs: NOW + i });
    const op: ProviderOperation = { id, productionId: ADDRESS.productionId, parentActionId: actionId, logicalStepId: `step-${i}`, inputBindingDigest: "binding", provider: "fal", model: "fal-ai/flux/dev", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 100, state: "settled", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: "evidence", actualMicros: 100, accounting: { schema: 1, basis: "provider_billed", priorMetered: null } };
    tx.create(hostedOperationPath(ACCOUNT, id), op);
    tx.create(hostedActionPath(ACCOUNT, actionId), { id: actionId, productionId: ADDRESS.productionId, kind: "studio.model-call", status: "succeeded", payload: {} });
    tx.create(reservationPath(ACCOUNT, id), { actionId: id, productionId: ADDRESS.productionId, maximumMicros: 100, status: "settled", actualMicros: 100, settlementEvidence: "evidence", accounting: { schema: 1, basis: "provider_billed", priorMetered: null } } satisfies Reservation);
   }
   tx.create(operationLedgerHeadPath(ACCOUNT, ADDRESS.productionId), { format: "studio-operation-ledger-v1", count: 501, pageSize: 500 });
   tx.create(operationLedgerPagePath(ACCOUNT, ADDRESS.productionId, 0), { format: "studio-operation-ledger-page-v1", page: 0, entries: entries.slice(0, 500) });
   tx.create(operationLedgerPagePath(ACCOUNT, ADDRESS.productionId, 1), { format: "studio-operation-ledger-page-v1", page: 1, entries: entries.slice(500) });
  });
  const ledger = await readStudioLedger(db, ADDRESS);
  expect(ledger.rows).toHaveLength(501);
  expect(ledger.rows[500]).toMatchObject({ operationId: "page-op-500", operationClass: "shot-still", stationId: "sources", provider: "fal", model: "fal-ai/flux/dev", createdAtMs: NOW + 500, basis: "actual", spentMicros: 100, reservedMicros: 0, actionStatus: "succeeded" });
  expect(ledger.rows[500]?.shotId).toBeNull();
  expect(ledger.operations.size).toBe(501);
 });

 test("whole ledger adds up by stage and category, including every accounting basis", async () => {
  const db = new MemoryStateDatabase();
  await fixture(db);
  expect((await readStudioLedger(db, ADDRESS)).rows[0]).toMatchObject({
   operationClass: "shot-still", shotId: "shot-1", artifact: "shot-still", stationId: "sources",
   provider: "fal", model: "fal-ai/flux/dev", createdAtMs: Date.UTC(2026, 10, 1), basis: "actual", spentMicros: 350_000, reservedMicros: 0,
  });
  const page = await studioSpendPage(db, ADDRESS);
  expect(page.headline).toMatchObject({ spentMicros: 1_140_000, reservedMicros: 1_000_000, budgetMicros: LIMIT, leftMicros: 7_860_000, line: "$1.14 spent of $10.00 · $1.00 reserved for work in progress" });
  expect(total(page.byStage)).toEqual({ spentMicros: 1_140_000, reservedMicros: 1_000_000 });
  expect(total(page.byCategory)).toEqual({ spentMicros: 1_140_000, reservedMicros: 1_000_000 });
  expect(page.byStage.map((row) => row.stage?.id)).toEqual(["sources", "takes", "voice"]);
  expect(page.byCategory).toMatchObject([{ category: "video", spent: "$0.04", reserved: "$0.00" }, { category: "images", spent: "$0.35", reserved: "$1.00" }, { category: "audio", spent: "$0.75", reserved: "$0.00" }]);
  expect(page.note).toBeNull();
  expect(page.toSettle).toMatchObject([{ operationId: "unknown", what: "Shot stills · Sources", reserved: "$0.75", whyLine: "It may have reached the provider; nothing came back." }]);
  expect(page.keysLine).toContain("fal: shot stills");
  expect(await studioStageSpend(db, ADDRESS, "sources")).toEqual({ spentMicros: 350_000, reservedMicros: 1_000_000, limitMicros: null });
 });

 test("the larger of stage budget and ledger wins independently, including equal amounts", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "spent", basis: "actual", amount: 100 });
  await addRun(db, { id: "reserved", basis: "pending", amount: 50 });
  const path = stationBudgetPath(ACCOUNT, ADDRESS.productionId, "sources");
  expect(await studioStageSpend(db, ADDRESS, "sources")).toEqual({ spentMicros: 100, reservedMicros: 50, limitMicros: null });
  await db.transaction(async (tx) => { tx.set(path, { ...EMPTY, spentMicros: 90, reservedMicros: 90 }); });
  expect(await studioStageSpend(db, ADDRESS, "sources")).toEqual({ spentMicros: 100, reservedMicros: 90, limitMicros: LIMIT });
  await db.transaction(async (tx) => { tx.set(path, { ...EMPTY, spentMicros: 120, reservedMicros: 20 }); });
  expect(await studioStageSpend(db, ADDRESS, "sources")).toEqual({ spentMicros: 120, reservedMicros: 50, limitMicros: LIMIT });
  await db.transaction(async (tx) => { tx.set(path, { ...EMPTY, spentMicros: 100, reservedMicros: 50 }); });
  expect(await studioStageSpend(db, ADDRESS, "sources")).toEqual({ spentMicros: 100, reservedMicros: 50, limitMicros: LIMIT });
 });

 test("pre-ledger and pre-stage-budget work is never understated and each table adds up", async () => {
  const db = new MemoryStateDatabase();
  await fixture(db);
  await db.transaction(async (tx) => {
   const path = productionBudgetPath(ACCOUNT, ADDRESS.productionId);
   const budget = await tx.get<Budget>(path);
   tx.set(path, { ...budget!, spentMicros: budget!.spentMicros + 200_000, reservedMicros: budget!.reservedMicros + 300_000 });
   tx.set(stationBudgetPath(ACCOUNT, ADDRESS.productionId, "sources"), { ...EMPTY, spentMicros: 450_000, reservedMicros: 1_100_000 });
  });
  const page = await studioSpendPage(db, ADDRESS);
  expect(page.byStage.find((row) => row.stage?.id === "sources")).toMatchObject({ spentMicros: 450_000, reservedMicros: 1_100_000 });
  expect(page.byStage.at(-1)).toMatchObject({ stage: null, label: "Earlier work", spentMicros: 100_000, reservedMicros: 200_000 });
  expect(page.byCategory.at(-1)).toMatchObject({ category: null, label: "Earlier work", spentMicros: 200_000, reservedMicros: 300_000 });
  expect(total(page.byStage)).toEqual({ spentMicros: 1_340_000, reservedMicros: 1_300_000 });
  expect(total(page.byCategory)).toEqual({ spentMicros: 1_340_000, reservedMicros: 1_300_000 });
  expect(page.note).toBe("Earlier work is counted in the total and is not listed here yet.");
  expect((await studioActivity(db, ADDRESS, { now: NOW })).note).toBe(page.note);
  const totals = await studioSpendTotals(db, ACCOUNT, { productionIds: [ADDRESS.productionId] });
  expect(totals.byCategory.at(-1)).toMatchObject({ category: null, label: "Earlier work", spentMicros: 200_000, reservedMicros: 300_000 });
  expect(totals.note).toBe(page.note);
 });

 test("production totals, singular and plural lines, zero, and address isolation", async () => {
  const db = new MemoryStateDatabase();
  await fixture(db);
  for (const id of ["film-b", "film-c", "film-d", "studio-library", "studio-checks"]) await seedBudget(db, id);
  await addRun(db, { id: "other-film", productionId: "film-b", basis: "actual", amount: 50_000 });
  await addRun(db, { id: "reserved-only", productionId: "film-c", basis: "pending", amount: 100 });
  await addRun(db, { id: "library", productionId: "studio-library", stage: null, basis: "actual", amount: 900_000 });
  await addRun(db, { id: "checks", productionId: "studio-checks", stage: null, basis: "pending", amount: 900_000 });
  await seedBudget(db, ADDRESS.productionId, "other-account");
  await addRun(db, { id: "other-account-run", accountId: "other-account", basis: "actual", amount: 900_000 });
  const all = await studioSpendTotals(db, ACCOUNT, { productionIds: ["film-a", "film-b", "studio-library", "studio-checks", "film-a"] });
  expect(all.productions.map(({ productionId, spentMicros, reservedMicros }) => ({ productionId, spentMicros, reservedMicros }))).toEqual([{ productionId: "film-a", spentMicros: 1_140_000, reservedMicros: 1_000_000 }, { productionId: "film-b", spentMicros: 50_000, reservedMicros: 0 }]);
  expect(all.line).toBe("$1.19 spent across 2 productions · $1.00 reserved for work in progress");
  expect(total(all.byCategory)).toEqual({ spentMicros: 1_190_000, reservedMicros: 1_000_000 });
  expect(all.byCategory).toMatchObject([{ category: "video", spentMicros: 40_000, reservedMicros: 0 }, { category: "images", spentMicros: 400_000, reservedMicros: 1_000_000 }, { category: "audio", spentMicros: 750_000, reservedMicros: 0 }]);
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: ["film-b"] })).line).toBe("$0.05 spent across 1 production");
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: ["film-b", "film-d"] })).line).toBe("$0.05 spent across 2 productions");
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: ["film-c"] })).line).toBe("$0.00 spent across 1 production · $0.0001 reserved for work in progress");
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: ["film-b", "film-c"] })).line).toBe("$0.05 spent across 2 productions · $0.0001 reserved for work in progress");
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: [] })).line).toBe("Nothing spent yet.");
  expect((await readStudioLedger(db, ADDRESS)).rows.map((row) => row.operationId)).toEqual(["actual", "provisional", "written-off", "pending", "unknown"]);
  await expect(studioSpendPage(db, { ...ADDRESS, productionId: "studio-library" })).rejects.toThrow("production address");
  await expect(studioActivity(db, { ...ADDRESS, productionId: "studio-checks" })).rejects.toThrow("production address");
 });

 test("multi-production spend refuses missing, foreign and orphaned production ids", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "owned", basis: "actual", amount: 1_000_000 });
  await seedBudget(db, "foreign-film", "other-account");
  await addRun(db, { id: "foreign-run", productionId: "foreign-film", accountId: "other-account", basis: "actual", amount: 900_000 });
  await db.transaction(async (tx) => {
   tx.create(productionBudgetPath(ACCOUNT, "orphan-film"), { ...EMPTY, spentMicros: 400_000 });
  });
  for (const ids of [["film-a", "foreign-film"], ["foreign-film"], ["orphan-film"], ["missing-film"]]) {
   await expect(studioSpendTotals(db, ACCOUNT, { productionIds: ids })).rejects.toThrow("studio production not found");
  }
  const owned = await studioSpendTotals(db, ACCOUNT, { productionIds: ["film-a", "film-a"] });
  expect(owned.line).toBe("$1.00 spent across 1 production");
  expect(owned.productions.map((item) => item.productionId)).toEqual(["film-a"]);
 });

 test("activity prints every accounting basis and newest day first", async () => {
  const db = new MemoryStateDatabase();
  await fixture(db);
  const activity = await studioActivity(db, ADDRESS, { now: NOW, timeZone: "UTC" });
  expect(activity.runs).toEqual([
   { what: "Shot stills · Sources", who: "fal-ai/flux/dev (FLUX.1 [dev]) on fal", when: "5 November", cost: "$0.75 reserved, may have reached the provider" },
   { what: "Shot stills · Sources", who: "fal-ai/flux/dev (FLUX.1 [dev]) on fal", when: "4 November", cost: "$0.25 reserved" },
   { what: "Final voice · Narration", who: "fal-ai/flux/dev (FLUX.1 [dev]) on fal", when: "3 November", cost: "$0.75, settled at the amount reserved" },
   { what: "Shot video from an approved still · Takes", who: "kling-3.0 on KIE", when: "2 November", cost: "$0.04, from the listed rate" },
   { what: "Shot stills · Sources", who: "fal-ai/flux/dev (FLUX.1 [dev]) on fal", when: "1 November", cost: "$0.35" },
  ]);
  expect(activity.note).toBeNull();
  expect(activity.empty).toBeNull();
 });

 test("activity reports missing dates and costs, earlier years, time zones and emptiness", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  expect(await studioActivity(db, ADDRESS, { now: NOW })).toEqual({ runs: [], note: null, empty: "Nothing has run yet." });
  await addRun(db, { id: "missing", basis: "missing", amount: 100 });
  expect((await studioActivity(db, ADDRESS, { now: NOW })).runs[0]?.cost).toBe("Not recorded");
  expect(formatStudioActivityRuns([
   { what: "No day", who: "A", atMs: null, cost: null },
   { what: "Last year", who: "B", atMs: Date.UTC(2025, 11, 31, 23, 30), cost: "$0.00" },
   { what: "This year", who: "C", atMs: Date.UTC(2026, 0, 1, 1), cost: "$0.01" },
  ], { now: NOW, timeZone: "America/Denver" })).toEqual([
   { what: "This year", who: "C", when: "31 December 2025", cost: "$0.01" },
   { what: "Last year", who: "B", when: "31 December 2025", cost: "$0.00" },
   { what: "No day", who: "A", when: "Not recorded", cost: "Not recorded" },
  ]);
 });

 test("only finished unknown submissions are offered for settlement", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "running-unknown", basis: "unknown", amount: 200, actionStatus: "running" });
  await addRun(db, { id: "finished-unknown", basis: "unknown", amount: 400, actionStatus: "failed" });
  expect((await studioSpendPage(db, ADDRESS)).toSettle.map((row) => row.operationId)).toEqual(["finished-unknown"]);
 });

 test("rounding notes compare printed amounts separately for each table and column", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "round-a", basis: "actual", amount: 150 });
  await addRun(db, { id: "round-b", basis: "actual", amount: 150, stage: "takes", operationClass: "shot-video" });
  const page = await studioSpendPage(db, ADDRESS);
  const note = "Rows are rounded to four decimal places and may not add up to the total exactly.";
  expect(page.byStage.map((row) => row.spent)).toEqual(["$0.0002", "$0.0002"]);
  expect(page.byCategory.map((row) => row.spent)).toEqual(["$0.0002", "$0.0002"]);
  expect(page.amounts.spent).toBe("$0.0003");
  expect(total(page.byStage).spentMicros).toBe(page.headline.spentMicros);
  expect(total(page.byCategory).spentMicros).toBe(page.headline.spentMicros);
  expect(page.byStageRoundingNote).toBe(note);
  expect(page.byCategoryRoundingNote).toBe(note);
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: [ADDRESS.productionId] })).byCategoryRoundingNote).toBe(note);

  const sameCategory = new MemoryStateDatabase();
  await seedBudget(sameCategory);
  await addRun(sameCategory, { id: "same-a", basis: "pending", amount: 150 });
  await addRun(sameCategory, { id: "same-b", basis: "pending", amount: 150, stage: "takes", operationClass: "still-edit" });
  const reserved = await studioSpendPage(sameCategory, ADDRESS);
  expect(reserved.byStage.map((row) => row.reserved)).toEqual(["$0.0002", "$0.0002"]);
  expect(reserved.amounts.reserved).toBe("$0.0003");
  expect(reserved.byStageRoundingNote).toBe(note);
  expect(reserved.byCategoryRoundingNote).toBeNull();
 });

 test("no rounding note appears when the printed rows sum to their printed total", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "exact-a", basis: "actual", amount: 100 });
  await addRun(db, { id: "exact-b", basis: "actual", amount: 200, stage: "takes", operationClass: "shot-video" });
  const page = await studioSpendPage(db, ADDRESS);
  expect(page.byStage.map((row) => row.spent)).toEqual(["$0.0001", "$0.0002"]);
  expect(page.amounts.spent).toBe("$0.0003");
  expect(page.byStageRoundingNote).toBeNull();
  expect(page.byCategoryRoundingNote).toBeNull();
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: [ADDRESS.productionId] })).byCategoryRoundingNote).toBeNull();
 });

 test("an under-minimum amount and zeros reconcile independently of another column", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "under-spent", basis: "actual", amount: 50 });
  await addRun(db, { id: "reserved-in-another-stage", basis: "pending", amount: 10_000, stage: "takes", operationClass: "shot-video" });
  const page = await studioSpendPage(db, ADDRESS);
  expect(page.byStage.map((row) => [row.spent, row.reserved])).toEqual([["under $0.0001", "$0.00"], ["$0.00", "$0.01"]]);
  expect([page.amounts.spent, page.amounts.reserved]).toEqual(["under $0.0001", "$0.01"]);
  expect(page.byStageRoundingNote).toBeNull();
  expect(page.byCategoryRoundingNote).toBeNull();
  expect((await studioSpendTotals(db, ACCOUNT, { productionIds: [ADDRESS.productionId] })).byCategoryRoundingNote).toBeNull();
  await addRun(db, { id: "another-spent", basis: "actual", amount: 100, stage: "takes", operationClass: "shot-video" });
  const withAnotherSpent = await studioSpendPage(db, ADDRESS);
  expect(withAnotherSpent.byStageRoundingNote).toBe("Rows are rounded to four decimal places and may not add up to the total exactly.");
  expect(withAnotherSpent.byCategoryRoundingNote).toBe("Rows are rounded to four decimal places and may not add up to the total exactly.");
 });

 test("an unaddable under-minimum value needs a note only with multiple rows", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "under-a", basis: "actual", amount: 50 });
  const one = await studioSpendPage(db, ADDRESS);
  expect(one.byStage[0]?.spent).toBe("under $0.0001");
  expect(one.byStageRoundingNote).toBeNull();
  expect(one.byCategoryRoundingNote).toBeNull();
  await addRun(db, { id: "under-b", basis: "actual", amount: 50, stage: "takes", operationClass: "shot-video" });
  const two = await studioSpendPage(db, ADDRESS);
  const note = "Rows are rounded to four decimal places and may not add up to the total exactly.";
  expect(two.byStage.map((row) => row.spent)).toEqual(["under $0.0001", "under $0.0001"]);
  expect(two.amounts.spent).toBe("$0.0001");
  expect(two.byStageRoundingNote).toBe(note);
  expect(two.byCategoryRoundingNote).toBe(note);
 });

 test("inconsistent totals are refused instead of understating a breakdown", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "unmatched", basis: "actual", amount: 100 });
  await db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), EMPTY); });
  await expect(studioSpendPage(db, ADDRESS)).rejects.toThrow("exceeds production total");
  await expect(studioSpendTotals(db, ACCOUNT, { productionIds: [ADDRESS.productionId] })).rejects.toThrow("exceeds production total");
  await expect(studioActivity(db, ADDRESS, { now: NOW })).rejects.toThrow("exceeds production total");
 });

 test("admission between reads cannot mix old headline and new ledger", async () => {
  const unfenced = await admissionWorld();
  const old = await unfenced.db.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
  await unfenced.admit();
  expect(old?.reservedMicros).toBe(0);
  expect(total((await readStudioLedger(unfenced.db, ADDRESS)).rows).reservedMicros).toBe(50_000);

  const world = await admissionWorld();
  const snapshot = new PausedSnapshot(world.db);
  const reading = studioSpendPage(snapshot, ADDRESS);
  await snapshot.reached.promise;
  const admission = world.admit();
  snapshot.proceed.resolve();
  const page = await reading;
  await admission;
  expect(page.headline.reservedMicros).toBe(0);
  expect(total(page.byStage).reservedMicros).toBe(0);
  expect(total(page.byCategory).reservedMicros).toBe(0);
  const after = await studioSpendPage(world.db, ADDRESS);
  expect(after.headline.reservedMicros).toBe(50_000);
  expect(total(after.byStage).reservedMicros).toBe(50_000);
  expect(total(after.byCategory).reservedMicros).toBe(50_000);
 });
});
