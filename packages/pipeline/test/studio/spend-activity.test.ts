import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import { legacyAccountBudgetPath, BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, operationLedgerHeadPath, operationLedgerPagePath, type OperationLedgerEntry } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, operationTransportDigest, OperationRepository, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { formatStudioActivityRuns, studioActivity } from "../../src/hosted/studio/activity.ts";
import { STUDIO_ADMISSION, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { readStudioLedger } from "../../src/hosted/studio/provider-views.ts";
import { readStudioSharedLibrarySpend, studioAccountSpend, studioClassCeiling, studioSpendPage } from "../../src/hosted/studio/spend.ts";
import { studioStageFigures, type StageId } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { studioDigest, studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { studioModelUsageEvidencePath, studioSynchronousReceiptPath, STUDIO_SETTLEMENT_HOLD_LINES, UNSAVED_RESULT_DETAIL } from "../../src/hosted/studio/settlement.ts";
import { studioQuoteDigest } from "../../src/hosted/studio/quotes.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { unverifiedWriteOffHold } from "../../src/hosted/studio/unverified-write-off.ts";
import { STUDIO_POLL_UNUSABLE_LIMIT_MS } from "../../src/hosted/studio/poll-limits.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { operationClassSettingsPath } from "../../src/hosted/operation-class-settings.ts";
import { hostedCredentialDocumentId } from "../../src/hosted/credential-identity.ts";
import { f1Policy } from "./fixtures/synthetic-production.ts";
import { fundBudget } from "./funding.ts";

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
 scope?: { kind: "client" | "series"; id: string };
}

async function seedBudget(db: StateDatabase, productionId = ADDRESS.productionId, accountId = ACCOUNT): Promise<void> {
 await db.transaction(async (tx) => {
  const production = await tx.get<Budget>(productionBudgetPath(accountId, productionId));
  const record = await tx.get<Production>(hostedProductionPath(accountId, productionId));
  if (production === null && productionId !== "studio-library" && productionId !== "studio-checks") tx.create(productionBudgetPath(accountId, productionId), EMPTY);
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
 const entry: OperationLedgerEntry = { operationId: input.id, actionId, operationClass: input.operationClass ?? "shot-still", stationId, createdAtMs, ...(input.scope ? { scope: input.scope } : {}) };
 await db.transaction(async (tx) => {
  const ledger = await appendOperationLedgerEntry(tx, accountId, productionId, entry);
  const production = await tx.get<Budget>(productionBudgetPath(accountId, productionId));
  if (productionId !== "studio-library" && productionId !== "studio-checks") {
   if (production === null) throw new Error("fixture production budget missing");
   const spent = pending ? 0 : input.amount;
   const reserved = input.basis === "pending" || input.basis === "unknown" ? input.amount : 0;
   tx.set(productionBudgetPath(accountId, productionId), { ...production, spentMicros: production.spentMicros + spent, reservedMicros: production.reservedMicros + reserved });
  }
  tx.create(hostedActionPath(accountId, actionId), action);
  tx.create(hostedOperationPath(accountId, input.id), operation);
  if (input.basis !== "missing") tx.create(reservationPath(accountId, input.id), reservation);
  ledger.commit();
 });
}

function total(rows: readonly { spentMicros: number; reservedMicros: number }[]) {
 return rows.reduce((result, row) => ({ spentMicros: result.spentMicros + row.spentMicros, reservedMicros: result.reservedMicros + row.reservedMicros }), { spentMicros: 0, reservedMicros: 0 });
}

/** A stage's row from the spend page, with its limit from the stage record. */
async function stageSpend(db: StateDatabase, stageId: StageId): Promise<{ spentMicros: number; reservedMicros: number; limitMicros: number | null }> {
 const row = (await studioSpendPage(db, ADDRESS)).byStage.find((stage) => stage.stage?.id === stageId);
 const budget = await db.get<Budget>(stationBudgetPath(ACCOUNT, ADDRESS.productionId, stageId));
 const { rows } = await readStudioLedger(db, ADDRESS);
 return { spentMicros: row?.spentMicros ?? 0, reservedMicros: row?.reservedMicros ?? 0, limitMicros: studioStageFigures(rows, stageId, budget).limitMicros };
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
 await budgets.createProductionBudget(ADDRESS.productionId, LIMIT);
 const lease: Lease = { actionId: "racing-action", productionId: ADDRESS.productionId, owner: "worker", claimId: "claim", epoch: 1, expiresAtMs: NOW + 100_000 };
 const spendBudgetId = await fundBudget(db, ADDRESS);
 await db.transaction(async (tx) => {
  const action: Action = {
   id: lease.actionId, productionId: ADDRESS.productionId, kind: "studio.generate", paid: false,
   payload: { operationClass: "shot-still" }, fingerprint: "fixture", status: "running", epoch: 1, owner: lease.owner,
   claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: NOW, updatedAtMs: NOW, result: null, spendBudgetId
  };
  tx.create(hostedActionPath(ACCOUNT, lease.actionId), action);
  tx.create(hostedActionOperationIndexPath(ACCOUNT, lease.actionId), emptyActionOperationIndex(ADDRESS.productionId, lease.actionId));
 });
 const transport = { endpointId: "fal.flux", url: "https://example.invalid/test", method: "POST" as const, bodyDigest: "body" };
 const operations = new OperationRepository(db, ACCOUNT, {
  clock: () => NOW, maxClockSkewMs: 0, authority: {
   quote: async () => ({
    provider: "fal", model: "fal-ai/flux/dev", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote",
    operationClass: "shot-still", stationId: "sources", maximumMicros: 50_000, transportDigest: operationTransportDigest(transport)
   }),
   dispatch: async () => { },
   cost: async (_tx, _op, evidenceDigest) => ({ basis: "provider_billed", micros: 0, evidenceDigest }),
  }
 });
 const admit = () => operations.beginOperation({ productionId: ADDRESS.productionId, expectedRevision: 0, lease, logicalStepId: "racing-step", inputBindingDigest: "binding" });
 return { db, admit };
}

class PausedSnapshot implements StateDatabase {
 readonly reached = Promise.withResolvers<void>();
 readonly proceed = Promise.withResolvers<void>();
 private paused = false;
 constructor(private readonly inner: MemoryStateDatabase) { }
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
  expect(Object.hasOwn(page, "accountBudgetMicros")).toBe(false);
  expect(Object.hasOwn(page.amounts, "accountBudget")).toBe(false);
  expect(total(page.byStage)).toEqual({ spentMicros: 1_140_000, reservedMicros: 1_000_000 });
  expect(total(page.byCategory)).toEqual({ spentMicros: 1_140_000, reservedMicros: 1_000_000 });
  expect(page.byStage.map((row) => row.stage?.id)).toEqual(["sources", "takes", "voice"]);
  expect(page.byCategory).toMatchObject([{ category: "video", spent: "$0.04", reserved: "$0.00" }, { category: "images", spent: "$0.35", reserved: "$1.00" }, { category: "audio", spent: "$0.75", reserved: "$0.00" }]);
  expect(page.note).toBeNull();
  expect(page.toSettle).toMatchObject([{ operationId: "unknown", what: "Shot stills · Sources", reserved: "$0.75", whyLine: "It may have reached the provider; nothing came back." }]);
  expect(page.keysLine).toContain("fal: shot stills");
  expect(await stageSpend(db, "sources")).toEqual({ spentMicros: 350_000, reservedMicros: 1_000_000, limitMicros: null });
 });
 test("the key line names one key in the singular and several in the plural", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "one", basis: "actual", amount: 100 });
  expect((await studioSpendPage(db, ADDRESS)).keysLabel).toBe("Key this production uses");
  await addRun(db, { id: "two", basis: "actual", amount: 100, stage: "takes", operationClass: "shot-video", provider: "kie", model: "kling-3.0/video" });
  expect((await studioSpendPage(db, ADDRESS)).keysLabel).toBe("Keys this production uses");
 });

 test("only finished operations with a verified unreported hold or unknown submission can be settled", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  for (const id of ["reported", "unverified", "running", "unknown-finished"]) {
   await addRun(db, {
    id, basis: id === "unknown-finished" ? "unknown" : "pending", amount: 100,
    actionStatus: id === "running" ? "running" : "succeeded"
   });
  }
  await db.transaction(async (tx) => {
   const ids = ["reported", "unverified", "running"];
   const operations = await Promise.all(ids.map((id) => tx.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id))));
   for (const [index, id] of ids.entries()) {
    const path = hostedOperationPath(ACCOUNT, id);
    const operation = operations[index];
    tx.set(path, {
     ...operation!, state: "result_ready", settlementHold: {
      reason: "unreported", evidenceDigest: id === "unverified" ? "invalid" : `sha256:${"a".repeat(64)}`,
     }
    });
   }
  });
  const rows = (await studioSpendPage(db, ADDRESS)).toSettle;
  expect(rows.map(({ operationId, why, whyLine }) => ({ operationId, why, whyLine }))).toEqual([
   { operationId: "reported", why: "unreported", whyLine: "The provider does not report what it charged. It records the reserved amounts as spent." },
   { operationId: "unknown-finished", why: "submission_unknown", whyLine: "It may have reached the provider; nothing came back." },
  ]);
 });

 test("settlement reasons share the approved action sentence", () => {
  expect(STUDIO_SETTLEMENT_HOLD_LINES).toEqual({
   unreported: "The provider does not report what it charged. It records the reserved amounts as spent.",
   billing_pending: "The provider has not reported a charge yet. It records the reserved amounts as spent.",
   billing_unreadable: "The studio could not read the provider's charge with this key. It records the reserved amounts as spent.",
   unrated: "The provider reported its usage, but the studio could not price it. It records the reserved amounts as spent.",
  });
 });

 test("unrated usage shows its distinct verified settlement line", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "unrated", basis: "pending", amount: 100, provider: "openai", model: "model-a" });
  const evidence = {
   format: "studio-model-usage-evidence-v1", accountId: ACCOUNT, productionId: ADDRESS.productionId,
   operationId: "unrated", endpointId: "openai.responses", provider: "openai", model: "model-a", credentialRevision: 1,
   dispatchNonce: "nonce", resultDigest: `sha256:${"b".repeat(64)}`, reason: "unrated", usage: { present: true, value: { tokens: 1 } }
  } as const;
  const digest = studioDigest(evidence);
  await db.transaction(async (tx) => {
   const path = hostedOperationPath(ACCOUNT, "unrated");
   const operation = await tx.get<ProviderOperation>(path);
   tx.set(path, {
    ...operation!, state: "result_ready", endpointId: evidence.endpointId, dispatchNonce: evidence.dispatchNonce,
    resultDigest: evidence.resultDigest, settlementHold: { reason: "unrated", evidenceDigest: digest }
   });
   tx.set(studioModelUsageEvidencePath(ACCOUNT, digest), evidence);
  });
  expect((await studioSpendPage(db, ADDRESS)).toSettle.map(({ why, whyLine }) => ({ why, whyLine }))).toEqual([
   { why: "unrated", whyLine: "The provider reported its usage, but the studio could not price it. It records the reserved amounts as spent." },
  ]);
 });

 test("class ceiling bounds requests by production and station headroom", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
  const catalog = loadProviderCatalog();
  const known = { value: true as const, source };
  const ready = (entry: typeof catalog.entries[number]) => ({
   ...entry, licence: { commercialUse: { value: "allowed" as const, source } },
   deprecation: { value: { status: "active" as const }, source }
  });
  const videoBase = catalog.forClass("shot-video").find((entry) => entry.provider === "kie")!;
  const stillBase = catalog.forClass("shot-still").find((entry) => entry.provider === "fal")!;
  const video = ready({ ...videoBase, capabilities: { ...videoBase.capabilities, startFrame: known, imageToVideo: known } });
  const still = ready(stillBase);
  const policy = f1Policy();
  await db.transaction(async (tx) => {
   tx.set(studioPolicyPath(ACCOUNT, ADDRESS.productionId, 1), { ...policy, productionId: ADDRESS.productionId, memberships: policy.memberships.map((member) => ({ ...member, scopeId: ADDRESS.productionId })) });
   tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...EMPTY, limitMicros: 20_000_000 });
   tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "shot-video": { maxOperationMicroUsd: 3_000_000 }, "shot-still": { maxOperationMicroUsd: 500_000 } } });
   for (const provider of ["kie", "fal"]) tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, provider)}`, { schema: 1, revision: 1, state: "active" });
  });
  const runtime = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, catalog: [video, still] };
  const take = { operationClass: "shot-video" as const, stageId: "takes" as const, quantity: 2, attempts: 2 };
  const stills = { operationClass: "shot-still" as const, stageId: "sources" as const, quantity: 3, attempts: 2 };
  expect(await studioClassCeiling(runtime, ADDRESS, [take])).toEqual({ kind: "priced", maximumMicros: 12_000_000, withinLimits: true });
  const noPrices = [video, still].map((entry) => ({ ...entry, listPrice: { unknown: true as const }, quoteRate: { unknown: true as const } }));
  expect(await studioClassCeiling({ ...runtime, catalog: noPrices }, ADDRESS, [take])).toEqual({ kind: "priced", maximumMicros: 12_000_000, withinLimits: true });
  await db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...EMPTY, limitMicros: 10_000_000 }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [take])).toEqual({ kind: "priced", maximumMicros: 10_000_000, withinLimits: false });
  await db.transaction(async (tx) => { tx.set(stationBudgetPath(ACCOUNT, ADDRESS.productionId, "takes"), { ...EMPTY, limitMicros: 2_000_000 }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [take, stills])).toEqual({ kind: "priced", maximumMicros: 5_000_000, withinLimits: false });
  await db.transaction(async (tx) => { tx.set(legacyAccountBudgetPath(ACCOUNT), { ...EMPTY, limitMicros: 1, breached: true }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [take, stills])).toEqual({ kind: "priced", maximumMicros: 5_000_000, withinLimits: false });
  await db.transaction(async (tx) => {
   tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...EMPTY, reservedMicros: 9_000_000 });
  });
  expect(await studioClassCeiling(runtime, ADDRESS, [take, stills])).toEqual({ kind: "priced", maximumMicros: 5_000_000, withinLimits: false });
  expect(await studioClassCeiling(runtime, ADDRESS, [stills])).toEqual({ kind: "priced", maximumMicros: 3_000_000, withinLimits: false });
  expect(await studioClassCeiling(runtime, ADDRESS, [{ ...stills, quantity: Number.MAX_SAFE_INTEGER }])).toEqual({ kind: "priced", maximumMicros: 10_000_000, withinLimits: false });
  await expect(studioClassCeiling(runtime, ADDRESS, [])).rejects.toThrow("invalid ceiling item");
  await expect(studioClassCeiling(runtime, ADDRESS, [{ ...take, quantity: 0 }])).rejects.toThrow("invalid ceiling item");
  await expect(studioClassCeiling(runtime, ADDRESS, [{ ...take, attempts: 0 }])).rejects.toThrow("invalid ceiling item");
  expect(await studioClassCeiling(runtime, { ...ADDRESS, productionId: "absent" }, [take])).toEqual({ kind: "held", reason: "route_unavailable" });
 });

 test("ceiling holds only certain failures and respects the production's commercial policy", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const policy = f1Policy();
  const savedPolicy = { ...policy, productionId: ADDRESS.productionId, memberships: policy.memberships.map((member) => ({ ...member, scopeId: ADDRESS.productionId })) };
  const source = { kind: "provider_document" as const, observedAt: "2026-11-16", url: "https://example.org/model" };
  const catalog = loadProviderCatalog();
  const editBase = catalog.forClass("still-edit").find((entry) => entry.provider === "fal")!;
  const judgeBase = catalog.forClass("gate-instrument").find((entry) => entry.provider === "openai")!;
  const edit = {
   ...editBase, capabilities: { ...editBase.capabilities, imageEdit: { value: true as const, source } },
   licence: { commercialUse: { unknown: true as const } }, deprecation: { value: { status: "active" as const }, source }
  };
  const judge = {
   ...judgeBase, capabilities: { ...judgeBase.capabilities, structuredOutput: { value: true as const, source } },
   licence: { commercialUse: { value: "allowed" as const, source } }, deprecation: { value: { status: "active" as const }, source }
  };
  const runtime = { db, clock: () => NOW, leaseMs: 1000, maxClockSkewMs: 0, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, catalog: [edit, judge] };
  const item = { operationClass: "still-edit" as const, stageId: "sources" as const, quantity: 2, attempts: 2 };
  await db.transaction(async (tx) => { tx.set(studioPolicyPath(ACCOUNT, ADDRESS.productionId, 1), { ...savedPolicy, nonCommercial: true }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "spend_refused" });
  await db.transaction(async (tx) => { tx.set(operationClassSettingsPath(ACCOUNT), { schemaVersion: 1, revision: 1, classes: { "still-edit": { maxOperationMicroUsd: 1000 }, "gate-instrument": { maxOperationMicroUsd: 2000 }, "model-3d": { maxOperationMicroUsd: 1000 } } }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "credential_unavailable" });
  await db.transaction(async (tx) => {
   tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "fal")}`, { schema: 1, revision: 1, state: "active" });
   tx.set(`providerCredentials/${hostedCredentialDocumentId(ACCOUNT, "openai")}`, { schema: 1, revision: 1, state: "active" });
  });
  await db.transaction(async (tx) => { tx.set(studioPolicyPath(ACCOUNT, ADDRESS.productionId, 1), savedPolicy); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "route_unavailable" });
  await db.transaction(async (tx) => { tx.set(studioPolicyPath(ACCOUNT, ADDRESS.productionId, 1), { ...savedPolicy, nonCommercial: true }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "priced", maximumMicros: 4000, withinLimits: true });
  expect(await studioClassCeiling(runtime, ADDRESS, [{ operationClass: "gate-instrument", stageId: "sources", quantity: 2, attempts: 2 }])).toEqual({ kind: "priced", maximumMicros: 8000, withinLimits: true });
  expect(await studioClassCeiling(runtime, ADDRESS, [{ operationClass: "model-3d", stageId: "sources", quantity: 1, attempts: 1 }])).toEqual({ kind: "held", reason: "route_unavailable" });
  await db.transaction(async (tx) => { tx.set(stationBudgetPath(ACCOUNT, ADDRESS.productionId, "sources"), { ...EMPTY, breached: true }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "budget_breached" });
  await db.transaction(async (tx) => {
   tx.delete(stationBudgetPath(ACCOUNT, ADDRESS.productionId, "sources"));
   tx.delete(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
  });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "spend_refused" });
  await db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...EMPTY, spentMicros: LIMIT }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "spend_refused" });
  await db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...EMPTY, breached: true }); });
  expect(await studioClassCeiling(runtime, ADDRESS, [item])).toEqual({ kind: "held", reason: "budget_breached" });
 });


 test("the larger of stage budget and ledger wins independently, including equal amounts", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addRun(db, { id: "spent", basis: "actual", amount: 100 });
  await addRun(db, { id: "reserved", basis: "pending", amount: 50 });
  const path = stationBudgetPath(ACCOUNT, ADDRESS.productionId, "sources");
  // The production budget must cover the stage record, or the spend page refuses the breakdown.
  const setStage = async (spentMicros: number, reservedMicros: number) => {
   await db.transaction(async (tx) => {
    const production = await tx.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
    tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...production!, spentMicros: Math.max(100, spentMicros), reservedMicros: Math.max(50, reservedMicros) });
    tx.set(path, { ...EMPTY, spentMicros, reservedMicros });
   });
  };
  expect(await stageSpend(db, "sources")).toEqual({ spentMicros: 100, reservedMicros: 50, limitMicros: null });
  await setStage(90, 90);
  expect(await stageSpend(db, "sources")).toEqual({ spentMicros: 100, reservedMicros: 90, limitMicros: LIMIT });
  await setStage(120, 20);
  expect(await stageSpend(db, "sources")).toEqual({ spentMicros: 120, reservedMicros: 50, limitMicros: LIMIT });
  await setStage(100, 50);
  expect(await stageSpend(db, "sources")).toEqual({ spentMicros: 100, reservedMicros: 50, limitMicros: LIMIT });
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
  await db.transaction(async (tx) => { tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() }] }); });
  const account = await studioAccountSpend(db, ACCOUNT, NOW);
  expect(account).toMatchObject({ spentMicros: 1_340_000, reservedMicros: 1_300_000, note: page.note });
 });
 test("shared library totals distinguish layer kind, deduplicate and leave legacy work unattributed", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await seedBudget(db, "studio-library");
  await addRun(db, { id: "film", basis: "actual", amount: 50 });
  await addRun(db, { id: "client", productionId: "studio-library", basis: "actual", amount: 100, scope: { kind: "client", id: "same" } });
  await addRun(db, { id: "series", productionId: "studio-library", basis: "pending", amount: 200, scope: { kind: "series", id: "same" } });
  await addRun(db, { id: "legacy", productionId: "studio-library", basis: "actual", amount: 300 });
  const client = { kind: "client" as const, id: "same" };
  const series = { kind: "series" as const, id: "same" };
  expect(await readStudioSharedLibrarySpend(db, ACCOUNT, [client, client])).toEqual({ spentMicros: 100, reservedMicros: 0 });
  expect(await readStudioSharedLibrarySpend(db, ACCOUNT, [series])).toEqual({ spentMicros: 0, reservedMicros: 200 });
  const library = await readStudioSharedLibrarySpend(db, ACCOUNT, [client, client, series]);
  const film = await studioSpendPage(db, ADDRESS);
  expect(library).toEqual({ spentMicros: 100, reservedMicros: 200 });
  expect({ spentMicros: film.headline.spentMicros + library.spentMicros, reservedMicros: film.headline.reservedMicros + library.reservedMicros }).toEqual({ spentMicros: 150, reservedMicros: 200 });
 });
 test("account month follows admission in the person's time zone and excludes reservations", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const admitted = Date.UTC(2026, 10, 1, 3);
  await addRun(db, { id: "boundary", basis: "actual", amount: 100, createdAtMs: admitted });
  await addRun(db, { id: "pending", basis: "pending", amount: 200, createdAtMs: admitted });
  await db.transaction(async (tx) => {
   tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(admitted).toISOString() }] });
   tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...EMPTY, spentMicros: 400, reservedMicros: 200 });
  });
  const now = Date.UTC(2026, 10, 15);
  const losAngeles = await studioAccountSpend(db, ACCOUNT, now, "America/Los_Angeles");
  const tokyo = await studioAccountSpend(db, ACCOUNT, now, "Asia/Tokyo");
  expect(losAngeles.monthMicros).toBe(0);
  expect(tokyo.monthMicros).toBe(100);
  expect(tokyo.reservedMicros).toBe(200);
  expect(tokyo.spentMicros).toBe(400);
  expect(tokyo.note).toBe("Earlier work is counted in the total and is not listed here yet.");
  expect((await studioAccountSpend(db, ACCOUNT, now, "not/a-zone")).monthMicros).toBe(100);
 });

 test("account totals count every indexed production and special ledger once without a global budget", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await seedBudget(db, "film-b");
  await seedBudget(db, "studio-library");
  await seedBudget(db, "studio-checks");
  await addRun(db, { id: "film-a-spent", basis: "actual", amount: 100 });
  await addRun(db, { id: "film-a-reserved", basis: "pending", amount: 200 });
  await addRun(db, { id: "film-b-spent", productionId: "film-b", basis: "actual", amount: 70 });
  await addRun(db, { id: "film-b-reserved", productionId: "film-b", basis: "pending", amount: 30 });
  await addRun(db, { id: "library-spent", productionId: "studio-library", basis: "actual", amount: 60 });
  await addRun(db, { id: "library-reserved", productionId: "studio-library", basis: "pending", amount: 40 });
  await addRun(db, { id: "checks-spent", productionId: "studio-checks", basis: "actual", amount: 80 });
  await addRun(db, { id: "checks-reserved", productionId: "studio-checks", basis: "pending", amount: 50 });
  await db.transaction(async (tx) => {
   const productionPath = hostedProductionPath(ACCOUNT, "film-b");
   const production = await tx.get<Production>(productionPath);
   const budgetPath = productionBudgetPath(ACCOUNT, "film-b");
   const budget = await tx.get<Budget>(budgetPath);
   if (production === null || budget === null) throw new Error("missing second production");
   tx.set(productionPath, { ...production, status: "cancelled" });
   tx.set(budgetPath, { ...budget, spentMicros: budget.spentMicros + 5, reservedMicros: budget.reservedMicros + 7 });
   tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: ["film-a", "film-b", "film-b", "studio-library"].map((productionId) => ({ productionId, createdAt: new Date(NOW).toISOString() })) });
  });
  expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
  const actual = await studioAccountSpend(db, ACCOUNT, NOW);
  await db.transaction(async (tx) => {
   tx.set(studioArchivedPath(ACCOUNT), {
    format: STUDIO_ARCHIVED_FORMAT, productions: [{
    productionId: "film-a", archivedAt: new Date(NOW).toISOString(), archivedBy: { kind: "person", accountId: ACCOUNT },
    }]
   });
  });
  expect(await studioAccountSpend(db, ACCOUNT, NOW)).toEqual(actual);
  expect(actual).toMatchObject({
   spentMicros: 315, reservedMicros: 327,
   note: "Earlier work is counted in the total and is not listed here yet.",
  });
  expect(Object.hasOwn(actual, "accountBudgetMicros")).toBe(false);
  expect(Object.hasOwn(actual.amounts, "budget")).toBe(false);
  await db.transaction(async (tx) => { tx.create(legacyAccountBudgetPath(ACCOUNT), { ...EMPTY, limitMicros: 1, spentMicros: 1, reservedMicros: 0, breached: true }); });
  expect(await studioAccountSpend(db, ACCOUNT, NOW)).toEqual(actual);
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
  const filmA = await studioSpendPage(db, ADDRESS);
  const filmB = await studioSpendPage(db, { accountId: ACCOUNT, productionId: "film-b" });
  const filmC = await studioSpendPage(db, { accountId: ACCOUNT, productionId: "film-c" });
  expect([filmA.headline, filmB.headline].map(({ spentMicros, reservedMicros }) => ({ spentMicros, reservedMicros }))).toEqual([{ spentMicros: 1_140_000, reservedMicros: 1_000_000 }, { spentMicros: 50_000, reservedMicros: 0 }]);
  const categories = [...filmA.byCategory, ...filmB.byCategory];
  expect(total(categories)).toEqual({ spentMicros: 1_190_000, reservedMicros: 1_000_000 });
  expect(["video", "images", "audio"].map((id) => total(categories.filter((row) => row.category === id)))).toEqual([{ spentMicros: 40_000, reservedMicros: 0 }, { spentMicros: 400_000, reservedMicros: 1_000_000 }, { spentMicros: 750_000, reservedMicros: 0 }]);
  expect(filmC.headline).toMatchObject({ spentMicros: 0, reservedMicros: 100 });
  expect((await studioSpendPage(db, { accountId: ACCOUNT, productionId: "film-d" })).empty).toBe("Nothing spent yet.");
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
   await db.transaction(async (tx) => { tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: ids.map((productionId) => ({ productionId, createdAt: new Date(NOW).toISOString() })) }); });
   await expect(studioAccountSpend(db, ACCOUNT, NOW)).rejects.toThrow("studio production not found");
  }
  await db.transaction(async (tx) => { tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: ["film-a", "film-a"].map((productionId) => ({ productionId, createdAt: new Date(NOW).toISOString() })) }); });
  expect(await studioAccountSpend(db, ACCOUNT, NOW)).toMatchObject({ spentMicros: 1_000_000, reservedMicros: 0 });
 });

 test("activity prints every accounting basis and newest day first", async () => {
  const db = new MemoryStateDatabase();
  await fixture(db);
  const activity = await studioActivity(db, ADDRESS, { now: NOW, timeZone: "UTC" });
  expect(activity.runs).toEqual([
   { what: "Shot stills · Sources", who: "Synthetic media model on fal", when: "5 November", cost: "$0.75 reserved, may have reached the provider" },
   { what: "Shot stills · Sources", who: "Synthetic media model on fal", when: "4 November", cost: "$0.25 reserved" },
   { what: "Final voice · Narration", who: "Synthetic media model on fal", when: "3 November", cost: "$0.75, settled at the amount reserved" },
   { what: "Shot video from an approved still · Takes", who: "Synthetic media model on KIE", when: "2 November", cost: "$0.04, from the listed rate" },
   { what: "Shot stills · Sources", who: "Synthetic media model on fal", when: "1 November", cost: "$0.35" },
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
  expect((await studioSpendPage(db, ADDRESS)).byCategoryRoundingNote).toBe(note);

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
  expect((await studioSpendPage(db, ADDRESS)).byCategoryRoundingNote).toBeNull();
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
  expect((await studioSpendPage(db, ADDRESS)).byCategoryRoundingNote).toBeNull();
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
  await db.transaction(async (tx) => { tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() }] }); });
  await expect(studioAccountSpend(db, ACCOUNT, NOW)).rejects.toThrow("exceeds production total");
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

 test("account totals use one snapshot when an admission starts between its budget and ledger reads", async () => {
  const world = await admissionWorld();
  await world.db.transaction(async (tx) => {
   tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() }] });
  });
  const snapshot = new PausedSnapshot(world.db);
  const reading = studioAccountSpend(snapshot, ACCOUNT, NOW);
  await snapshot.reached.promise;
  const admission = world.admit();
  snapshot.proceed.resolve();
  const before = await reading;
  await admission;
  expect(before.reservedMicros).toBe(0);
  expect(before.byProvider).toEqual([]);
  const after = await studioAccountSpend(world.db, ACCOUNT, NOW);
  expect(after.reservedMicros).toBe(50_000);
  expect(after.byProvider).toMatchObject([{ reservedMicros: 50_000 }]);
 });

 test("an acknowledged held route without a verified failure is offered as unverified, and nothing else is", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  for (const route of UNVERIFIED_ROUTES) await addAcknowledgedHold(db, `hold-${route}`, "succeeded", heldResult(route));
  await addAcknowledgedHold(db, "hold-unrouted", "succeeded", { outcome: "held", reason: "route_unavailable", detail: "no route recorded" });
  await addAcknowledgedHold(db, "hold-running", "running", heldResult("C"));
  await addAcknowledgedHold(db, "hold-unchecked", "succeeded", heldResult("B"));
  const page = await studioSpendPage(db, ADDRESS, {
   providerFailure: async (_address, operationId) => {
    if (operationId === "hold-unchecked") throw new StateConflict("provider failure moved");
    return null;
   },
  });
  expect(page.toSettle.map((row) => row.operationId).sort()).toEqual(["hold-A", "hold-B", "hold-C", "hold-D", "hold-E"]);
  for (const row of page.toSettle) expect(row).toMatchObject({ why: "unverified", whyLine: UNVERIFIED_LINE });
  expect((await studioSpendPage(db, ADDRESS)).toSettle).toEqual([]);
 });

 for (const batch of [false, true]) test(`a verified speech receipt prevents ${batch ? "batch" : "single"} write-off and invalidates a signed act`, async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const lost = { outcome: "held", reason: "submission_unknown", route: "F", detail: UNSAVED_RESULT_DETAIL };
  await addAcknowledgedHold(db, "speech", "succeeded", lost, { provider: "elevenLabs", endpointId: "elevenlabs.tts", operationClass: "final-voice" });
  const path = hostedOperationPath(ACCOUNT, "speech");
  const quote = {
   provider: "elevenLabs", model: "fal-ai/flux/dev", endpointId: "elevenlabs.tts",
   quoteSource: "provider_facts" as const, quoteRef: "fixture", maximumMicros: 100_000,
   catalogRevision: "catalog-1", requestDigest: "request", transportDigest: "transport",
   settlementRate: { kind: "elevenlabs-characters" as const, amountMicros: 1000 },
  };
  await db.transaction(async (tx) => {
   const operation = await tx.get<ProviderOperation>(path);
   if (operation === null) throw new Error("missing operation");
   tx.set(path, { ...operation, ...quote, quoteDigest: studioQuoteDigest(quote) });
  });
  const actor = { kind: "person" as const, accountId: ACCOUNT };
  const act = batch ? { kind: "write_off_many" as const, productionId: ADDRESS.productionId, operationIds: ["speech"] } : { kind: "write_off" as const, operationId: "speech" };
  const options = { authority: personAccountAuthority, clock: () => NOW, providerFailure: async () => null };
  expect((await studioSpendPage(db, ADDRESS, options)).toSettle.map((row) => row.operationId)).toContain("speech");
  const prepared = await prepareOwnerAct(db, ACCOUNT, { actor, act }, options);
  const receipt = {
   format: "studio-synchronous-receipt-v1", accountId: ACCOUNT, productionId: ADDRESS.productionId,
   operationId: "speech", endpointId: "elevenlabs.tts", provider: "elevenLabs", credentialRevision: 1,
   dispatchNonce: "nonce-speech", providerJobId: "job-speech", httpStatus: 200, headers: { "character-cost": "1200" },
  };
  await expect(recordOwnerAct(db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: "passkey-ok" }, {
   ...options, verifier: {
    verify: async () => {
     await db.transaction(async (tx) => { tx.create(studioSynchronousReceiptPath(ACCOUNT, "speech"), receipt); });
     return { credentialId: "owner-key" };
    }
   },
  })).rejects.toMatchObject({ code: "moved" });
  await expect(prepareOwnerAct(db, ACCOUNT, { actor, act }, options)).rejects.toMatchObject({
   code: "invalid_payload", message: "a verified charge is recorded for this operation; settlement records it.",
  });
  expect((await studioSpendPage(db, ADDRESS, options)).toSettle.map((row) => row.operationId)).not.toContain("speech");
  expect((await db.get<Reservation>(reservationPath(ACCOUNT, "speech")))?.status).toBe("reserved");
 });

 test("an unsaved synchronous result names the loss and the amount; a pollable job cannot use that hold", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const lost = { outcome: "held", reason: "submission_unknown", route: "F", detail: UNSAVED_RESULT_DETAIL };
  await addAcknowledgedHold(db, "lost", "succeeded", lost, { endpointId: "fal.flux", operationClass: "shot-still" });
  await addAcknowledgedHold(db, "queued", "succeeded", lost, { endpointId: "fal.queue", operationClass: "still-edit", model: "fal-ai/flux-pro/kontext" });
  await addAcknowledgedHold(db, "in-flight", "running", lost, { endpointId: "fal.flux", operationClass: "shot-still" });
  const page = await studioSpendPage(db, ADDRESS, { providerFailure: async () => null });
  expect(page.headline.reservedMicros).toBe(300_000);
  expect(page.toSettle).toMatchObject([{
   operationId: "lost", why: "result_unsaved", reservedMicros: 100_000,
   whyLine: "The provider accepted this job, but its result was not saved. You can write it off at the full reserved amount.",
  }]);
 });

 test("the settle list and the unverified write-off predicate accept the same operations", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const cases: [string, Action["status"], Json][] = [
   ...UNVERIFIED_ROUTES.map((route): [string, Action["status"], Json] => [`hold-${route}`, "succeeded", heldResult(route)]),
   ["hold-unrouted", "succeeded", { outcome: "held", reason: "route_unavailable", detail: "no route recorded" }],
   ["hold-running", "running", heldResult("C")],
  ];
  for (const [id, status, result] of cases) await addAcknowledgedHold(db, id, status, result);
  const listed = (await studioSpendPage(db, ADDRESS, { providerFailure: async () => null })).toSettle.map((row) => row.operationId);
  const accepted: string[] = [];
  for (const [id] of cases) {
   const operation = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, id));
   const action = await db.get<Action>(hostedActionPath(ACCOUNT, `action-${id}`));
   if (operation !== null && unverifiedWriteOffHold(operation, action) !== null) accepted.push(id);
  }
  expect(listed.sort()).toEqual(accepted.sort());
  expect(accepted.sort()).toEqual(["hold-A", "hold-B", "hold-C", "hold-D", "hold-E"]);
 });

 test("Sand terminal, result-route and deadline holds reach the owner's write-off list", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  for (const route of ["A", "B", "C"] as const) await addAcknowledgedHold(db, `sand-${route}`, "succeeded", heldResult(route), { provider: "sand", model: "magi-2", endpointId: "sand.video" });
  const listed = await studioSpendPage(db, ADDRESS, { providerFailure: async () => null });
  expect(listed.toSettle.map((row) => row.operationId).sort()).toEqual(["sand-A", "sand-B", "sand-C"]);
  for (const route of ["A", "B", "C"] as const) {
   const operation = await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, `sand-${route}`));
   const action = await db.get<Action>(hostedActionPath(ACCOUNT, `action-sand-${route}`));
   expect(operation && unverifiedWriteOffHold(operation, action)).toMatchObject({ route });
  }
 });

 test("an Oxen acknowledged hold is offered only after the reconcile limit has passed since the hold was recorded", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  const heldAt = NOW;
  await addAcknowledgedHold(db, "hold-oxen", "succeeded", heldResult("A"), { provider: "oxen", model: "kling-video", endpointId: "oxen.video", finishedAtMs: heldAt });
  const providerFailure = async () => null;
  expect((await studioSpendPage(db, ADDRESS, { providerFailure, now: heldAt + STUDIO_POLL_UNUSABLE_LIMIT_MS - 1 })).toSettle).toEqual([]);
  expect((await studioSpendPage(db, ADDRESS, { providerFailure })).toSettle).toEqual([]);
  expect((await studioSpendPage(db, ADDRESS, { providerFailure, now: heldAt + STUDIO_POLL_UNUSABLE_LIMIT_MS })).toSettle).toMatchObject([{ operationId: "hold-oxen", why: "unverified", whyLine: UNVERIFIED_LINE }]);
 });

 test("an unknown Oxen row is held back until the reconcile limit has passed since the parent finished, then listed", async () => {
  const db = new MemoryStateDatabase();
  await seedBudget(db);
  await addUnknownOxenRow(db, "unknown-oxen", NOW);
  const providerFailure = async () => null;
  expect((await studioSpendPage(db, ADDRESS, { providerFailure, now: NOW + STUDIO_POLL_UNUSABLE_LIMIT_MS - 1 })).toSettle).toEqual([]);
  expect((await studioSpendPage(db, ADDRESS, { providerFailure })).toSettle).toEqual([]);
  expect((await studioSpendPage(db, ADDRESS, { providerFailure, now: NOW + STUDIO_POLL_UNUSABLE_LIMIT_MS })).toSettle).toMatchObject([{ operationId: "unknown-oxen", why: "submission_unknown", whyLine: "It may have reached the provider; nothing came back." }]);
 });
});

const UNVERIFIED_ROUTES = ["A", "B", "C", "D", "E"] as const;
const UNVERIFIED_LINE = "The provider has this job but did not confirm how it ended. You can write it off at the full reserved amount.";
const ROUTE_REASON = { A: "submission_unknown", B: "route_unavailable", C: "submission_unknown", D: "route_unavailable", E: "submission_unknown" } as const;

function heldResult(route: (typeof UNVERIFIED_ROUTES)[number]): Json {
 return { outcome: "held", reason: ROUTE_REASON[route], detail: `held on route ${route}`, route };
}

async function addAcknowledgedHold(db: StateDatabase, id: string, parentStatus: Action["status"], result: Json, options: { readonly provider?: string; readonly model?: string; readonly endpointId?: string; readonly operationClass?: OperationClass; readonly finishedAtMs?: number } = {}): Promise<void> {
 const actionId = `action-${id}`;
 const action: Action = {
  id: actionId, productionId: ADDRESS.productionId, kind: "studio.generate", paid: true,
  payload: { format: STUDIO_GENERATE_ACTION_FORMAT, logicalStepId: id, shotId: "shot-1", artifact: "shot-still" },
  fingerprint: "fixture", status: parentStatus, epoch: 0, owner: null, claimId: null, expiresAtMs: null,
  createdAtMs: NOW, updatedAtMs: options.finishedAtMs ?? NOW, result,
 };
 const accounting = { schema: 1 as const, basis: "pending" as const };
 const operation: ProviderOperation = {
  id, productionId: ADDRESS.productionId, parentActionId: actionId, logicalStepId: id, inputBindingDigest: "binding",
  provider: options.provider ?? "fal", model: options.model ?? "fal-ai/flux/dev", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote",
  maximumMicros: 100_000, state: "acknowledged", dispatchNonce: `nonce-${id}`, dispatchConsumed: true,
  providerJobId: `job-${id}`, acknowledgementDigest: `ack-${id}`, resultDigest: null, costEvidenceDigest: null,
  actualMicros: null, accounting, createdAtMs: NOW, ...(options.endpointId === undefined ? {} : { endpointId: options.endpointId }),
  ...(options.operationClass === undefined ? {} : { operationClass: options.operationClass, admissionOrdinal: 1 }),
 };
 const reservation: Reservation = { actionId: id, productionId: ADDRESS.productionId, maximumMicros: 100_000, status: "reserved", actualMicros: null, settlementEvidence: null, accounting };
 const entry: OperationLedgerEntry = { operationId: id, actionId, operationClass: options.operationClass ?? "shot-still", stationId: "sources", createdAtMs: NOW };
 await db.transaction(async (tx) => {
  const ledger = await appendOperationLedgerEntry(tx, ACCOUNT, ADDRESS.productionId, entry);
  const production = await tx.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
  if (production === null) throw new Error("fixture production budget missing");
  tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...production, reservedMicros: production.reservedMicros + 100_000 });
  tx.create(hostedActionPath(ACCOUNT, actionId), action);
  tx.create(hostedOperationPath(ACCOUNT, id), operation);
  tx.create(reservationPath(ACCOUNT, id), reservation);
  ledger.commit();
 });
}

async function addUnknownOxenRow(db: StateDatabase, id: string, finishedAtMs: number): Promise<void> {
 const actionId = `action-${id}`;
 const action: Action = {
  id: actionId, productionId: ADDRESS.productionId, kind: "studio.generate", paid: true,
  payload: { format: STUDIO_GENERATE_ACTION_FORMAT, logicalStepId: id, shotId: "shot-1", artifact: "shot-still" },
  fingerprint: "fixture", status: "succeeded", epoch: 0, owner: null, claimId: null, expiresAtMs: null,
  createdAtMs: NOW, updatedAtMs: finishedAtMs, result: { outcome: "held", reason: "route_unavailable", detail: "no job id was returned" },
 };
 const accounting = { schema: 1 as const, basis: "pending" as const };
 const operation: ProviderOperation = {
  id, productionId: ADDRESS.productionId, parentActionId: actionId, logicalStepId: id, inputBindingDigest: "binding",
  provider: "oxen", model: "kling-video", endpointId: "oxen.video", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote",
  maximumMicros: 100_000, state: "unknown", dispatchNonce: `nonce-${id}`, dispatchConsumed: true,
  providerJobId: null, acknowledgementDigest: null, resultDigest: null, costEvidenceDigest: null,
  actualMicros: null, accounting, createdAtMs: NOW,
 };
 const reservation: Reservation = { actionId: id, productionId: ADDRESS.productionId, maximumMicros: 100_000, status: "reserved", actualMicros: null, settlementEvidence: null, accounting };
 const entry: OperationLedgerEntry = { operationId: id, actionId, operationClass: "shot-still", stationId: "sources", createdAtMs: NOW };
 await db.transaction(async (tx) => {
  const ledger = await appendOperationLedgerEntry(tx, ACCOUNT, ADDRESS.productionId, entry);
  const production = await tx.get<Budget>(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
  if (production === null) throw new Error("fixture production budget missing");
  tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...production, reservedMicros: production.reservedMicros + 100_000 });
  tx.create(hostedActionPath(ACCOUNT, actionId), action);
  tx.create(hostedOperationPath(ACCOUNT, id), operation);
  tx.create(reservationPath(ACCOUNT, id), reservation);
  ledger.commit();
 });
}
