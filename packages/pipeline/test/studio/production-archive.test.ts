import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../src/hosted/artifact-grants.ts";
import { productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, operationLedgerHeadPath, operationLedgerPagePath, readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { agentWorkIndexPath, agentWorkPath, emptyAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { createStudioProduction } from "../../src/hosted/studio/front-door.ts";
import { createStudioMediaStore } from "../../src/hosted/studio/media-store.ts";
import { archiveStudioProduction, readStudioArchivedView, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { isStudioProductionArchived, readStudioArchived, readStudioListedProductions, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { studioAccountSpend, studioSpendPage } from "../../src/hosted/studio/spend.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import type { StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";

const ACCOUNT = "archive-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "film-a" };
const OWNER: StudioPerson = { kind: "person", accountId: ACCOUNT };
const OTHER: StudioPerson = { kind: "person", accountId: "somebody-else" };
const NOW = Date.UTC(2026, 10, 18, 12);
const BUDGET: Budget = { limitMicros: 1_000_000, spentMicros: 125_000, reservedMicros: 0, breached: false, revision: 3 };
const productionPath = hostedProductionPath(ACCOUNT, ADDRESS.productionId);
const filePath = `${productionPath}/files/kept`;
const spentAction = "settled-action";
const operationId = "settled-operation";

function runtime(db: StateDatabase): StudioRuntime {
  return { db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null };
}
function action(id: string, overrides: Partial<Action> = {}): Action {
  return { id, productionId: ADDRESS.productionId, kind: "studio.gate", paid: false, payload: {}, fingerprint: id,
    status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: NOW - 10_000, updatedAtMs: NOW - 10_000, result: null, ...overrides };
}
function observed(db: StateDatabase): { db: StateDatabase; writes: { path: string; kind: string; value?: unknown }[]; reads: string[] } {
  const writes: { path: string; kind: string; value?: unknown }[] = [];
  const reads: string[] = [];
  return { writes, reads, db: {
    get: <T>(path: string) => { reads.push(path); return db.get<T>(path); },
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
      get: <V>(path: string) => { reads.push(path); return tx.get<V>(path); },
      create: (path, value) => { writes.push({ path, kind: "create", value }); tx.create(path, value); },
      set: (path, value) => { writes.push({ path, kind: "set", value }); tx.set(path, value); },
      delete: (path) => { writes.push({ path, kind: "delete" }); tx.delete(path); },
    })),
  } };
}
async function fixture(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const production: Production = { id: ADDRESS.productionId, revision: 4, status: "active", state: { format: "fixture" }, updatedAtMs: NOW };
  const accounting = { schema: 1 as const, basis: "provider_billed" as const, priorMetered: null };
  const operation: ProviderOperation = { id: operationId, productionId: ADDRESS.productionId, parentActionId: spentAction, logicalStepId: "still-1", inputBindingDigest: "binding",
    provider: "fal", model: "fixture", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 125_000,
    state: "settled", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null,
    costEvidenceDigest: "evidence", actualMicros: 125_000, accounting, createdAtMs: NOW - 5_000 };
  const reservation: Reservation = { actionId: operationId, productionId: ADDRESS.productionId, maximumMicros: 125_000,
    status: "settled", actualMicros: 125_000, settlementEvidence: "evidence", accounting };
  await db.transaction(async (tx) => {
    const ledger = await appendOperationLedgerEntry(tx, ACCOUNT, ADDRESS.productionId,
      { operationId, actionId: spentAction, operationClass: "shot-still", stationId: "sources", createdAtMs: NOW - 5_000 });
    tx.create(productionPath, production);
    tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() }] });
    tx.create(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "A real title" });
    tx.create(productionBudgetPath(ACCOUNT, ADDRESS.productionId), BUDGET);
    tx.create(filePath, { bytes: "kept-file-content", revision: 2 });
    tx.create(hostedActionPath(ACCOUNT, spentAction), action(spentAction, { kind: "studio.generate", status: "succeeded" }));
    tx.create(hostedOperationPath(ACCOUNT, operationId), operation);
    tx.create(reservationPath(ACCOUNT, operationId), reservation);
    ledger.commit();
  });
  return db;
}
async function records(db: StateDatabase): Promise<unknown[]> {
  return Promise.all([productionPath, studioIndexPath(ACCOUNT), studioTitlePath(ACCOUNT, ADDRESS.productionId), filePath,
    productionBudgetPath(ACCOUNT, ADDRESS.productionId), hostedActionPath(ACCOUNT, spentAction), hostedOperationPath(ACCOUNT, operationId),
    reservationPath(ACCOUNT, operationId), operationLedgerHeadPath(ACCOUNT, ADDRESS.productionId), operationLedgerPagePath(ACCOUNT, ADDRESS.productionId, 0)]
    .map((path) => db.get(path)));
}
async function seedAction(db: StateDatabase, value: Action): Promise<void> {
  await db.transaction(async (tx) => { tx.create(hostedActionPath(ACCOUNT, value.id), value); });
}
function raceAfterListing(db: StateDatabase, race: (call: number) => Promise<void>): { db: StateDatabase; calls: () => number } {
  let calls = 0;
  return { calls: () => calls, db: {
    get: <T>(path: string) => db.get<T>(path),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
    listActions: async (accountKey, productionId) => {
      const result = await db.listActions(accountKey, productionId);
      await race(++calls);
      return result;
    },
  } };
}
async function expectBusyWithoutWrites(db: MemoryStateDatabase): Promise<void> {
  const before = await records(db);
  const watched = observed(db);
  await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
  expect(watched.writes).toEqual([]);
  expect(await records(db)).toEqual(before);
  expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
}

describe("production archive", () => {
  test("keeps records, files, ledger and budget, and records immutable acts at the same millisecond", async () => {
    const db = await fixture();
    const before = await records(db);
    const oldLedger = await readOperationLedger(db, ACCOUNT, ADDRESS.productionId);
    const accountSpend = await studioAccountSpend(db, ACCOUNT, NOW);
    const watched = observed(db); const rt = runtime(watched.db);
    expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await records(db)).toEqual(before);
    expect(await readOperationLedger(db, ACCOUNT, ADDRESS.productionId)).toEqual(oldLedger);
    expect(await studioAccountSpend(db, ACCOUNT, NOW)).toEqual(accountSpend);
    expect(await readStudioListedProductions(db, ACCOUNT)).toEqual([]);
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
    const view = await readStudioArchivedView(rt, ACCOUNT, OWNER);
    expect(view.items).toHaveLength(1);
    expect(view.items[0]).toMatchObject({ productionId: ADDRESS.productionId, title: "A real title", formWord: "", archivedAt: new Date(NOW).toISOString(), spend: { spentMicros: 125_000, reservedMicros: 0 } });
    expect(view.items[0]!.spend).toEqual((await studioSpendPage(db, ADDRESS)).headline);
    const writesAfterFirst = watched.writes.length;
    expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: false });
    expect(watched.writes).toHaveLength(writesAfterFirst);
    const readsBeforeAfterAct = watched.reads.length;
    await afterStudioAct(rt, ADDRESS, { kind: "commission" });
    expect(watched.reads.slice(readsBeforeAfterAct)).not.toContain(productionPath);
    expect(watched.writes).toHaveLength(writesAfterFirst);
    expect(await restoreStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await records(db)).toEqual(before);
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(false);
    const writesAfterRestore = watched.writes.length;
    expect(await restoreStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: false });
    expect(watched.writes).toHaveLength(writesAfterRestore);
    expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
    const events = watched.writes.filter((write) => write.kind === "create" && write.path.includes("/archiveActs/"));
    expect(events).toHaveLength(3);
    expect(new Set(events.map((event) => event.path)).size).toBe(3);
    expect(events.map((event) => event.value)).toMatchObject([{ act: "archive" }, { act: "restore" }, { act: "archive" }]);
    for (const event of events) expect(await db.get(event.path)).toEqual(event.value);
    expect(await records(db)).toEqual(before);
  });

  test("archive and restore preserve actual stored media bytes and ownership grants", async () => {
    const db = await fixture();
    const cacheDir = await mkdtemp(join(tmpdir(), "archive-media-"));
    try {
      const driver = new MemoryGcsStorageDriver();
      const store = createStudioMediaStore({ db, driver, bucket: "archive-test", cacheDir, probe: async () => ({ durationSeconds: 1 }) });
      const owner = { ...ADDRESS, unitId: "unit", operation: "operation" };
      const bytes = Buffer.from("an actual owned media object");
      const media = await store.put(owner, bytes, "image/png");
      const paths = [hostedArtifactPath(ACCOUNT, media.digest), hostedArtifactProductionGrantPath(ACCOUNT, media.digest, ADDRESS.productionId),
        hostedArtifactSourceGrantPath(ACCOUNT, media.digest, owner)];
      const before = await Promise.all(paths.map((path) => db.get(path)));
      const read = async () => store.readRange(ADDRESS, media.digest, { start: 0, end: bytes.length - 1 });
      expect(Buffer.from((await read())!)).toEqual(bytes);
      await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
      expect(await Promise.all(paths.map((path) => db.get(path)))).toEqual(before);
      expect(Buffer.from((await read())!)).toEqual(bytes);
      await restoreStudioProduction(runtime(db), ADDRESS, OWNER);
      expect(await Promise.all(paths.map((path) => db.get(path)))).toEqual(before);
      expect(Buffer.from((await read())!)).toEqual(bytes);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });

  test("restore also keeps the archive marker if its audit act cannot be created", async () => {
    const db = await fixture();
    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    const before = await records(db);
    const failing: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path), listActions: (key, id) => db.listActions(key, id),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path), set: (path, value) => tx.set(path, value), delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("act failed"); tx.create(path, value); },
      })),
    };
    await expect(restoreStudioProduction(runtime(failing), ADDRESS, OWNER)).rejects.toThrow("act failed");
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
    expect(await records(db)).toEqual(before);
  });

  test("archive marker and immutable act roll back together on an event-write failure", async () => {
    const db = await fixture(); const before = await records(db);
    const failing: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path), listActions: (key, id) => db.listActions(key, id),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path), set: (path, value) => tx.set(path, value), delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("act failed"); tx.create(path, value); },
      })),
    };
    await expect(archiveStudioProduction(runtime(failing), ADDRESS, OWNER)).rejects.toThrow("act failed");
    expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    expect(await records(db)).toEqual(before);
  });

  test("only the owner can read, archive or restore a listed existing production", async () => {
    const db = await fixture(); const watched = observed(db); const rt = runtime(watched.db);
    for (const call of [() => archiveStudioProduction(rt, ADDRESS, OTHER), () => restoreStudioProduction(rt, ADDRESS, OTHER), () => readStudioArchivedView(rt, ACCOUNT, OTHER),
      () => archiveStudioProduction(rt, ADDRESS, { kind: "agent", clientId: "x", onBehalfOf: ACCOUNT } as unknown as StudioPerson),
      () => archiveStudioProduction(rt, { ...ADDRESS, productionId: "missing" }, OWNER)]) {
      await expect(call()).rejects.toMatchObject({ code: "not_found" });
    }
    await db.transaction(async (tx) => { tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [] }); });
    await expect(archiveStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_found" });
    await expect(restoreStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_found" });
    expect(watched.writes).toEqual([]);
  });

  test("refuses non-gate work, live gates, paid running gates and indeterminate action leases", async () => {
    const busy = [
      action("a", { kind: "studio.generate" }),
      action("a", { kind: "studio.generate", status: "running", expiresAtMs: NOW - 20_000 }),
      action("a", { status: "running", expiresAtMs: NOW + 10_000, owner: "worker", claimId: "one" }),
      action("a", { status: "running", expiresAtMs: NOW - 20_000, paid: true }),
      action("a", { status: "running", expiresAtMs: null }),
      action("a", { status: "running", expiresAtMs: NOW - 500, owner: "worker", claimId: "one" }),
    ];
    for (const item of busy) {
      const db = await fixture(); await seedAction(db, item);
      await expectBusyWithoutWrites(db);
      expect(await db.get(hostedActionPath(ACCOUNT, item.id))).toEqual(item);
    }
    for (const item of [action("a"), action("a", { status: "running", expiresAtMs: NOW - 2_000, owner: "worker", claimId: "one" })]) {
      const db = await fixture(); await seedAction(db, item);
      expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
      expect(await db.get(hostedActionPath(ACCOUNT, item.id))).toEqual(item);
    }
  });

  test("missing, malformed and reserved budgets refuse without writes", async () => {
    for (const value of [null, { ...BUDGET, reservedMicros: 1 }, { ...BUDGET, reservedMicros: -1 }, { ...BUDGET, reservedMicros: null },
      { ...BUDGET, breached: "false" }, { ...BUDGET, spentMicros: Number.MAX_SAFE_INTEGER, reservedMicros: 1 }]) {
      const db = await fixture();
      await db.transaction(async (tx) => {
        if (value === null) tx.delete(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
        else tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), value);
      });
      await expectBusyWithoutWrites(db);
    }
  });

  test("an unknown provider outcome remains reserved even when its parent action is terminal", async () => {
    const db = await fixture();
    const operation = (await db.get<ProviderOperation>(hostedOperationPath(ACCOUNT, operationId)))!;
    const reservation = (await db.get<Reservation>(reservationPath(ACCOUNT, operationId)))!;
    await db.transaction(async (tx) => {
      tx.set(hostedOperationPath(ACCOUNT, operationId), { ...operation, state: "unknown", actualMicros: null, costEvidenceDigest: null, accounting: { schema: 1, basis: "pending" } });
      tx.set(reservationPath(ACCOUNT, operationId), { ...reservation, status: "reserved", actualMicros: null, settlementEvidence: null, accounting: { schema: 1, basis: "pending" } });
      tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...BUDGET, spentMicros: 0, reservedMicros: 125_000 });
    });
    const before = await records(db);
    await expectBusyWithoutWrites(db);
    expect(await records(db)).toEqual(before);
  });

  test("listing remains index-only and omits just archived productions", async () => {
    const db = await fixture();
    await db.transaction(async (tx) => {
      tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
        { productionId: "earlier-index-only", createdAt: new Date(NOW - 20_000).toISOString() },
        { productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() },
        { productionId: "later-index-only", createdAt: new Date(NOW).toISOString() },
      ] });
    });
    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    expect((await readStudioListedProductions(db, ACCOUNT)).map((entry) => entry.productionId)).toEqual(["later-index-only", "earlier-index-only"]);
  });

  test("malformed archived entries never silently make hidden productions visible", async () => {
    const db = await fixture();
    await db.transaction(async (tx) => {
      tx.set(studioArchivedPath(ACCOUNT), { format: "studio-archived-v1", productions: [
        { productionId: ADDRESS.productionId, archivedAt: "not a date", archivedBy: OWNER },
      ] });
    });
    const watched = observed(db);
    await expect(readStudioListedProductions(watched.db, ACCOUNT)).rejects.toThrow("invalid studio archive");
    await expect(isStudioProductionArchived(watched.db, ADDRESS)).rejects.toThrow("invalid studio archive");
    expect(watched.writes).toEqual([]);
  });

  test("the owner archive view orders actual entries newest first", async () => {
    const db = await fixture();
    const second = { accountId: ACCOUNT, productionId: "film-b" };
    await db.transaction(async (tx) => {
      tx.set(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
        { productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() },
        { productionId: second.productionId, createdAt: new Date(NOW - 5_000).toISOString() },
      ] });
      tx.create(hostedProductionPath(ACCOUNT, second.productionId), { id: second.productionId, revision: 0, status: "active", state: { format: "fixture" }, updatedAtMs: NOW });
      tx.create(studioTitlePath(ACCOUNT, second.productionId), { format: STUDIO_TITLE_FORMAT, title: "The second film" });
      tx.create(productionBudgetPath(ACCOUNT, second.productionId), { ...BUDGET, spentMicros: 0 });
    });
    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    await archiveStudioProduction({ ...runtime(db), clock: () => NOW + 1_000 }, second, OWNER);
    const view = await readStudioArchivedView(runtime(db), ACCOUNT, OWNER);
    expect(view.items.map(({ productionId, title }) => ({ productionId, title }))).toEqual([
      { productionId: second.productionId, title: "The second film" },
      { productionId: ADDRESS.productionId, title: "A real title" },
    ]);
  });

  test("the archived view refuses missing or ledger-inconsistent money instead of inventing zero", async () => {
    for (const missing of [true, false]) {
      const db = await fixture();
      await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
      await db.transaction(async (tx) => {
        if (missing) tx.delete(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
        else tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...BUDGET, spentMicros: 1 });
      });
      const watched = observed(db);
      await expect(readStudioArchivedView(runtime(watched.db), ACCOUNT, OWNER)).rejects.toThrow();
      expect(watched.writes).toEqual([]);
    }
  });

  test("live or corrupt indexed agent work refuses; an expired claim remains untouched", async () => {
    for (const expiresAtMs of [NOW + 1_000, NOW - 500, NOW - 2_000, null]) {
      const db = await fixture();
      const work = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId, state: "running", executor: "assistant",
        lease: { owner: "assistant:client", claimId: "claim", epoch: 1, expiresAtMs: expiresAtMs ?? NOW + 1_000 } });
      const entry = { workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state };
      await db.transaction(async (tx) => {
        tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [entry] });
        if (expiresAtMs !== null) tx.create(agentWorkPath(ADDRESS, work.workId), work);
      });
      if (expiresAtMs === NOW - 2_000) {
        expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
        expect(await db.get(agentWorkPath(ADDRESS, work.workId))).toEqual(work);
      } else await expectBusyWithoutWrites(db);
    }
  });

  test("reads the actual action again when a pending or expired gate is claimed after listing", async () => {
    for (const expired of [false, true]) {
      const db = await fixture();
      const gate = action("racing-gate", expired ? { status: "running", epoch: 2, owner: "old", claimId: "old", expiresAtMs: NOW - 2_000 } : {});
      await seedAction(db, gate);
      const repository = new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 1_000 });
      const race = raceAfterListing(db, async () => {
        const claimed = await repository.claim(ADDRESS.productionId, gate.id, 4, "worker", "new-claim", 60_000);
        expect(claimed).not.toBeNull();
      });
      const watched = observed(race.db); const before = await records(db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(watched.writes).toEqual([]);
      expect(await records(db)).toEqual(before);
      expect(await db.get(hostedActionPath(ACCOUNT, gate.id))).toMatchObject({ status: "running", claimId: "new-claim" });
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  test("retries one new-action revision movement and refuses a second, without losing either action", async () => {
    for (const moves of [1, 2]) {
      const db = await fixture();
      const repository = new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 1_000 });
      const race = raceAfterListing(db, async (call) => {
        if (call > moves) return;
        const current = (await repository.getProduction(ADDRESS.productionId))!;
        await repository.enqueue({ productionId: ADDRESS.productionId, expectedRevision: current.revision, nextStatus: "active", nextState: current.state,
          action: { id: `new-gate-${call}`, kind: "studio.gate", paid: false, payload: {} } });
      });
      const watched = observed(race.db);
      if (moves === 1) expect(await archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).toEqual({ changed: true });
      else {
        await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        expect(watched.writes).toEqual([]);
        expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
      }
      expect(race.calls()).toBe(2);
      for (let i = 1; i <= moves; i++) expect(await db.get(hostedActionPath(ACCOUNT, `new-gate-${i}`))).toMatchObject({ status: "pending" });
    }
  });

  test("a newly enqueued non-gate action wins the race and remains in the outbox", async () => {
    const db = await fixture(); const repo = new ProductionRepository(db, ACCOUNT, { clock: () => NOW, maxClockSkewMs: 1_000 });
    const race = raceAfterListing(db, async (call) => {
      if (call !== 1) return;
      const current = (await repo.getProduction(ADDRESS.productionId))!;
      await repo.enqueue({ productionId: ADDRESS.productionId, expectedRevision: current.revision, nextStatus: "active", nextState: current.state,
        action: { id: "new-work", kind: "studio.generate", paid: false, payload: {} } });
    });
    const watched = observed(race.db);
    await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
    expect(watched.writes).toEqual([]);
    expect(await db.get(hostedActionPath(ACCOUNT, "new-work"))).toMatchObject({ status: "pending" });
    expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
  });

  test("a real commissioned production exposes its actual form and restore runs the real after-act", async () => {
    const db = new MemoryStateDatabase(); const rt = runtime(db);
    const result = await createStudioProduction(rt, { accountId: ACCOUNT, person: OWNER, title: "The actual commission", createToken: "archive-commission",
      from: "brief", form: "commercial", medium: "picture", story: "factual essay", ask: "Make the commercial.",
      choice: { client: { projectId: "own" }, part: null } });
    const address = { accountId: ACCOUNT, productionId: result.productionId };
    expect(await archiveStudioProduction(rt, address, OWNER)).toEqual({ changed: true });
    const archive = await readStudioArchivedView(rt, ACCOUNT, OWNER);
    expect(archive.items).toHaveLength(1);
    expect(archive.items[0]).toMatchObject({ productionId: address.productionId, title: "The actual commission", formWord: "Commercial", spend: { spentMicros: 0 } });
    let failAfterCommit = true;
    const interrupted: StateDatabase = {
      get: <T>(path: string) => {
        if (failAfterCommit && path === hostedProductionPath(address.accountId, address.productionId)) {
          failAfterCommit = false;
          return Promise.reject(new Error("advancement interrupted"));
        }
        return db.get<T>(path);
      },
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
    };
    const watched = observed(interrupted);
    await expect(restoreStudioProduction(runtime(watched.db), address, OWNER)).rejects.toThrow("advancement interrupted");
    expect((await readStudioArchived(db, ACCOUNT)).size).toBe(0);
    expect(await restoreStudioProduction(runtime(watched.db), address, OWNER)).toEqual({ changed: false });
    expect(watched.writes.filter((write) => write.kind === "create" && write.path.includes("/archiveActs/"))).toHaveLength(1);
    expect(watched.reads).toContain(agentWorkIndexPath(address));
  });
});
