import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MODEL_CAPABILITIES, type CatalogEntry, type Fact, type ModelCapability } from "../../../core/src/provider-catalog-entry.ts";
import { selectProvider, type SelectionQuote } from "../../../core/src/provider-selection.ts";
import type { OperationClass } from "../../../core/src/operation-classes.ts";
import type { ModelRef } from "../../../core/src/provider-vocabulary.ts";
import { BudgetRepository, productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, ledgerAmounts, operationLedgerHeadPath, operationLedgerPagePath, readOperationLedger, type OperationLedgerEntry, type OperationLedgerHead, type OperationLedgerLayer, type OperationLedgerPage } from "../../src/hosted/operation-ledger.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationId, hostedOperationPath, operationTransportDigest, OperationRepository, type OperationAuthority, type OperationTransport } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, ProductionRepository, StateConflict, type Action, type Json, type Lease, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { admitStudioRequest, loadStudioAdmissionFacts, selectionDraftOver, studioReadmissionRemaining, StudioAdmissionHeld, type StudioAdmissionFacts } from "../../src/hosted/studio/admission.ts";
import { studioInterpretationAvailability, PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import { createHostedChangeInterpreter } from "../../src/hosted/studio/interpretation.ts";
import { readStudioHomeView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { personAccountAuthority, prepareOwnerAct, recordOwnerAct } from "../../src/hosted/studio/owner-acts.ts";
import { ensureStudioChecks, ensureStudioLibrary, isStudioChecks, isStudioLibrary, studioChecksAddress, studioLibraryAddress } from "../../src/hosted/studio/library.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { ADDRESS, NOW_MS, PERSON, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, newLog, providerPort, requestCounts, seed, storedOperations, testKeys } from "./fixtures/interpretation-harness.ts";
import { fundBudget } from "./funding.ts";

const ACCOUNT = "ledger-account";
const FILM = "film";
const STAGE = "sources";
const NOW = 1000;
const STUDIO: Json = { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null };
const TRANSPORT: OperationTransport = { endpointId: "fal.image", url: "https://example.invalid/image", method: "POST", bodyDigest: "body" };
const UNKNOWN = { unknown: true } as const;
const measured = (value: boolean): Fact<boolean> => ({ value, source: { kind: "measurement", observedAt: "2026-11-01T00:00:00Z" } });

function entryFor(model: ModelRef, capabilities: Partial<Record<ModelCapability, Fact<boolean>>>): CatalogEntry {
 return {
  schemaVersion: 1, ...model, name: model.model, identity: UNKNOWN, quoteRate: UNKNOWN, operationClasses: ["model-review"],
  capabilities: Object.fromEntries(MODEL_CAPABILITIES.map((name) => [name, capabilities[name] ?? UNKNOWN])) as CatalogEntry["capabilities"],
  limits: { durationSeconds: UNKNOWN, aspectRatios: UNKNOWN, resolutions: UNKNOWN, inputBytes: UNKNOWN, promptChars: UNKNOWN },
  outputHosts: UNKNOWN, rate: { requestsPerMinute: UNKNOWN, concurrentJobs: UNKNOWN }, region: UNKNOWN,
  licence: { commercialUse: UNKNOWN }, deprecation: UNKNOWN, listPrice: UNKNOWN, revision: `sha256:${"0".repeat(64)}`,
 };
}
function catalogOf(entries: readonly CatalogEntry[]): ProviderCatalog {
 return { revision: "test", entries, entry: (provider, model) => entries.find((entry) => entry.provider === provider && entry.model === model), forClass: (operationClass) => entries.filter((entry) => entry.operationClasses.includes(operationClass)) };
}
const FULL = { availableMicroUsd: 100, breached: false };

function selection(stationPresent: boolean, stationAvailable: number) {
 const bad = { provider: "openai", model: "without-structure" };
 const good = { provider: "gemini", model: "structured-video" };
 const entries = [entryFor(bad, { structuredOutput: measured(false), readsVideo: measured(true) }), entryFor(good, { structuredOutput: measured(true), readsVideo: measured(true) })];
 const catalog = catalogOf(entries);
 const facts: StudioAdmissionFacts = { accountId: ACCOUNT, productionId: FILM, operationClass: "model-review", stationId: STAGE, catalog, nowDate: "2026-11-12", cap: { kind: "set", maxOperationMicroUsd: 100 }, credentials: new Map([["openai", { revision: 1, state: "active" }], ["gemini", { revision: 1, state: "active" }]]), budgets: { production: FULL, ...(stationPresent ? { station: { availableMicroUsd: stationAvailable, breached: false } } : {}) } };
 const record = { schemaVersion: 1 as const, scope: { kind: "class" as const, operationClass: "model-review" as const }, rules: { permitted: [bad, good], mode: "cheapest_eligible" as const, fallback: false, estimates: false } };
 const plan = selectionDraftOver({ accountId: ACCOUNT, operationClass: "model-review", facts, requirements: { generatorProhibited: false, capabilities: ["readsVideo"], limits: {}, commercialUse: false }, routing: () => ({ classRecord: { record, revision: 1, digest: "routing" }, shotRecord: null }) });
 if (plan.status !== "ready") throw new Error("selection held");
 const quote = (model: ModelRef, maximumMicroUsd: number): SelectionQuote => ({ ...model, ref: model.model, accountId: ACCOUNT, maximumMicroUsd, source: "provider_facts", current: true });
 return { plan, bad, good, quotes: [quote(bad, 1), quote(good, 50)] };
}

interface Harness {
 db: StateDatabase;
 budget: BudgetRepository;
 operations: OperationRepository;
 leases: Lease[];
 productionId: string;
 state: Json;
 setCost(micros: number, basis?: "metered_list_price" | "provider_billed"): void;
}
async function harness(options: { db?: StateDatabase; productionId?: string; state?: Json; productionLimit?: number | null; stationLimit?: number | null; count?: number; station?: string | null; operationClass?: string; quotedClass?: OperationClass; scope?: OperationLedgerLayer } = {}): Promise<Harness> {
 const db = options.db ?? new MemoryStateDatabase();
 const productionId = options.productionId ?? FILM;
 const state = options.state ?? STUDIO;
 const budget = new BudgetRepository(db, ACCOUNT);
 if (productionId === studioLibraryAddress(ACCOUNT).productionId) await ensureStudioLibrary(db, ACCOUNT);
 else if (productionId === studioChecksAddress(ACCOUNT).productionId) await ensureStudioChecks(db, ACCOUNT);
 else await new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).create(productionId, state);
 if (productionId !== studioLibraryAddress(ACCOUNT).productionId && productionId !== studioChecksAddress(ACCOUNT).productionId && options.productionLimit !== null) await budget.createProductionBudget(productionId, options.productionLimit ?? 1000);
 if (options.stationLimit !== null && options.stationLimit !== undefined) await budget.createStationBudget(productionId, STAGE, options.stationLimit);
 const spendBudgetId = productionId === studioLibraryAddress(ACCOUNT).productionId || options.operationClass === "gate-instrument"
  ? undefined : await fundBudget(db, { accountId: ACCOUNT, productionId });
 const leases: Lease[] = [];
 await db.transaction(async (tx) => {
  for (let n = 0; n < (options.count ?? 1); n++) {
   const id = `action-${n}`;
   const lease: Lease = { actionId: id, productionId, owner: "worker", claimId: `claim-${n}`, epoch: 1, expiresAtMs: 10_000 };
   const action: Action = { id, productionId, kind: "studio.generate", paid: false, payload: { operationClass: options.operationClass ?? "shot-still", stationId: options.station ?? null }, fingerprint: id, status: "running", epoch: 1, owner: lease.owner, claimId: lease.claimId, expiresAtMs: lease.expiresAtMs, createdAtMs: NOW, updatedAtMs: NOW, result: null, ...(spendBudgetId === undefined ? {} : { spendBudgetId }) };
   tx.create(hostedActionPath(ACCOUNT, id), action);
   tx.create(hostedActionOperationIndexPath(ACCOUNT, id), emptyActionOperationIndex(productionId, id));
   leases.push(lease);
  }
 });
 let cost = 30;
 let basis: "metered_list_price" | "provider_billed" = "metered_list_price";
 const authority: OperationAuthority = {
  quote: async () => ({ provider: "fal", model: "test", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50, transportDigest: operationTransportDigest(TRANSPORT), ...(options.quotedClass === undefined ? {} : { operationClass: options.quotedClass }), ...(options.scope === undefined ? {} : { scope: options.scope }), ...(options.station === null ? {} : { stationId: options.station ?? STAGE }) }),
  dispatch: async () => { },
  cost: async (_tx, _operation, evidenceDigest) => ({ basis, micros: cost, evidenceDigest }),
 };
 return { db, budget, productionId, state, leases, operations: new OperationRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority }), setCost(micros, nextBasis = "metered_list_price") { cost = micros; basis = nextBasis; } };
}
function begin(h: Harness, n: number) {
 return h.operations.beginOperation({ productionId: h.productionId, expectedRevision: 0, lease: h.leases[n]!, logicalStepId: `step-${n}`, inputBindingDigest: `binding-${n}` });
}
async function settle(h: Harness, n: number, id: string) {
 const permit = await h.operations.authorizeDispatch({ operationId: id, productionId: h.productionId, expectedRevision: 0, lease: h.leases[n]! });
 await h.operations.consumeDispatch({ permit, productionId: h.productionId, expectedRevision: 0, lease: h.leases[n]!, transport: TRANSPORT });
 await h.operations.recordResultAndAccount(permit, "result", "evidence");
 return permit;
}

/** An optimistic adapter over the memory store, with a barrier that forces two reads of the same head. */
class RetryingMemory implements StateDatabase {
 readonly inner = new MemoryStateDatabase();
 enabled = false;
 attempts = 0;
 retries = 0;
 readonly conflictedPaths: string[] = [];
 private atHead = 0;
 private readonly barrier = Promise.withResolvers<void>();
 get<T>(path: string): Promise<T | null> { return this.inner.get(path); }
 listActions(accountKey: string, productionId?: string): Promise<Action[]> { return this.inner.listActions(accountKey, productionId); }
 async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  if (!this.enabled) return this.inner.transaction(body);
  for (; ;) {
   this.attempts++;
   const reads = new Map<string, unknown>();
   const writes: { kind: "create" | "set" | "delete"; path: string; value?: unknown }[] = [];
   const tx: StateTransaction = {
    get: async <V>(path: string): Promise<V | null> => {
     if (writes.length) throw new Error("read after write");
     if (!reads.has(path)) reads.set(path, await this.inner.get(path));
     const value = reads.get(path) as V | null;
     if (path === operationLedgerHeadPath(ACCOUNT, FILM) && this.atHead < 2) {
      this.atHead++;
      if (this.atHead === 2) this.barrier.resolve();
      await this.barrier.promise;
     }
     return structuredClone(value);
    },
    create: (path, value) => { writes.push({ kind: "create", path, value }); },
    set: (path, value) => { writes.push({ kind: "set", path, value }); },
    delete: (path) => { writes.push({ kind: "delete", path }); },
   };
   const result = await body(tx);
   const committed = await this.inner.transaction(async (real) => {
    let matches = true;
    for (const [path, value] of reads) {
     if (JSON.stringify(await real.get(path)) !== JSON.stringify(value)) {
      matches = false;
      this.conflictedPaths.push(path);
     }
    }
    if (!matches) return false;
    for (const write of writes) {
     if (write.kind === "create") real.create(write.path, write.value);
     else if (write.kind === "set") real.set(write.path, write.value);
     else real.delete(write.path);
    }
    return true;
   });
   if (committed) return result;
   this.retries++;
  }
 }
}

describe("studio admission and lasting operation ledger", () => {
 test("archived production permits operation replay but refuses new admissions and re-admissions", async () => {
  const h = await harness({ count: 2 });
  const first = await begin(h, 0);
  await settle(h, 0, first.operation.id);
  await h.db.transaction(async (tx) => {
   tx.set(studioArchivedPath(ACCOUNT), {
    format: STUDIO_ARCHIVED_FORMAT, productions: [{
     productionId: FILM, archivedAt: "2026-11-18T00:00:00.000Z", archivedBy: { kind: "person", accountId: ACCOUNT },
    }]
   });
  });
  const budget = await h.budget.getProductionBudget(FILM);
  const ledger = await readOperationLedger(h.db, ACCOUNT, FILM);
  const replay = await begin(h, 0);
  expect(replay.disposition).toBe("reuse");
  expect(replay.operation.id).toBe(first.operation.id);
  await expect(h.operations.authorizeDispatch({ productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, operationId: first.operation.id })).rejects.toThrow("production_archived");
  await expect(begin(h, 1)).rejects.toThrow("production archived");
  await expect(h.operations.beginOperation({
   productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, logicalStepId: "step-0", inputBindingDigest: "changed-binding",
  })).rejects.toThrow("production archived");
  expect(await h.budget.getProductionBudget(FILM)).toEqual(budget);
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual(ledger);
  expect(await h.budget.getReservation(hostedOperationId(FILM, "step-1", 0))).toBeNull();
 });

 test("archived replay requires the exact still-live claim and a settled operation", async () => {
  const h = await harness({ count: 2 });
  const settled = await begin(h, 0);
  await settle(h, 0, settled.operation.id);
  const pending = await begin(h, 1);
  await h.db.transaction(async (tx) => {
   tx.set(studioArchivedPath(ACCOUNT), {
    format: STUDIO_ARCHIVED_FORMAT, productions: [{
     productionId: FILM, archivedAt: "2026-11-18T00:00:00.000Z", archivedBy: { kind: "person", accountId: ACCOUNT },
    }]
   });
  });
  const budget = await h.budget.getProductionBudget(FILM);
  const ledger = await readOperationLedger(h.db, ACCOUNT, FILM);
  await expect(begin(h, 1)).rejects.toThrow("production archived");
  await expect(h.operations.beginOperation({ productionId: FILM, expectedRevision: 0, lease: { ...h.leases[0]!, claimId: "stale" }, logicalStepId: "step-0", inputBindingDigest: "binding-0" })).rejects.toThrow("production archived");
  expect(await h.budget.getReservation(pending.operation.id)).toMatchObject({ status: "reserved" });
  expect(await h.budget.getProductionBudget(FILM)).toEqual(budget);
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual(ledger);
 });

 test("legacy archive arriving after preflight still permits only the recorded settled replay", async () => {
  const h = await harness();
  const first = await begin(h, 0);
  await settle(h, 0, first.operation.id);
  const before = await h.budget.getProductionBudget(FILM);
  let quotes = 0, dispatches = 0;
  const authority: OperationAuthority = {
   prepare: async () => {
    await h.db.transaction(async (tx) => {
     tx.set(studioArchivedPath(ACCOUNT), {
      format: STUDIO_ARCHIVED_FORMAT, productions: [{
       productionId: FILM, archivedAt: "2026-11-18T00:00:00.000Z", archivedBy: { kind: "person", accountId: ACCOUNT },
      }]
     });
    });
   },
   quote: async () => { quotes++; throw new Error("unexpected quote"); },
   dispatch: async () => { dispatches++; },
   cost: async () => { throw new Error("unexpected cost"); },
  };
  const operations = new OperationRepository(h.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority });
  const result = await operations.beginOperation({ productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, logicalStepId: "step-0", inputBindingDigest: "binding-0" });
  expect(result.disposition).toBe("reuse");
  expect(result.operation.id).toBe(first.operation.id);
  expect(quotes).toBe(0);
  expect(dispatches).toBe(0);
  expect(await h.budget.getProductionBudget(FILM)).toEqual(before);
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toHaveLength(1);
 });

 test("a modern archive and subsequent pause never replay a pre-hold operation", async () => {
  const h = await harness();
  const first = await begin(h, 0);
  await settle(h, 0, first.operation.id);
  const address = { accountId: ACCOUNT, productionId: FILM };
  const holdId = "11111111-1111-4111-8111-111111111111";
  const person = { kind: "person" as const, accountId: ACCOUNT };
  const archivedAt = "2026-11-18T00:00:00.000Z";
  await h.db.transaction(async (tx) => {
   tx.set(studioResumeHoldPath(address), { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt, archivedBy: person, source: { kind: "archive_act", id: "archive" }, state: "held" });
   tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: FILM, holdId, archivedAt, archivedBy: person }] });
  });
  const budget = await h.budget.getProductionBudget(FILM);
  const ledger = await readOperationLedger(h.db, ACCOUNT, FILM);
  await expect(begin(h, 0)).rejects.toThrow("production_archived");
  await h.db.transaction(async (tx) => { tx.set(studioArchivedPath(ACCOUNT), { format: STUDIO_ARCHIVED_FORMAT, productions: [] }); });
  await expect(begin(h, 0)).rejects.toThrow("production_paused");
  expect(await h.budget.getProductionBudget(FILM)).toEqual(budget);
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual(ledger);
 });
 test("candidate preparation binds the created operation id and concurrent loser cannot dispatch", async () => {
  const h = await harness({ count: 2, operationClass: "model-review" });
  const models: ModelRef[] = [{ provider: "gemini", model: "first" }, { provider: "gemini", model: "second" }];
  const catalog = catalogOf(models.map((model) => entryFor(model, { structuredOutput: measured(true), readsVideo: measured(true) })));
  const facts: StudioAdmissionFacts = { accountId: ACCOUNT, productionId: FILM, operationClass: "model-review", stationId: STAGE, catalog, nowDate: "2026-11-12", cap: { kind: "set", maxOperationMicroUsd: 100 }, credentials: new Map([["gemini", { revision: 1, state: "active" }]]), budgets: { production: FULL, station: FULL } };
  const record = { schemaVersion: 1 as const, scope: { kind: "class" as const, operationClass: "model-review" as const }, rules: { permitted: models, mode: "cheapest_eligible" as const, fallback: false, estimates: false } };
  const plan = selectionDraftOver({ accountId: ACCOUNT, operationClass: "model-review", facts, requirements: { generatorProhibited: false, capabilities: ["readsVideo"], limits: {}, commercialUse: false }, routing: () => ({ classRecord: { record, revision: 1, digest: "routing" }, shotRecord: null }) });
  if (plan.status !== "ready") throw new Error("selection held");
  const seen: string[] = [];
  const step = "same-step";
  const prepare = (actionId: string, expectedOrdinal = 0, db = h.db) => admitStudioRequest({
   db, address: { accountId: ACCOUNT, productionId: FILM }, actionId, operationClass: "model-review" as const,
   payload: {}, facts, plan, fence: { artifacts: "fence", reviewSequence: null }, logicalStepId: step, expectedOrdinal, clock: () => NOW,
   requestShape: null,
   requestFor: (candidate: ModelRef) => candidate,
   prepare: async (_request, operationId) => {
    seen.push(operationId);
    const body = JSON.stringify({ target_directory: `studio-op/${operationId}` });
    return { operationClass: "model-review" as const, transport: { ...TRANSPORT, bodyDigest: createHash("sha256").update(body).digest("hex") }, handle: body };
   },
   quote: async ({ candidate }) => ({ ...candidate, ref: candidate.model, accountId: ACCOUNT, maximumMicroUsd: candidate.model === "first" ? 10 : 20, source: "provider_facts" as const, current: true }),
  });
  const [one, two] = await Promise.all([prepare("action-0"), prepare("action-1")]);
  const authority: OperationAuthority = { quote: async () => one.quote, dispatch: async () => { }, cost: async () => { throw new Error("not settling"); } };
  const operations = new OperationRepository(h.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority });
  const beginRequest = (n: number, prepared: typeof one) => ({ productionId: FILM, expectedRevision: 0, lease: h.leases[n]!, logicalStepId: step, inputBindingDigest: prepared.requestDigest });
  const outcomes = await Promise.allSettled([operations.beginOperation(beginRequest(0, one)), operations.beginOperation(beginRequest(1, two))]);
  const winner = outcomes.find((outcome) => outcome.status === "fulfilled");
  const loser = outcomes.find((outcome) => outcome.status === "rejected");
  if (!winner || winner.status !== "fulfilled" || !loser || loser.status !== "rejected") throw new Error("expected one admitted operation");
  const id = hostedOperationId(FILM, step, 0);
  expect(winner.value.operation.id).toBe(id);
  expect(seen).toEqual([id, id, id, id]);
  expect(one.chosen.model).toBe("first");
  const permit = await operations.authorizeDispatch({ operationId: id, productionId: FILM, expectedRevision: 0, lease: h.leases[winner.value.operation.parentActionId === "action-0" ? 0 : 1]! });
  const lease = h.leases[winner.value.operation.parentActionId === "action-0" ? 0 : 1]!;
  await expect(operations.consumeDispatch({ permit, productionId: FILM, expectedRevision: 0, lease, transport: { ...one.transport, bodyDigest: "tampered" } })).rejects.toThrow("transport binding conflict");
  await operations.consumeDispatch({ permit, productionId: FILM, expectedRevision: 0, lease, transport: one.transport });
  expect(JSON.parse(String(one.handle))).toEqual({ target_directory: `studio-op/${id}` });
  expect((await readOperationLedger(h.db, ACCOUNT, FILM))).toHaveLength(1);
  const again = await harness({ operationClass: "model-review" });
  let preparedAgain = await prepare("action-0", 0, again.db);
  const retryAuthority: OperationAuthority = { quote: async () => preparedAgain.quote, dispatch: async () => { }, cost: async () => { throw new Error("not settling"); } };
  const retryOps = new OperationRepository(again.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority: retryAuthority });
  const retryInput = { productionId: FILM, expectedRevision: 0, lease: again.leases[0]!, logicalStepId: step, inputBindingDigest: preparedAgain.requestDigest };
  const original = await retryOps.beginOperation(retryInput);
  await retryOps.cancelReservedOperation(original.operation.id, { reason: "catalog_changed" });
  preparedAgain = await prepare("action-0", 1, again.db);
  const readmitted = await retryOps.beginOperation({ ...retryInput, inputBindingDigest: preparedAgain.requestDigest });
  const nextId = hostedOperationId(FILM, step, 1);
  expect(readmitted.operation.id).toBe(nextId);
  expect(JSON.parse(String(preparedAgain.handle))).toEqual({ target_directory: `studio-op/${nextId}` });
 });

 test("all unavailable preparations stop beginOperation before quoting, reservation or dispatch", async () => {
  const h = await harness({ operationClass: "model-review" });
  const models: ModelRef[] = [{ provider: "gemini", model: "first" }, { provider: "gemini", model: "second" }];
  const catalog = catalogOf(models.map((model) => entryFor(model, { structuredOutput: measured(true) })));
  const facts: StudioAdmissionFacts = { accountId: ACCOUNT, productionId: FILM, operationClass: "model-review", stationId: STAGE, catalog, nowDate: "2026-11-12", cap: { kind: "set", maxOperationMicroUsd: 100 }, credentials: new Map([["gemini", { revision: 1, state: "active" }]]), budgets: { production: FULL } };
  const record = { schemaVersion: 1 as const, scope: { kind: "class" as const, operationClass: "model-review" as const }, rules: { permitted: models, mode: "cheapest_eligible" as const, fallback: false, estimates: false } };
  const plan = selectionDraftOver({ accountId: ACCOUNT, operationClass: "model-review", facts, requirements: { generatorProhibited: false, capabilities: [], limits: {}, commercialUse: false }, routing: () => ({ classRecord: { record, revision: 1, digest: "routing" }, shotRecord: null }) });
  const attempted: string[] = [];
  let quotes = 0;
  let dispatches = 0;
  const authority: OperationAuthority = {
   prepare: async () => admitStudioRequest({
    db: h.db, address: { accountId: ACCOUNT, productionId: FILM }, actionId: "action-0", operationClass: "model-review",
    payload: {}, facts, plan, fence: { artifacts: "fence", reviewSequence: null }, logicalStepId: "step", expectedOrdinal: 0, clock: () => NOW,
    requestShape: null, requestFor: (candidate: ModelRef) => candidate,
    prepare: async (candidate) => {
     attempted.push(candidate.model);
     throw new StudioAdmissionHeld("route_unavailable", `result route unavailable for ${candidate.model}`);
    },
    quote: async () => { quotes++; throw new Error("unavailable routes cannot be quoted"); },
   }),
   quote: async () => { throw new Error("a held admission cannot reserve"); },
   dispatch: async () => { dispatches++; },
   cost: async () => { throw new Error("a held admission cannot settle"); },
  };
  const operations = new OperationRepository(h.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0, authority });
  let held: unknown;
  try {
   await operations.beginOperation({ productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, logicalStepId: "step", inputBindingDigest: "binding" });
  } catch (error) { held = error; }
  expect(held).toBeInstanceOf(StudioAdmissionHeld);
  expect(held).toMatchObject({ reason: "route_unavailable" });
  expect((held as StudioAdmissionHeld).detail).toContain("gemini/first: route_unavailable: result route unavailable for first");
  expect((held as StudioAdmissionHeld).detail).toContain("gemini/second: route_unavailable: result route unavailable for second");
  expect(attempted).toEqual(["first", "second"]);
  expect(quotes).toBe(0);
  expect(dispatches).toBe(0);
  const id = hostedOperationId(FILM, "step", 0);
  expect(await h.db.get(hostedOperationPath(ACCOUNT, id))).toBeNull();
  expect(await h.db.get(reservationPath(ACCOUNT, id))).toBeNull();
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual([]);
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
 });

 test("class capabilities are merged before unpriced and priced selection; stage limits only tighten it", () => {
  const noStage = selection(false, 0);
  expect(noStage.plan.status).toBe("ready");
  if (noStage.plan.status !== "ready") throw new Error("selection held");
  expect(noStage.plan.draft.input.requirements.capabilities).toEqual(["structuredOutput", "readsVideo"]);
  const unpriced = selectProvider({ ...noStage.plan.draft.input, quotes: [] });
  if (unpriced.status === "refused") throw new Error(unpriced.detail);
  expect(unpriced.considered.find((row) => row.model === noStage.bad.model)?.excluded?.code).toBe("capability_missing");
  expect(unpriced.considered.find((row) => row.model === noStage.good.model)?.excluded?.code).toBe("no_quote");
  const priced = selectProvider({ ...noStage.plan.draft.input, quotes: noStage.quotes });
  if (priced.status !== "selected") throw new Error(`selection ${priced.status}`);
  expect(priced.chosen.model).toBe(noStage.good.model);
  for (const scope of ["production", "station"] as const) {
   const budget = { kind: "consulted" as const, production: FULL, [scope]: { availableMicroUsd: 49, breached: false } };
   const underLimit = selectProvider({ ...noStage.plan.draft.input, budgets: budget, quotes: noStage.quotes });
   if (underLimit.status === "refused") throw new Error(underLimit.detail);
   const exclusion = underLimit.considered.find((row) => row.model === noStage.good.model)?.excluded;
   expect(exclusion?.code).toBe("budget_exceeded");
   expect(exclusion?.detail).toContain(scope);
  }
  const limited = selection(true, 49);
  if (limited.plan.status !== "ready") throw new Error("selection held");
  const blocked = selectProvider({ ...limited.plan.draft.input, quotes: limited.quotes });
  if (blocked.status === "refused") throw new Error(blocked.detail);
  expect(blocked.considered.find((row) => row.model === limited.good.model)?.excluded?.code).toBe("budget_exceeded");
 });

 test("without a stage budget reservation and settlement draw only the production budget", async () => {
  const h = await harness({ stationLimit: null });
  const facts = await loadStudioAdmissionFacts(h.db, { accountId: ACCOUNT, productionId: FILM }, "shot-still", () => NOW, catalogOf([]));
  expect(facts.budgets.station).toBeUndefined();
  const { operation } = await begin(h, 0);
  const reservation = await h.budget.getReservation(operation.id);
  expect(operation.stationId).toBe(STAGE);
  expect(reservation?.stationId).toBeUndefined();
  expect(ledgerAmounts(reservation!)).toEqual({ spentMicros: 0, reservedMicros: 50 });
  await settle(h, 0, operation.id);
  expect(ledgerAmounts((await h.budget.getReservation(operation.id))!)).toEqual({ spentMicros: 30, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 30, reservedMicros: 0 });
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 30, reservedMicros: 0 });
  expect(await h.budget.getStationBudget(FILM, STAGE)).toBeNull();
 });

 test("a stage budget adopts earlier spend and open reservations, then tracks their settlement", async () => {
  const h = await harness({ stationLimit: null, count: 2 });
  const first = await begin(h, 0);
  const second = await begin(h, 1);
  await settle(h, 0, first.operation.id);
  const actor = { kind: "person", accountId: ACCOUNT } as const;
  const act = (limitMicros: number) => ({ kind: "set_limit", targets: [{ target: { kind: "station", productionId: FILM, stationId: STAGE }, limitMicros }] });
  const options = { authority: personAccountAuthority, clock: () => NOW };
  await expect(prepareOwnerAct(h.db, ACCOUNT, { actor, act: act(79) }, options)).rejects.toMatchObject({ code: "below_committed" });
  const prepared = await prepareOwnerAct(h.db, ACCOUNT, { actor, act: act(80) }, options);
  await recordOwnerAct(h.db, ACCOUNT, { actor, challengeId: prepared.challengeId, response: null }, { ...options, verifier: { verify: async () => ({ credentialId: "key" }) } });
  expect(await h.budget.getStationBudget(FILM, STAGE)).toMatchObject({ limitMicros: 80, spentMicros: 30, reservedMicros: 50 });
  expect((await h.budget.getReservation(second.operation.id))?.stationId).toBe(STAGE);
  await settle(h, 1, second.operation.id);
  expect(await h.budget.getStationBudget(FILM, STAGE)).toMatchObject({ spentMicros: 60, reservedMicros: 0 });
 });

 test("a stage with more than 400 open reservations refuses a new budget before writing", async () => {
  const h = await harness({ stationLimit: null });
  for (let n = 0; n < 401; n++) {
   const id = `open-${n}`;
   await h.db.transaction(async (tx) => {
    const append = await appendOperationLedgerEntry(tx, ACCOUNT, FILM, { operationId: id, actionId: "old-action", operationClass: "shot-still", stationId: STAGE, createdAtMs: n });
    tx.create(reservationPath(ACCOUNT, id), { actionId: id, productionId: FILM, maximumMicros: 1, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" } });
    append.commit();
   });
  }
  await expect(prepareOwnerAct(h.db, ACCOUNT, { actor: { kind: "person", accountId: ACCOUNT }, act: { kind: "set_limit", targets: [{ target: { kind: "station", productionId: FILM, stationId: STAGE }, limitMicros: 1000 }] } }, { authority: personAccountAuthority, clock: () => NOW })).rejects.toMatchObject({ code: "too_many_runs", message: "too many runs are in progress on this stage to add a budget now" });
  expect(await h.budget.getStationBudget(FILM, STAGE)).toBeNull();
 });

 test("a stage limit created after preparation is enforced in the reservation transaction", async () => {
  const h = await harness({ stationLimit: null });
  const facts = await loadStudioAdmissionFacts(h.db, { accountId: ACCOUNT, productionId: FILM }, "shot-still", () => NOW, catalogOf([]));
  expect(facts.budgets.station).toBeUndefined();
  await h.budget.createStationBudget(FILM, STAGE, 49);
  await expect(begin(h, 0)).rejects.toThrow("station budget cap exceeded");
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual([]);
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
 });

 test("a stage budget is enforced and its spend equals the ledger, including provisional replacement", async () => {
  const h = await harness({ stationLimit: 100, count: 2 });
  const first = await begin(h, 0);
  const second = await begin(h, 1);
  const permit = await settle(h, 0, first.operation.id);
  let rows = await Promise.all((await readOperationLedger(h.db, ACCOUNT, FILM)).map(async (entry) => ledgerAmounts((await h.budget.getReservation(entry.operationId))!)));
  expect(rows.reduce((sum, row) => sum + row.spentMicros, 0)).toBe(30);
  expect(rows.reduce((sum, row) => sum + row.reservedMicros, 0)).toBe(50);
  expect(await h.budget.getStationBudget(FILM, STAGE)).toMatchObject({ spentMicros: 30, reservedMicros: 50 });
  h.setCost(42, "provider_billed");
  await h.operations.recordResultAndAccount(permit, "result", "final-evidence");
  rows = await Promise.all((await readOperationLedger(h.db, ACCOUNT, FILM)).map(async (entry) => ledgerAmounts((await h.budget.getReservation(entry.operationId))!)));
  expect(rows.reduce((sum, row) => sum + row.spentMicros, 0)).toBe(42);
  expect(await h.budget.getStationBudget(FILM, STAGE)).toMatchObject({ spentMicros: 42, reservedMicros: 50 });
  expect((await h.budget.getReservation(second.operation.id))?.stationId).toBe(STAGE);
  const narrow = await harness({ stationLimit: 49 });
  await expect(begin(narrow, 0)).rejects.toThrow("station budget cap exceeded");
  expect(await readOperationLedger(narrow.db, ACCOUNT, FILM)).toEqual([]);
 });

 test("an unknown submission remains reserved until an owner write-off counts the maximum once", async () => {
  const h = await harness({ stationLimit: 100 });
  const { operation } = await begin(h, 0);
  const permit = await h.operations.authorizeDispatch({ operationId: operation.id, productionId: FILM, expectedRevision: 0, lease: h.leases[0]! });
  await h.operations.consumeDispatch({ permit, productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, transport: TRANSPORT });
  await h.operations.markUnknown(permit);
  expect(ledgerAmounts((await h.budget.getReservation(operation.id))!)).toEqual({ spentMicros: 0, reservedMicros: 50 });
  await h.operations.writeOffOperation({ operationId: operation.id, evidenceDigest: "owner", states: ["unknown"] });
  expect(ledgerAmounts((await h.budget.getReservation(operation.id))!)).toEqual({ spentMicros: 50, reservedMicros: 0 });
  expect(await h.budget.getStationBudget(FILM, STAGE)).toMatchObject({ spentMicros: 50, reservedMicros: 0 });
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toHaveLength(1);
 });

 test("a catalog re-admission counts an earlier paid attempt against the original request ceiling", async () => {
  const h = await harness();
  const first = await begin(h, 0);
  await settle(h, 0, first.operation.id);
  const second = await h.operations.beginOperation({ productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, logicalStepId: "second-attempt", inputBindingDigest: "second-binding" });
  await h.operations.cancelReservedOperation(second.operation.id, { reason: "catalog_changed" });
  const bound = { ceilingMicros: 65, operationIds: [first.operation.id, second.operation.id] };
  expect(await studioReadmissionRemaining(h.db, { accountId: ACCOUNT, productionId: FILM }, "action-0", bound)).toBe(35);
  const choice = selection(false, 0);
  if (choice.plan.status !== "ready" || choice.plan.draft.input.catalog.kind !== "consulted") throw new Error("selection held");
  const nextCatalog = { ...choice.plan.draft.input.catalog, revision: "new-catalog-revision" };
  const nextPlan = { ...choice.plan, draft: { ...choice.plan.draft, input: { ...choice.plan.draft.input, catalog: nextCatalog } } };
  const candidate = {
   db: h.db, address: { accountId: ACCOUNT, productionId: FILM }, actionId: "action-0", operationClass: "model-review" as const,
   payload: {}, facts: { accountId: ACCOUNT, productionId: FILM, operationClass: "model-review" as const, stationId: STAGE, catalog: { ...catalogOf([]), revision: nextCatalog.revision }, nowDate: "2026-11-12", cap: { kind: "set" as const, maxOperationMicroUsd: 100 }, credentials: new Map([["gemini", { revision: 1, state: "active" }]]), budgets: { production: FULL, station: FULL } },
   plan: nextPlan, fence: { artifacts: "fence", reviewSequence: null }, logicalStepId: "third-attempt", expectedOrdinal: 0,
   readmissionBound: bound, clock: () => NOW,
   requestShape: null,
   requestFor: (model: ModelRef) => ({ model: model.model }),
   prepare: async () => ({ operationClass: "model-review" as const, transport: TRANSPORT, handle: null }),
  };
  let wrongClassQuotes = 0;
  await expect(admitStudioRequest({ ...candidate, prepare: async () => ({ operationClass: "shot-video", transport: TRANSPORT, handle: null }), quote: async () => { wrongClassQuotes++; return null; } })).rejects.toThrow("prepared class shot-video does not match model-review");
  expect(wrongClassQuotes).toBe(0);
  await expect(admitStudioRequest({ ...candidate, quote: async ({ candidate: model }) => ({ ...model, ref: "new-quote", accountId: ACCOUNT, maximumMicroUsd: 50, source: "provider_facts", current: true }) })).rejects.toThrow("over_operation_cap");
  const admitted = await admitStudioRequest({ ...candidate, quote: async ({ candidate: model }) => ({ ...model, ref: "new-quote", accountId: ACCOUNT, maximumMicroUsd: 35, source: "provider_facts", current: true }) });
  expect(admitted.quote.maximumMicros).toBe(35);
  expect(admitted.quote.catalogRevision).toBe("new-catalog-revision");
  expect(admitted.quote.operationClass).toBe("model-review");
  h.setCost(42, "provider_billed");
  const permit = { operationId: first.operation.id, nonce: (await h.operations.getOperation(first.operation.id))!.dispatchNonce! };
  await h.operations.recordResultAndAccount(permit, "result", "revised-evidence");
  expect(await studioReadmissionRemaining(h.db, { accountId: ACCOUNT, productionId: FILM }, "action-0", bound)).toBe(23);
 });

 test("a quote class that disagrees with its action is refused before reservation", async () => {
  const h = await harness({ operationClass: "shot-still", quotedClass: "shot-video" });
  await expect(begin(h, 0)).rejects.toThrow("operation class does not match its action");
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual([]);
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
 });

 test("finished actions retain their operation and cancelled reservations count zero", async () => {
  const h = await harness();
  const { operation } = await begin(h, 0);
  expect((await begin(h, 0)).operation.id).toBe(operation.id);
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toHaveLength(1);
  await h.operations.cancelReservedOperation(operation.id);
  await new ProductionRepository(h.db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 0 }).finish({ productionId: FILM, expectedRevision: 0, lease: h.leases[0]!, outcome: "succeeded", result: null, nextStatus: "active", nextState: STUDIO });
  expect(await h.db.listActions(hostedAccountKey(ACCOUNT), FILM)).toEqual([]);
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual([{ operationId: operation.id, actionId: "action-0", operationClass: "shot-still", stationId: STAGE, createdAtMs: NOW }]);
  expect(ledgerAmounts((await h.budget.getReservation(operation.id))!)).toEqual({ spentMicros: 0, reservedMicros: 0 });
 });

 test("501 entries open the next page; replay cannot duplicate an operation", async () => {
  const db = new MemoryStateDatabase();
  const entry = (n: number): OperationLedgerEntry => ({ operationId: `op-${n}`, actionId: `action-${n}`, operationClass: "shot-still", stationId: STAGE, createdAtMs: n });
  for (let n = 0; n < 501; n++) await db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, FILM, entry(n))).commit(); });
  const repeated = await db.transaction(async (tx) => { const append = await appendOperationLedgerEntry(tx, ACCOUNT, FILM, entry(0)); append.commit(); return append.appended; });
  expect(repeated).toBe(false);
  expect((await db.get<OperationLedgerHead>(operationLedgerHeadPath(ACCOUNT, FILM)))?.count).toBe(501);
  expect((await db.get<OperationLedgerPage>(operationLedgerPagePath(ACCOUNT, FILM, 0)))?.entries).toHaveLength(500);
  expect((await db.get<OperationLedgerPage>(operationLedgerPagePath(ACCOUNT, FILM, 1)))?.entries).toHaveLength(1);
  expect((await readOperationLedger(db, ACCOUNT, FILM)).map((row) => row.operationId)).toEqual(Array.from({ length: 501 }, (_, n) => `op-${n}`));
  await expect(db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, FILM, { ...entry(0), stationId: "takes" })).commit(); })).rejects.toThrow("membership conflict");
 });

 test("layer-filtered ledger reads distinguish project, historical client, series and unscoped entries", async () => {
  const db = new MemoryStateDatabase();
  const rows: OperationLedgerEntry[] = [
   { operationId: "old", actionId: "a", operationClass: "model-review", stationId: null, createdAtMs: 1 },
   { operationId: "client", actionId: "b", operationClass: "model-review", stationId: null, createdAtMs: 2, scope: { kind: "client", id: "acme" } },
   { operationId: "series", actionId: "c", operationClass: "model-review", stationId: null, createdAtMs: 3, scope: { kind: "series", id: "acme" } },
   { operationId: "project", actionId: "d", operationClass: "shot-still", stationId: null, createdAtMs: 4, scope: { kind: "project", id: "own" } },
  ];
  for (const row of rows) await db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, FILM, row)).commit(); });
  expect(await readOperationLedger(db, ACCOUNT, FILM)).toEqual(rows);
  expect((await readOperationLedger(db, ACCOUNT, FILM, { layer: { kind: "client", id: "acme" } })).map((row) => row.operationId)).toEqual(["client"]);
  expect((await readOperationLedger(db, ACCOUNT, FILM, { layer: { kind: "series", id: "acme" } })).map((row) => row.operationId)).toEqual(["series"]);
  expect((await readOperationLedger(db, ACCOUNT, FILM, { layer: { kind: "project", id: "own" } })).map((row) => row.operationId)).toEqual(["project"]);
  await expect(readOperationLedger(db, ACCOUNT, FILM, { layer: { kind: "project", id: "../other" } })).rejects.toThrow("invalid operation ledger layer");
  await expect(db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, FILM, { ...rows[3]!, operationId: "bad-project", scope: { kind: "project", id: "../other" } })).commit(); })).rejects.toThrow("invalid operation ledger entry");
  expect(await readOperationLedger(db, ACCOUNT, FILM)).toEqual(rows);
 });

 test("a missing ledger page refuses reads and appends instead of silently losing entries", async () => {
  const db = new MemoryStateDatabase();
  const first: OperationLedgerEntry = { operationId: "first", actionId: "action", operationClass: "shot-still", stationId: STAGE, createdAtMs: NOW };
  await db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, FILM, first)).commit(); });
  await db.transaction(async (tx) => { tx.delete(operationLedgerPagePath(ACCOUNT, FILM, 0)); });
  await expect(readOperationLedger(db, ACCOUNT, FILM)).rejects.toThrow("page missing or invalid");
  await expect(db.transaction(async (tx) => { (await appendOperationLedgerEntry(tx, ACCOUNT, FILM, { ...first, operationId: "second" })).commit(); })).rejects.toThrow("page missing or invalid");
  expect((await db.get<OperationLedgerHead>(operationLedgerHeadPath(ACCOUNT, FILM)))?.count).toBe(1);
 });

 test("racing admissions retry the ledger head and cannot exceed the budget", async () => {
  const db = new RetryingMemory();
  const h = await harness({ db, productionLimit: 100, count: 3 });
  db.enabled = true;
  const results = await Promise.all([begin(h, 0), begin(h, 1)]);
  expect(db.retries).toBe(1);
  expect(db.conflictedPaths).toContain(operationLedgerHeadPath(ACCOUNT, FILM));
  expect(db.attempts).toBe(3);
  const rows = await readOperationLedger(db, ACCOUNT, FILM);
  expect(rows.map((row) => row.operationId).sort()).toEqual(results.map((result) => result.operation.id).sort());
  expect(new Set(rows.map((row) => row.operationId)).size).toBe(2);
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ reservedMicros: 100, spentMicros: 0 });
  await expect(begin(h, 2)).rejects.toThrow("budget cap exceeded");
  expect(await readOperationLedger(db, ACCOUNT, FILM)).toHaveLength(2);
 });

 test("library and checks addresses refuse spending and retain their scope restrictions", async () => {
  const library = await harness({ productionId: "studio-library", state: { format: "studio-library-v1" }, station: null, operationClass: "shot-still", scope: { kind: "client", id: "client-1" } });
  expect(isStudioLibrary(await library.db.get(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/productions/${Buffer.from("studio-library").toString("base64url")}`))).toBe(true);
  const home = await readStudioHomeView({ db: library.db } as StudioRuntime, ACCOUNT, { kind: "person", accountId: ACCOUNT }, {} as StudioStageViewOptions);
  const libraryFacts = await loadStudioAdmissionFacts(library.db, studioLibraryAddress(ACCOUNT), "shot-still", () => NOW, catalogOf([]), null);
  expect(libraryFacts.stationId).toBeNull();
  expect(libraryFacts.budgets.production).toEqual({ availableMicroUsd: 0, breached: false });
  expect(libraryFacts.budgets.station).toBeUndefined();
  await expect(loadStudioAdmissionFacts(library.db, studioLibraryAddress(ACCOUNT), "shot-still", () => NOW, catalogOf([]), STAGE)).rejects.toThrow("requires no station");
  await expect(loadStudioAdmissionFacts(library.db, studioLibraryAddress(ACCOUNT), "shot-video", () => NOW, catalogOf([]), null)).rejects.toThrow("not permitted at the shared library");
  expect(home.items).toEqual([]);
  let refusal: unknown;
  try { await begin(library, 0); } catch (error) { refusal = error; }
  expect(refusal).toBeInstanceOf(StateConflict);
  expect((refusal as StateConflict).message).toBe("asset generation request is unavailable");
  const operationId = hostedOperationId("studio-library", "step-0", 0);
  expect(await library.operations.getOperation(operationId)).toBeNull();
  expect(await library.budget.getReservation(operationId)).toBeNull();
  await expect(library.operations.authorizeDispatch({ operationId, productionId: "studio-library", expectedRevision: 0, lease: library.leases[0]! })).rejects.toBeInstanceOf(StateConflict);
  expect(await library.budget.getProductionBudget("studio-library")).toBeNull();
  expect(await readOperationLedger(library.db, ACCOUNT, "studio-library")).toEqual([]);
  await library.db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, "studio-library"), { limitMicros: 1000, spentMicros: 0, reservedMicros: 0, breached: true }); });
  expect((await loadStudioAdmissionFacts(library.db, studioLibraryAddress(ACCOUNT), "shot-still", () => NOW, catalogOf([]), null)).budgets.production).toEqual({ availableMicroUsd: 0, breached: false });
  const disallowed = await harness({ productionId: "studio-library", state: { format: "studio-library-v1" }, station: null, operationClass: "shot-video" });
  await expect(begin(disallowed, 0)).rejects.toThrow("not permitted at the shared library");
  expect(await readOperationLedger(disallowed.db, ACCOUNT, "studio-library")).toEqual([]);
  const checks = await harness({ productionId: "studio-checks", state: { format: "studio-checks-v1" }, station: null, operationClass: "gate-instrument", productionLimit: null });
  expect(isStudioChecks(await checks.db.get(`hostedAccounts/${hostedAccountKey(ACCOUNT)}/productions/${Buffer.from("studio-checks").toString("base64url")}`))).toBe(true);
  const checkFacts = await loadStudioAdmissionFacts(checks.db, studioChecksAddress(ACCOUNT), "gate-instrument", () => NOW, catalogOf([]), null);
  expect(checkFacts.stationId).toBeNull();
  expect(checkFacts.budgets.production).toEqual({ availableMicroUsd: 0, breached: false });
  await expect(loadStudioAdmissionFacts(checks.db, studioChecksAddress(ACCOUNT), "shot-still", () => NOW, catalogOf([]), null)).rejects.toThrow("not permitted at the checks address");
  await expect(begin(checks, 0)).rejects.toThrow("missing or invalid budget");
  expect(await checks.budget.getProductionBudget("studio-checks")).toBeNull();
  expect(await readOperationLedger(checks.db, ACCOUNT, "studio-checks")).toEqual([]);
  await checks.db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, "studio-checks"), { limitMicros: 1000, spentMicros: 0, reservedMicros: 0, breached: true }); });
  // The Checks address reads its own budget row, as the library's does not: a stored row is what its checks may spend against.
  const stored = await loadStudioAdmissionFacts(checks.db, studioChecksAddress(ACCOUNT), "gate-instrument", () => NOW, catalogOf([]), null);
  expect(checkFacts.productionBudgetSet).toBe(false);
  expect(stored.productionBudgetSet).toBe(true);
  expect(stored.budgets.production).toEqual({ availableMicroUsd: 1000, breached: true });
  // A stored row that is breached still refuses: reading the row is not permission to spend.
  await expect(begin(checks, 0)).rejects.toThrow();
  expect(await readOperationLedger(checks.db, ACCOUNT, "studio-checks")).toEqual([]);
 });

 test("change interpretation is available and settles without a pages budget", async () => {
  const db = await seed({ keys: ["openai", "gemini"], budgets: { station: null } });
  expect(await studioInterpretationAvailability(db, ADDRESS, PAGES_STATION)).toEqual({ status: "available" });
  const result = await interpreterFor(db, fakesWith()).interpret({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON as never, request: changeRequest("req-no-stage-budget"), context: changeContext() });
  expect(result.kind).toBe("proposal");
  const operations = storedOperations(db);
  expect(operations).toHaveLength(1);
  const budget = new BudgetRepository(db, ADDRESS.accountId);
  const reservation = await budget.getReservation(operations[0]!.id);
  expect(reservation?.stationId).toBeUndefined();
  expect(ledgerAmounts(reservation!).spentMicros).toBeGreaterThan(0);
  expect((await budgetsOf(db)).station).toBeNull();
  expect((await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId))[0]?.stationId).toBe(PAGES_STATION);
 });

 for (const currentReads of [2, 3]) {
  test(`a catalog change after reservation at check ${currentReads + 1} reports its own reason and sends nothing`, async () => {
   const db = await seed({ keys: ["openai", "gemini"] });
   const fakes = fakesWith();
   const original = loadProviderCatalog();
   const changed = { ...original, revision: `${original.revision}-changed` };
   let reads = 0;
   const interpreter = createHostedChangeInterpreter({ db, text: providerPort(fakes, newLog()), keys: testKeys, clock: () => NOW_MS, catalog: () => ++reads <= currentReads ? original : changed });
   const result = await interpreter.interpret({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON as never, request: changeRequest(`req-catalog-${currentReads}`), context: changeContext() });
   expect(result).toEqual({ kind: "held", reason: "catalog_changed", detail: "The price list changed before this was sent. Nothing was sent or spent. Ask again to see the new price." });
   expect(requestCounts(fakes).paid).toBe(0);
   const operations = storedOperations(db);
   expect(operations).toHaveLength(1);
   expect(operations[0]).toMatchObject({ state: "not_submitted", notSubmittedReason: "catalog_changed" });
   expect((await budgetsOf(db)).production).toMatchObject({ spentMicros: 0, reservedMicros: 0 });
  });
 }

 test("legacy reservations remain readable until the operation backfill", () => {
  const legacy: Reservation = { actionId: "old", productionId: FILM, maximumMicros: 50, status: "settled", actualMicros: 12, settlementEvidence: "receipt" };
  expect(ledgerAmounts(legacy)).toEqual({ spentMicros: 12, reservedMicros: 0 });
  expect(ledgerAmounts({ ...legacy, status: "reserved", actualMicros: null, settlementEvidence: null })).toEqual({ spentMicros: 0, reservedMicros: 50 });
 });

 test("pre-ledger operations and budget totals remain available before backfill", async () => {
  const h = await harness();
  const operationPath = hostedOperationPath(ACCOUNT, "legacy-operation");
  await h.db.transaction(async (tx) => {
   const production = await tx.get<Budget>(productionBudgetPath(ACCOUNT, FILM));
   if (production === null) throw new Error("missing budget");
   tx.set(productionBudgetPath(ACCOUNT, FILM), { ...production, spentMicros: 12 });
   tx.create(operationPath, { id: "legacy-operation", productionId: FILM, parentActionId: "action-0", state: "settled", actualMicros: 12 });
  });
  expect(await h.db.get(operationPath)).toMatchObject({ id: "legacy-operation", actualMicros: 12 });
  expect(await h.budget.getProductionBudget(FILM)).toMatchObject({ spentMicros: 12 });
  expect(await readOperationLedger(h.db, ACCOUNT, FILM)).toEqual([]);
 });
});
