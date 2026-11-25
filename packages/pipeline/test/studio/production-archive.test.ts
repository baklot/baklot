import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEST_READINESS as SHARED_TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import type { ReviewMediaOutcome } from "../../../bridge/src/inspection/review-media.ts";
import { REVIEW_PROFILE_ID } from "../../../bridge/src/review-profile.ts";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { studioReviewMediaId, validateReviewSource } from "../../../core/src/studio/review-media.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath } from "../../src/hosted/artifact-grants.ts";
import { productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { appendOperationLedgerEntry, operationLedgerHeadPath, operationLedgerPagePath, readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, ProductionRepository, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { canonicalStateJson, STATE_MUTATION_MAX_DOCUMENTS } from "../../src/hosted/state-values.ts";
import { afterStudioAct } from "../../src/hosted/studio/after-act.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { listAgentWorkForExecutor, setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { claimAgentRunner, claimAgentWork, finishAgentWork, renewAgentRunner } from "../../src/hosted/studio/agent-work.ts";
import { quoteStudioChange, sendStudioChange, type StudioChangeSendResult } from "../../src/hosted/studio/change-quote.ts";
import { readStudioChangeSendIndex, studioChangeSendIndexPath, studioChangeSendReadinessPath, STUDIO_CHANGE_SEND_READINESS_FORMAT } from "../../src/hosted/studio/change-send-index.ts";
import { readStudioReviewWorkIndex, studioReviewWorkIndexPath, studioReviewWorkStatePath, STUDIO_REVIEW_WORK_MAX, StudioReviewWorkFullError, writeStudioReviewWorkIndex } from "../../src/hosted/studio/review-media-index.ts";
import { createStudioProduction } from "../../src/hosted/studio/front-door.ts";
import { STUDIO_ADMISSION, STUDIO_GATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_KIND, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { createStudioMediaStore, studioReviewSourceStagingObjectName } from "../../src/hosted/studio/media-store.ts";
import type { StudioMediaLaunch, StudioMediaStore, StudioReviewMediaTool } from "../../src/hosted/studio/media-ports.ts";
import { requestStudioReviewMedia, runStudioReviewMedia, type StudioReviewMediaState, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { archiveStudioProduction, readStudioArchivedView, restoreStudioProduction, StudioArchiveRefused, studioLaunchUnconfirmedMessage, STUDIO_RESTORE_WORK_OUTSTANDING } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { isStudioProductionArchived, readStudioArchived, readStudioListedProductions, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { readStudioWorkFence, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { studioSendPermitsPath } from "../../src/hosted/studio/send-permit.ts";
import { studioAccountSpend, studioSpendPage } from "../../src/hosted/studio/spend.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { studioChangeSendPath } from "../../src/hosted/studio/contract.ts";
import type { StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { OWNER as CHANGE_OWNER, STARTER_SCRIPT, runtimeOver } from "./fixtures/change-harness.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { literalReplace, scriptedInterpreter } from "./fixtures/scripted-interpreter.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";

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
const TEST_READINESS = SHARED_TEST_READINESS;

async function seedReadiness(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }): Promise<void> {
  await db.transaction(async (tx) => { tx.set(studioChangeSendReadinessPath(address), TEST_READINESS); });
}

function runtimeWithoutCutover(db: StateDatabase): StudioRuntime {
  return runtimeWithFixedReadiness({ db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null });
}
function runtime(db: StateDatabase): StudioRuntime {
  return withSimulatedHoldWriterCutover(runtimeWithoutCutover(db));
}
function action(id: string, overrides: Partial<Action> = {}): Action {
  return {
    id, productionId: ADDRESS.productionId, kind: "studio.gate", paid: false, payload: {}, fingerprint: id,
    status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: NOW - 10_000, updatedAtMs: NOW - 10_000, result: null, ...overrides
  };
}
function observed(db: StateDatabase): { db: StateDatabase; writes: { path: string; kind: string; value?: unknown }[]; reads: string[]; directReads: string[] } {
  const writes: { path: string; kind: string; value?: unknown }[] = [];
  const reads: string[] = [];
  const directReads: string[] = [];
  return {
    writes, reads, directReads, db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => { reads.push(path); directReads.push(path); return db.get<T>(path); },
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => { reads.push(path); return tx.get<V>(path); },
        create: (path, value) => { writes.push({ path, kind: "create", value }); tx.create(path, value); },
        set: (path, value) => { writes.push({ path, kind: "set", value }); tx.set(path, value); },
        delete: (path) => { writes.push({ path, kind: "delete" }); tx.delete(path); },
      })),
    })
  };
}
async function fixture(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const production: Production = { id: ADDRESS.productionId, revision: 4, status: "active", state: { format: "fixture" }, updatedAtMs: NOW };
  const accounting = { schema: 1 as const, basis: "provider_billed" as const, priorMetered: null };
  const operation: ProviderOperation = {
    id: operationId, productionId: ADDRESS.productionId, parentActionId: spentAction, logicalStepId: "still-1", inputBindingDigest: "binding",
    provider: "fal", model: "fixture", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 125_000,
    state: "settled", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: null,
    costEvidenceDigest: "evidence", actualMicros: 125_000, accounting, createdAtMs: NOW - 5_000
  };
  const reservation: Reservation = {
    actionId: operationId, productionId: ADDRESS.productionId, maximumMicros: 125_000,
    status: "settled", actualMicros: 125_000, settlementEvidence: "evidence", accounting
  };
  await db.transaction(async (tx) => {
    const ledger = await appendOperationLedgerEntry(tx, ACCOUNT, ADDRESS.productionId,
      { operationId, actionId: spentAction, operationClass: "shot-still", stationId: "sources", createdAtMs: NOW - 5_000 });
    tx.create(productionPath, production);
    tx.create(studioIndexPath(ACCOUNT), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() }] });
    tx.create(studioTitlePath(ACCOUNT, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "A real title" });
    tx.create(productionBudgetPath(ACCOUNT, ADDRESS.productionId), BUDGET);
    tx.create(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
    tx.create(filePath, { bytes: "kept-file-content", revision: 2 });
    tx.create(hostedActionPath(ACCOUNT, spentAction), action(spentAction, { kind: "studio.generate", status: "succeeded" }));
    tx.create(hostedOperationPath(ACCOUNT, operationId), operation);
    tx.create(reservationPath(ACCOUNT, operationId), reservation);
    ledger.commit();
  });
  return db;
}
async function records(db: StateDatabase): Promise<unknown[]> {
  return Promise.all([productionPath, studioIndexPath(ACCOUNT), studioTitlePath(ACCOUNT, ADDRESS.productionId), studioChangeSendReadinessPath(ADDRESS), filePath,
    productionBudgetPath(ACCOUNT, ADDRESS.productionId), hostedActionPath(ACCOUNT, spentAction), hostedOperationPath(ACCOUNT, operationId),
    reservationPath(ACCOUNT, operationId), operationLedgerHeadPath(ACCOUNT, ADDRESS.productionId), operationLedgerPagePath(ACCOUNT, ADDRESS.productionId, 0)]
    .map((path) => db.get(path)));
}
function storeSnapshot(db: MemoryStateDatabase): Map<unknown, unknown> {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("no document map");
  return structuredClone(documents);
}

type CutoverCase = "archive" | "legacy-restore" | "modern-restore";

async function cutoverFixture(kind: CutoverCase, options: { readonly staleSend?: boolean } = {}): Promise<MemoryStateDatabase> {
  const db = await fixture();
  if (kind === "modern-restore") await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
  await db.transaction(async (tx) => {
    if (kind === "legacy-restore") {
      tx.set(studioArchivedPath(ACCOUNT), {
        format: "studio-archived-v1", productions: [
          { productionId: ADDRESS.productionId, archivedAt: new Date(NOW - 10_000).toISOString(), archivedBy: OWNER },
        ]
      });
    }
    if (options.staleSend === false) return;
    // This expired marker would be cleaned during Archive if the cutover check ran too late.
    tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: ["req_cutover"] });
    tx.set(studioChangeSendPath(ACCOUNT, ADDRESS.productionId, "req_cutover"), {
      format: "studio-change-request-sent-v1", state: "sending", claimId: "old", expiresAtMs: NOW - 60_000,
    });
  });
  return db;
}

function cutoverCall(kind: CutoverCase, rt: StudioRuntime): Promise<{ readonly changed: boolean }> {
  return kind === "archive" ? archiveStudioProduction(rt, ADDRESS, OWNER) : restoreStudioProduction(rt, ADDRESS, OWNER);
}

// Local simulation only. These labels are not deployed store, service, job, or protocol identifiers.
const simulatedCutover = {
  store: { project: "simulated-project", database: "simulated-database" },
  protocol: "simulated-hold-protocol",
  writers: ["simulated-service", "simulated-work-job", "simulated-media-job"],
  oldWritersDrained: true,
  rollbackBlocked: true,
};

function simulatedCutoverReader(value: unknown): NonNullable<StudioRuntime["testOnlySimulatedHoldWriterCutover"]> {
  return async (reader) => {
    if ((await reader.get<Production>(productionPath))?.id !== ADDRESS.productionId) return false;
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    const candidate = value as Record<string, unknown>;
    if (typeof candidate.store !== "object" || candidate.store === null || Array.isArray(candidate.store)) return false;
    const store = candidate.store as Record<string, unknown>;
    const writers = candidate.writers;
    if (store.project !== simulatedCutover.store.project || store.database !== simulatedCutover.store.database
      || candidate.protocol !== simulatedCutover.protocol || !Array.isArray(writers)
      || writers.length !== simulatedCutover.writers.length
      || new Set(writers).size !== writers.length
      || !simulatedCutover.writers.every((writer) => writers.includes(writer))
      || candidate.oldWritersDrained !== true || candidate.rollbackBlocked !== true) return false;
    return true;
  };
}
async function seedAction(db: StateDatabase, value: Action): Promise<void> {
  await db.transaction(async (tx) => { tx.create(hostedActionPath(ACCOUNT, value.id), value); });
}
function raceAfterListing(db: StateDatabase, race: (call: number) => Promise<void>): { db: StateDatabase; calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls, db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
      listActions: async (accountKey, productionId) => {
        const result = await db.listActions(accountKey, productionId);
        await race(++calls);
        return result;
      },
    })
  };
}
async function expectBusyWithoutWrites(db: MemoryStateDatabase): Promise<void> {
  const before = await records(db);
  const watched = observed(db);
  await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
  expect(watched.writes).toEqual([]);
  expect(await records(db)).toEqual(before);
  expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
}

/** What a refused act says: its code and its sentence. */
async function refusalOf(run: () => Promise<unknown>): Promise<{ readonly code: string; readonly message: string }> {
  const thrown = await run().then(() => null, (error: unknown) => error);
  if (!(thrown instanceof StudioArchiveRefused)) throw new Error("expected the act to be refused");
  return { code: thrown.code, message: thrown.message };
}

function expectOnlyReviewLaunchBookkeeping(writes: readonly { path: string; kind: string }[], id: string): void {
  const launch = `${productionPath}/reviewMedia/${id}/launch/current`;
  const permits = `${productionPath}/reviewMediaLaunchPermits/current`;
  expect(writes.some((write) => write.path === launch)).toBe(true);
  expect(writes.every((write) => write.kind === "set" && (write.path === launch || write.path === permits))).toBe(true);
}

async function afterReviewPermits(db: StateDatabase, now: number): Promise<number> {
  const [launches, sends] = await Promise.all([
    db.get<{ entries: readonly { deadlineMs: number }[] }>(`${productionPath}/reviewMediaLaunchPermits/current`),
    db.get<{ entries: Record<string, { expiresAtMs: number }> }>(studioSendPermitsPath(ADDRESS)),
  ]);
  return Math.max(now, ...((launches?.entries ?? []).map((entry) => entry.deadlineMs + 1_001)),
    ...(Object.values(sends?.entries ?? {}).map((entry) => entry.expiresAtMs + 1_001)));
}

async function afterReviewLease(db: StateDatabase, id: string, now: number): Promise<number> {
  const state = await db.get<StudioReviewMediaState>(studioReviewWorkStatePath(ADDRESS, id));
  if (state?.leaseUntil === null || state?.leaseUntil === undefined) throw new Error("expected persisted review lease");
  const expiry = Date.parse(state.leaseUntil);
  if (!Number.isSafeInteger(expiry)) throw new Error("invalid persisted review lease");
  return Math.max(now, expiry + 1_001);
}

async function reviewWorld(db: MemoryStateDatabase, onDerive: () => Promise<void>, clock: () => number = () => NOW) {
  const dir = await mkdtemp(join(tmpdir(), "archive-review-"));
  const driver = new MemoryGcsStorageDriver();
  const store = createStudioMediaStore({
    db, driver, bucket: "archive-review", cacheDir: dir, clock, maxClockSkewMs: 1_000,
    probe: async (_source, _type, boundary) => {
      if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
      return { durationSeconds: 6 };
    },
  });
  const program = await store.put({ ...ADDRESS, unitId: "fixture", operation: "fixture" }, Buffer.from("archive test program"), "video/mp4");
  const sourceValue: unknown = JSON.parse(readFileSync(new URL("../../../../contracts/studio/review-media/valid-source-cut.json", import.meta.url), "utf8"));
  if (typeof sourceValue !== "object" || sourceValue === null) throw new Error("invalid review source fixture");
  const parsed = validateReviewSource({ ...sourceValue, productionId: ADDRESS.productionId, programs: [{ key: "DEFAULT_MEDIA", digest: program.digest, mediaType: "video/mp4" }] });
  if (!parsed.valid) throw new Error("invalid review source fixture");
  const starts: string[] = [];
  const tool: StudioReviewMediaTool = {
    async derive(input): Promise<ReviewMediaOutcome> {
      await input.send.authorize();
      input.send.signal().throwIfAborted();
      try {
        await onDerive();
      } catch (error) {
        await input.send.complete?.();
        throw error;
      }
      await input.send.complete?.();
      const copy = await store.put(input.owner, Buffer.from("archive review copy"), "video/mp4", input.guard, input.send);
      const windows = [];
      for (const [index, window] of input.windows.entries()) {
        const made = await store.put(input.owner, Buffer.from(`archive review window ${index}`), "video/mp4", input.guard, input.send);
        windows.push({ digest: made.digest, bytes: made.bytes, start: window.start, duration: Math.min(window.duration, 180 - window.start) });
      }
      return {
        kind: "review-media", sourceDigest: input.program.digest,
        probe: { frames: 180, rate: 30, width: 320, height: 180, audio: true, durationSeconds: 6 },
        copy: { digest: copy.digest, bytes: copy.bytes, mediaType: "video/mp4", frames: 180, keyframeInterval: 15, bFrames: 0, moovFirst: true },
        windows, sound: { durationUs: 6_000_000, loudness: null }, preview: null, strip: null, tool: { name: "ffmpeg", version: "fixture" },
      };
    },
    async transcribe({ source, send }) {
      await send.authorize();
      send.signal().throwIfAborted();
      await send.complete?.();
      return {
        outcome: { kind: "transcription", sourceDigest: source.digest, durationMs: 6000, transcript: { digest: `sha256:${"e".repeat(64)}`, bytes: 24, mediaType: "application/json" }, tool: { name: "whisper.cpp", version: "fixture" } },
        transcription: { text: "hello", words: [{ text: "hello", startMs: 10, endMs: 500, probability: 0.9, voiced: true }] },
      };
    },
  };
  const rt: StudioReviewRuntime = {
    ...runtime(db), clock, media: { store, tool, jobs: { async start(target) { await target.authorize(); starts.push(target.id); return true; } }, async notify() { } },
  };
  return { dir, driver, store, rt, starts, source: parsed.value };
}

describe("production archive", () => {
  test("a valid v2 coverage receipt alone cannot archive or restore either kind of hold", async () => {
    for (const kind of ["archive", "legacy-restore", "modern-restore"] as const) {
      const db = await cutoverFixture(kind);
      expect(await db.get(studioChangeSendReadinessPath(ADDRESS))).toEqual(TEST_READINESS);
      const before = storeSnapshot(db);
      const watched = observed(db);
      await expect(cutoverCall(kind, runtimeWithoutCutover(watched.db))).rejects.toMatchObject({ code: "not_ready" });
      expect(watched.writes).toEqual([]);
      expect(storeSnapshot(db)).toEqual(before);
    }
  });

  test("the simulated cutover refuses missing scope, wrong scope, incomplete writers and rollback before any write", async () => {
    const scenarios: readonly { readonly name: string; readonly value: unknown }[] = [
      { name: "missing", value: null },
      { name: "missing store scope", value: { ...simulatedCutover, store: undefined } },
      { name: "malformed store scope", value: { ...simulatedCutover, store: "simulated-project" } },
      { name: "other project", value: { ...simulatedCutover, store: { ...simulatedCutover.store, project: "other-project" } } },
      { name: "other database", value: { ...simulatedCutover, store: { ...simulatedCutover.store, database: "other-database" } } },
      { name: "wrong protocol", value: { ...simulatedCutover, protocol: "simulated-old-protocol" } },
      { name: "missing job", value: { ...simulatedCutover, writers: simulatedCutover.writers.slice(0, 2) } },
      { name: "unknown writer", value: { ...simulatedCutover, writers: [...simulatedCutover.writers, "simulated-unknown"] } },
      { name: "duplicate writer", value: { ...simulatedCutover, writers: [simulatedCutover.writers[0], simulatedCutover.writers[0], simulatedCutover.writers[2]] } },
      { name: "old writer not drained", value: { ...simulatedCutover, oldWritersDrained: false } },
      { name: "pre-hold rollback remains possible", value: { ...simulatedCutover, rollbackBlocked: false } },
    ];
    for (const { name, value } of scenarios) {
      for (const kind of ["archive", "legacy-restore", "modern-restore"] as const) {
        const db = await cutoverFixture(kind);
        const before = storeSnapshot(db);
        const watched = observed(db);
        let reads = 0;
        const simulate = simulatedCutoverReader(value);
        const rt = {
          ...runtimeWithoutCutover(watched.db),
          testOnlySimulatedHoldWriterCutover: async (reader: Pick<StateTransaction, "get">) => {
            reads++;
            return simulate(reader);
          },
        };
        await expect(cutoverCall(kind, rt)).rejects.toMatchObject({ code: "not_ready" });
        expect({ name, kind, reads }).toEqual({ name, kind, reads: 1 });
        expect(watched.writes).toEqual([]);
        expect(storeSnapshot(db)).toEqual(before);
      }
    }
  });

  test("an unavailable or malformed simulated reader cannot authorize writes", async () => {
    for (const reader of [
      async () => { throw new Error("unavailable"); },
      async () => ({ ready: true }) as unknown as boolean,
      async () => "true" as unknown as boolean,
    ]) {
      for (const kind of ["archive", "legacy-restore", "modern-restore"] as const) {
        const db = await cutoverFixture(kind);
        const before = storeSnapshot(db);
        const watched = observed(db);
        const rt = { ...runtimeWithoutCutover(watched.db), testOnlySimulatedHoldWriterCutover: reader };
        await expect(cutoverCall(kind, rt)).rejects.toMatchObject({ code: "not_ready" });
        expect(watched.writes).toEqual([]);
        expect(storeSnapshot(db)).toEqual(before);
      }
    }
  });

  test("the simulation hook is never consulted for a non-memory database adapter", async () => {
    for (const kind of ["archive", "legacy-restore", "modern-restore"] as const) {
      const db = await cutoverFixture(kind);
      const before = storeSnapshot(db);
      const watched = observed(db);
      const other: StateDatabase = {
        get: <T>(path: string) => watched.db.get<T>(path),
        listActions: (account, productionId) => watched.db.listActions(account, productionId),
        transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => watched.db.transaction(body),
      };
      let calls = 0;
      const rt = { ...runtimeWithoutCutover(other), testOnlySimulatedHoldWriterCutover: async () => { calls++; return true; } };
      await expect(cutoverCall(kind, rt)).rejects.toMatchObject({ code: "not_ready" });
      expect(calls).toBe(0);
      expect(watched.writes).toEqual([]);
      expect(storeSnapshot(db)).toEqual(before);
    }
  });

  test("a simulated cutover is rechecked inside Restore and cannot survive a simulated rollback", async () => {
    const db = await cutoverFixture("archive");
    let scenario: unknown = simulatedCutover;
    let reads = 0;
    let keys: string[] = [];
    const rt = {
      ...runtimeWithoutCutover(db),
      testOnlySimulatedHoldWriterCutover: async (reader: Pick<StateTransaction, "get">) => {
        reads++;
        keys = Object.keys(reader);
        return simulatedCutoverReader(scenario)(reader);
      },
    };
    expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
    expect(keys).toEqual(["get"]);
    scenario = { ...simulatedCutover, rollbackBlocked: false };
    const before = storeSnapshot(db);
    const watched = observed(db);
    await expect(restoreStudioProduction({ ...rt, db: watched.db }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    expect(reads).toBe(2);
    expect(watched.writes).toEqual([]);
    expect(storeSnapshot(db)).toEqual(before);
  });

  test("a legacy compatibility hold and visibility change commit or roll back together", async () => {
    const db = await cutoverFixture("legacy-restore", { staleSend: false });
    const before = storeSnapshot(db);
    const denied = observed(db);
    await expect(restoreStudioProduction(runtime(denied.db), ADDRESS, OWNER, async () => false)).rejects.toMatchObject({ code: "not_found" });
    expect(denied.writes).toEqual([]);
    expect(storeSnapshot(db)).toEqual(before);
    expect(await db.get(studioResumeHoldPath(ADDRESS))).toBeNull();
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
    const failing = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, productionId) => db.listActions(account, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        set: (path, value) => tx.set(path, value),
        delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("act failed"); tx.create(path, value); },
      })),
    });
    await expect(restoreStudioProduction(runtime(failing), ADDRESS, OWNER)).rejects.toThrow("act failed");
    expect(storeSnapshot(db)).toEqual(before);
    expect(await db.get(studioResumeHoldPath(ADDRESS))).toBeNull();
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
    expect(await restoreStudioProduction(runtime(db), ADDRESS, OWNER, async () => true)).toEqual({ changed: true });
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(false);
    expect(await db.get(studioResumeHoldPath(ADDRESS))).toMatchObject({ state: "held", source: { kind: "legacy_archive_entry" } });
    expect(await readStudioWorkFence(db, ADDRESS)).toMatchObject({ state: "paused" });
  });

  test("a legacy archive with a change send or review the indexes list is not given a compatibility hold: Restore names the work and writes nothing", async () => {
    // The hold is made from a readiness receipt and the fence alone. Held work does not recover, and a plan that does not compile cannot be
    // edited while held, so work still outstanding at Restore could never be settled afterwards: the hold is not made.
    const digest = `sha256:${"d".repeat(64)}`, id = studioReviewMediaId("review-h264-v2", digest);
    const root = `${productionPath}/reviewMedia/${id}`;
    const at = new Date(NOW).toISOString();
    const queuedReview = (tx: StateTransaction): void => {
      tx.set(root, { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, sourceDigest: digest, profile: "review-h264-v2", requestedAt: at, requestedBy: null });
      tx.set(`${root}/state/current`, { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: at, outputs: null, failure: null });
      writeStudioReviewWorkIndex(tx, ADDRESS, [id]);
    };
    const unconfirmed = {
      format: "studio-review-launch-v2", atMs: NOW - 5_000, attempts: 1, attemptId: "11111111-1111-4111-8111-111111111111", epoch: null,
      deadlineMs: NOW + 25_000, wireNonce: "22222222-2222-4222-8222-222222222222", consumed: false, delivery: "unconfirmed",
    };
    const legacyWith = async (seed: (tx: StateTransaction) => void): Promise<MemoryStateDatabase> => {
      const db = await cutoverFixture("legacy-restore", { staleSend: false });
      await db.transaction(async (tx) => { seed(tx); });
      return db;
    };
    const refused: readonly (readonly [string, MemoryStateDatabase, string])[] = [
      ["a change send in flight", await cutoverFixture("legacy-restore"), STUDIO_RESTORE_WORK_OUTSTANDING],
      ["a review queued", await legacyWith(queuedReview), STUDIO_RESTORE_WORK_OUTSTANDING],
      ["a review whose launch nothing shows ended", await legacyWith((tx) => { queuedReview(tx); tx.set(`${root}/launch/current`, unconfirmed); }), studioLaunchUnconfirmedMessage("Restore", [id])],
      ["a send index that cannot be read", await legacyWith((tx) => { tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v0", requestIds: [] }); }), STUDIO_RESTORE_WORK_OUTSTANDING],
      ["a review index that cannot be read", await legacyWith((tx) => { tx.set(studioReviewWorkIndexPath(ADDRESS), { format: "studio-review-work-index-v0", ids: [] }); }), STUDIO_RESTORE_WORK_OUTSTANDING],
    ];
    for (const [name, db, message] of refused) {
      const before = storeSnapshot(db), watched = observed(db);
      expect({ name, refusal: await refusalOf(() => restoreStudioProduction(runtime(watched.db), ADDRESS, OWNER)) }).toEqual({ name, refusal: { code: "busy", message } });
      expect({ name, writes: watched.writes }).toEqual({ name, writes: [] });
      expect(storeSnapshot(db)).toEqual(before);
      expect(await db.get(studioResumeHoldPath(ADDRESS))).toBeNull();
      expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
    }
    expect(studioLaunchUnconfirmedMessage("Restore", [id])).toContain(id);
    // Once the work is settled, the same archive is restored into its compatibility hold.
    const settled = await cutoverFixture("legacy-restore");
    await settled.transaction(async (tx) => { tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: [] }); });
    expect(await restoreStudioProduction(runtime(settled), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await settled.get(studioResumeHoldPath(ADDRESS))).toMatchObject({ state: "held", source: { kind: "legacy_archive_entry" } });
  });

  test("an archive the protocol made already has its hold: Restore looks for no outstanding work there, and only a compatibility hold is refused for it", async () => {
    const db = await cutoverFixture("modern-restore");
    expect(await db.get(studioChangeSendIndexPath(ADDRESS))).toEqual({ format: "studio-change-send-index-v1", requestIds: ["req_cutover"] });
    expect(await restoreStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await db.get(studioResumeHoldPath(ADDRESS))).toMatchObject({ state: "held", source: { kind: "archive_act" } });
  });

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
    const failing: StateDatabase = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path), listActions: (key, id) => db.listActions(key, id),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path), set: (path, value) => tx.set(path, value), delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("act failed"); tx.create(path, value); },
      })),
    });
    await expect(restoreStudioProduction(runtime(failing), ADDRESS, OWNER)).rejects.toThrow("act failed");
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
    expect(await records(db)).toEqual(before);
  });

  test("archive marker and immutable act roll back together on an event-write failure", async () => {
    const db = await fixture(); const before = await records(db);
    const failing: StateDatabase = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path), listActions: (key, id) => db.listActions(key, id),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path), set: (path, value) => tx.set(path, value), delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("act failed"); tx.create(path, value); },
      })),
    });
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
      tx.set(studioIndexPath(ACCOUNT), {
        format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
          { productionId: "earlier-index-only", createdAt: new Date(NOW - 20_000).toISOString() },
          { productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() },
          { productionId: "later-index-only", createdAt: new Date(NOW).toISOString() },
        ]
      });
    });
    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    expect((await readStudioListedProductions(db, ACCOUNT)).map((entry) => entry.productionId)).toEqual(["later-index-only", "earlier-index-only"]);
  });

  test("malformed archived entries never silently make hidden productions visible", async () => {
    const db = await fixture();
    await db.transaction(async (tx) => {
      tx.set(studioArchivedPath(ACCOUNT), {
        format: "studio-archived-v1", productions: [
          { productionId: ADDRESS.productionId, archivedAt: "not a date", archivedBy: OWNER },
        ]
      });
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
      tx.set(studioIndexPath(ACCOUNT), {
        format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
          { productionId: ADDRESS.productionId, createdAt: new Date(NOW - 10_000).toISOString() },
          { productionId: second.productionId, createdAt: new Date(NOW - 5_000).toISOString() },
        ]
      });
      tx.create(hostedProductionPath(ACCOUNT, second.productionId), { id: second.productionId, revision: 0, status: "active", state: { format: "fixture" }, updatedAtMs: NOW });
      tx.create(studioTitlePath(ACCOUNT, second.productionId), { format: STUDIO_TITLE_FORMAT, title: "The second film" });
      tx.create(productionBudgetPath(ACCOUNT, second.productionId), { ...BUDGET, spentMicros: 0 });
      tx.create(studioChangeSendReadinessPath(second), TEST_READINESS);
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

  test("a live agent claim blocks archive; a lapsed claim does not", async () => {
    for (const expiresAtMs of [NOW + 1_000, NOW - 500]) {
      const db = await fixture();
      const work = studioAgentWorkRecordSchema.parse({
        ...workFixture, productionId: ADDRESS.productionId, state: "running", executor: "assistant",
        lease: { owner: "assistant:client", claimId: "claim", epoch: 1, expiresAtMs }
      });
      const entry = { workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state };
      await db.transaction(async (tx) => {
        tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [entry] });
        tx.create(agentWorkPath(ADDRESS, work.workId), work);
      });
      await expectBusyWithoutWrites(db);
    }
    const db = await fixture();
    const lapsed = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: ADDRESS.productionId, state: "running", executor: "assistant",
      lease: { owner: "assistant:client", claimId: "claim", epoch: 1, expiresAtMs: NOW - 2_000 }
    });
    const entry = { workId: lapsed.workId, stageId: lapsed.stageId, kind: lapsed.kind, executor: lapsed.executor, state: lapsed.state };
    await db.transaction(async (tx) => {
      tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [entry] });
      tx.create(agentWorkPath(ADDRESS, lapsed.workId), lapsed);
    });
    expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await db.get(agentWorkPath(ADDRESS, lapsed.workId))).toEqual(lapsed);
  });

  test("a lapsed agent claim cannot finish, renew or be reclaimed while its production is archived", async () => {
    const db = await fixture();
    const lapsed = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: ADDRESS.productionId, state: "running", executor: "assistant",
      lease: { owner: "assistant:client", claimId: "claim", epoch: 1, expiresAtMs: NOW - 2_000 }
    });
    const entry = { workId: lapsed.workId, stageId: lapsed.stageId, kind: lapsed.kind, executor: lapsed.executor, state: lapsed.state };
    await db.transaction(async (tx) => {
      tx.set(productionPath, { id: ADDRESS.productionId, revision: 4, status: "active", state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null }, updatedAtMs: NOW });
      tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [entry] });
      tx.create(agentWorkPath(ADDRESS, lapsed.workId), lapsed);
    });
    expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    const lease = lapsed.lease!;
    const watched = observed(db);
    const rt = runtime(watched.db);
    await expect(finishAgentWork(rt, ADDRESS, { workId: lapsed.workId, lease, resultId: "late-result" })).rejects.toMatchObject({ name: "StudioWorkStopped", fence: { state: "archived" } });
    expect(await claimAgentWork(rt, ADDRESS, { workId: lapsed.workId, owner: lease.owner, taskFor: () => null })).toBeNull();
    expect(await claimAgentRunner(rt, ADDRESS)).toBeNull();
    await expect(renewAgentRunner(rt, ADDRESS, { executionNonce: "n".repeat(32), expiresAtMs: NOW + 60_000 })).rejects.toMatchObject({ name: "StudioWorkStopped", fence: { state: "archived" } });
    expect(watched.writes).toEqual([]);
    expect(await db.get(agentWorkPath(ADDRESS, lapsed.workId))).toEqual(lapsed);
  });

  test("an open reservation blocks archive even when its agent claim has lapsed", async () => {
    const db = await fixture();
    const lapsed = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: ADDRESS.productionId, state: "running", executor: "assistant",
      lease: { owner: "assistant:client", claimId: "claim", epoch: 1, expiresAtMs: NOW - 2_000 }
    });
    const entry = { workId: lapsed.workId, stageId: lapsed.stageId, kind: lapsed.kind, executor: lapsed.executor, state: lapsed.state };
    await db.transaction(async (tx) => {
      tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [entry] });
      tx.create(agentWorkPath(ADDRESS, lapsed.workId), lapsed);
      tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...BUDGET, reservedMicros: 50_000 });
    });
    await expectBusyWithoutWrites(db);
    expect(await db.get(agentWorkPath(ADDRESS, lapsed.workId))).toEqual(lapsed);
  });

  test("queued and held agent work does not block archive", async () => {
    const queued = studioAgentWorkRecordSchema.parse({ ...workFixture, productionId: ADDRESS.productionId });
    const held = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: ADDRESS.productionId, workId: `work_${"2".repeat(64)}`,
      state: "held", hold: { reason: "binding_unavailable", detail: "waiting for the binding" }
    });
    const db = await fixture();
    const entries = [queued, held].map((work) => ({ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }));
    await db.transaction(async (tx) => {
      tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: entries });
      tx.create(agentWorkPath(ADDRESS, queued.workId), queued);
      tx.create(agentWorkPath(ADDRESS, held.workId), held);
    });
    expect(await archiveStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await db.get(agentWorkPath(ADDRESS, held.workId))).toEqual(held);
  });

  test("a missing, malformed or contradictory agent record is not_ready", async () => {
    const live = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: ADDRESS.productionId, state: "running", executor: "assistant",
      lease: { owner: "assistant:client", claimId: "claim", epoch: 1, expiresAtMs: NOW + 1_000 }
    });
    const indexed = (state: string, executor: string | null) => ({ workId: live.workId, stageId: live.stageId, kind: live.kind, executor, state });
    const cases: { readonly entry: unknown; readonly record: unknown }[] = [
      { entry: indexed("running", "assistant"), record: null },
      { entry: indexed("running", "studio"), record: live },
      { entry: indexed("queued", null), record: live },
      { entry: indexed("running", "assistant"), record: { ...live, format: "broken" } },
    ];
    for (const { entry, record } of cases) {
      const db = await fixture();
      await db.transaction(async (tx) => {
        tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [entry] });
        if (record !== null) tx.create(agentWorkPath(ADDRESS, live.workId), record);
      });
      const before = await records(db);
      const watched = observed(db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
      expect(watched.writes).toEqual([]);
      expect(await records(db)).toEqual(before);
      expect(await db.get(agentWorkPath(ADDRESS, live.workId))).toEqual(record);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  test("unverified legacy Change coverage reports not_ready without changing work or money", async () => {
    const invalid = [
      null,
      { ...TEST_READINESS, sourceRevision: "not-a-revision" },
      { ...TEST_READINESS, verifiedAt: "not-a-date" },
      { ...TEST_READINESS, evidence: { kind: "legacy_inventory", writerDrain: "fixture://drain" } },
      { ...TEST_READINESS, format: "studio-change-send-readiness-v1" },
      { ...TEST_READINESS, coverage: { changeSends: true, reviewMedia: false } },
    ];
    for (const value of invalid) {
      const db = await fixture();
      const legacyMarkerPath = studioChangeSendPath(ACCOUNT, ADDRESS.productionId, "req_legacy");
      const legacyMarker = { format: "studio-change-request-sent-v1", state: "sending", claimId: "old-writer", expiresAtMs: NOW - 60_000 };
      await db.transaction(async (tx) => {
        if (value === null) tx.delete(studioChangeSendReadinessPath(ADDRESS));
        else tx.set(studioChangeSendReadinessPath(ADDRESS), value);
        tx.create(legacyMarkerPath, legacyMarker);
      });
      const before = await records(db);
      const watched = observed(db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({
        code: "not_ready",
        message: "Archive is unavailable until this production's existing work has been checked.",
      });
      expect(watched.writes).toEqual([]);
      expect(await db.get(legacyMarkerPath)).toEqual(legacyMarker);
      expect(await records(db)).toEqual(before);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  test("lost v2 coverage does not block a modern restore when the writer cutover is simulated", async () => {
    const db = await fixture();
    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    await db.transaction(async (tx) => { tx.delete(studioChangeSendReadinessPath(ADDRESS)); });
    const budgetBefore = await db.get(productionBudgetPath(ACCOUNT, ADDRESS.productionId));
    expect(await restoreStudioProduction(runtime(db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(false);
    expect(await db.get(productionBudgetPath(ACCOUNT, ADDRESS.productionId))).toEqual(budgetBefore);
  });

  test("an expired Change claim with no submitted operation is fenced before archive", async () => {
    const requestId = "req_archive_fence";
    const markerPath = studioChangeSendPath(ACCOUNT, ADDRESS.productionId, requestId);
    const marker = { format: "studio-change-request-sent-v1", state: "sending", claimId: "lapsed", expiresAtMs: NOW - 60_000 };
    const db = await fixture();
    await db.transaction(async (tx) => {
      tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: [requestId] });
      tx.set(markerPath, marker);
    });
    const before = await records(db);
    const watched = observed(db);
    expect(await archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(watched.reads).toContain(markerPath);
    expect(await records(db)).toEqual(before);
    expect(await db.get(markerPath)).toEqual({ format: "studio-change-request-sent-v1", state: "idle" });
    expect(await readStudioChangeSendIndex(db, ADDRESS)).toEqual([]);
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
  });

  test("an indexed Change whose marker is missing, idle or malformed is not_ready", async () => {
    const requestId = "req_archive_fence";
    const markerPath = studioChangeSendPath(ACCOUNT, ADDRESS.productionId, requestId);
    const index = { format: "studio-change-send-index-v1", requestIds: [requestId] };
    const cases: { readonly index: unknown; readonly marker: unknown }[] = [
      { index, marker: null },
      { index, marker: { format: "studio-change-request-sent-v1", state: "idle" } },
      { index, marker: { format: "broken", state: "sending", claimId: "x", expiresAtMs: NOW + 60_000 } },
      { index: { format: "broken", requestIds: [] }, marker: null },
    ];
    for (const { index: indexed, marker } of cases) {
      const db = await fixture();
      await db.transaction(async (tx) => {
        tx.set(studioChangeSendIndexPath(ADDRESS), indexed);
        if (marker !== null) tx.set(markerPath, marker);
      });
      const before = await records(db);
      const watched = observed(db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
      expect(watched.writes).toEqual([]);
      expect(await records(db)).toEqual(before);
      expect(await db.get(markerPath)).toEqual(marker);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  test("queued and running review derivations are busy even after a running lease lapses", async () => {
    const digest = `sha256:${"b".repeat(64)}`;
    const id = `rm_${createHash("sha256").update(`review-h264-v1\n${digest}`).digest("hex").slice(0, 40)}`;
    const record = { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1, sourceDigest: digest, profile: "review-h264-v1", requestedAt: new Date(NOW).toISOString(), requestedBy: null };
    const statePath = studioReviewWorkStatePath(ADDRESS, id);
    const queued = { schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: new Date(NOW).toISOString(), outputs: null, failure: null };
    const lapsed = { schemaVersion: 1, state: "running", attempt: 1, runner: "job", leaseUntil: new Date(NOW - 60_000).toISOString(), updatedAt: new Date(NOW - 60_000).toISOString(), outputs: null, failure: null };
    for (const state of [queued, lapsed]) {
      const db = await fixture();
      await db.transaction(async (tx) => {
        tx.set(studioReviewWorkIndexPath(ADDRESS), { format: "studio-review-work-index-v1", ids: [id] });
        tx.set(`${productionPath}/reviewMedia/${id}`, record);
        tx.set(statePath, state);
      });
      const before = await records(db);
      const watched = observed(db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(watched.writes).toEqual([]);
      expect(watched.reads).toContain(statePath);
      expect(await records(db)).toEqual(before);
      expect(await db.get(statePath)).toEqual(state);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  test("a failed, missing or malformed indexed review derivation is not_ready", async () => {
    const id = `rm_${"c".repeat(40)}`;
    const statePath = studioReviewWorkStatePath(ADDRESS, id);
    const index = { format: "studio-review-work-index-v1", ids: [id] };
    const failed = { schemaVersion: 1, state: "failed", attempt: 1, runner: "job", leaseUntil: null, updatedAt: new Date(NOW).toISOString(), outputs: null, failure: { code: "worker_unavailable", detail: "fixture" } };
    const cases: { readonly index: unknown; readonly state: unknown }[] = [
      { index, state: failed },
      { index, state: null },
      { index, state: { schemaVersion: 1, state: "bogus" } },
      { index: { format: "broken", ids: [] }, state: null },
    ];
    for (const { index: indexed, state } of cases) {
      const db = await fixture();
      await db.transaction(async (tx) => {
        tx.set(studioReviewWorkIndexPath(ADDRESS), indexed);
        if (state !== null) tx.set(statePath, state);
      });
      const before = await records(db);
      const watched = observed(db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
      expect(watched.writes).toEqual([]);
      expect(await records(db)).toEqual(before);
      expect(await db.get(statePath)).toEqual(state);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
    }
  });

  for (const damage of ["missing record", "wrong production", "wrong digest", "malformed claim", "invalid timestamp"] as const) {
    test(`archive refuses stale indexed review work with ${damage}`, async () => {
      const db = await fixture();
      let now = NOW;
      const world = await reviewWorld(db, async () => { }, () => now);
      const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
      try {
        const request = await requestStudioReviewMedia(rt, ADDRESS, world.source, null);
        const path = `${productionPath}/reviewMedia/${request.id}`;
        const record = await db.get<Record<string, unknown>>(path);
        await db.transaction(async (tx) => {
          if (damage === "missing record") tx.delete(path);
          if (damage === "wrong production") tx.set(path, { ...record, productionId: "another-film" });
          if (damage === "wrong digest") tx.set(path, { ...record, sourceDigest: `sha256:${"f".repeat(64)}` });
          if (damage === "malformed claim") tx.set(`${path}/claim/current`, { schemaVersion: 1, generation: "broken" });
          if (damage === "invalid timestamp") tx.set(studioReviewWorkStatePath(ADDRESS, request.id), { ...request.state, updatedAt: "2026-02-30T00:00:00Z" });
        });
        now += 62_001;
        const watched = observed(db);
        await expect(archiveStudioProduction({ ...rt, db: watched.db }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
        expect(watched.writes).toEqual([]);
        expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([request.id]);
        expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
      } finally {
        await rm(world.dir, { recursive: true, force: true });
      }
    });
  }

  test("a real derivation queued after archive lists its work makes archive busy", async () => {
    const db = await fixture();
    const world = await reviewWorld(db, async () => { });
    try {
      const queued: string[] = [];
      const race = raceAfterListing(db, async () => {
        queued.push((await requestStudioReviewMedia(world.rt, ADDRESS, world.source, null)).id);
      });
      const watched = observed(race.db);
      await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(race.calls()).toBe(1);
      expect(watched.writes).toEqual([]);
      const id = queued[0]!;
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, id))).toMatchObject({ state: "queued" });
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([id]);
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("a real queued and running derivation blocks archive until its worker finishes", async () => {
    const db = await fixture();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let now = NOW;
    const world = await reviewWorld(db, async () => { entered.resolve(); await release.promise; }, () => now);
    let worker: Promise<StudioReviewMediaState> | null = null;
    try {
      const requested = await requestStudioReviewMedia(world.rt, ADDRESS, world.source, null);
      expect(world.starts).toEqual([requested.id]);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([requested.id]);
      await expectBusyWithoutWrites(db);
      worker = runStudioReviewMedia(world.rt, ADDRESS, requested.id, { runner: "archive-test" });
      await entered.promise;
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, requested.id))).toMatchObject({ state: "running" });
      await expectBusyWithoutWrites(db);
      release.resolve();
      expect((await worker).state).toBe("finished");
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
      await expectBusyWithoutWrites(db);
      now = await afterReviewPermits(db, now);
      expect(await archiveStudioProduction(world.rt, ADDRESS, OWNER)).toEqual({ changed: true });
    } finally {
      release.resolve();
      if (worker !== null) await worker.catch(() => undefined);
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("capacity cleanup never fails review jobs whose launches were accepted", async () => {
    const db = await fixture();
    let now = NOW;
    const world = await reviewWorld(db, async () => { }, () => now);
    const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
    try {
      const ids: string[] = [];
      for (let version = 1; version <= STUDIO_REVIEW_WORK_MAX; version++) {
        const request = await requestStudioReviewMedia(rt, ADDRESS, { ...world.source, version, label: `Version ${version}` }, null);
        expect(request.started).toBe(true);
        ids.push(request.id);
      }
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toHaveLength(STUDIO_REVIEW_WORK_MAX);
      const next = { ...world.source, version: STUDIO_REVIEW_WORK_MAX + 1, label: "Next version" };
      for (const age of [62_001, 7_200_001]) {
        now = NOW + age;
        await expect(requestStudioReviewMedia(rt, ADDRESS, next, null)).rejects.toBeInstanceOf(StudioReviewWorkFullError);
      }
      const first = [...ids].sort()[0]!;
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, first))).toMatchObject({ state: "queued" });
      expect((await runStudioReviewMedia(rt, ADDRESS, first, { runner: "accepted-late" })).state).toBe("finished");
      expect((await requestStudioReviewMedia(rt, ADDRESS, next, null)).started).toBe(true);
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("a real failed derivation releases its archive obligation", async () => {
    const db = await fixture();
    let now = NOW;
    const world = await reviewWorld(db, async () => { throw new Error("derive failed"); }, () => now);
    try {
      const requested = await requestStudioReviewMedia(world.rt, ADDRESS, world.source, null);
      await expectBusyWithoutWrites(db);
      expect((await runStudioReviewMedia(world.rt, ADDRESS, requested.id, { runner: "failing" })).state).toBe("failed");
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
      await expectBusyWithoutWrites(db);
      now = await afterReviewPermits(db, now);
      expect(await archiveStudioProduction(world.rt, ADDRESS, OWNER)).toEqual({ changed: true });
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });
  for (const source of ["absent", "object", "staged-object", "accepted", "racing-launch", "racing-grant", "racing-attempt"] as const) {
    test(`archive handles a legacy source-less queued review with ${source}`, async () => {
      const db = await fixture();
      const world = await reviewWorld(db, async () => { });
      const input = { ...world.source, version: 1, label: `Legacy ${source}` };
      const bytes = Buffer.from(canonicalStateJson(input));
      const digest = `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
      const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${digest}`).digest("hex").slice(0, 40)}`;
      const path = `${productionPath}/reviewMedia/${id}`;
      const updatedAt = new Date(NOW - 120_000).toISOString();
      try {
        await db.transaction(async (tx) => {
          tx.create(path, {
            schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: input.stageId, version: input.version,
            sourceDigest: digest, profile: REVIEW_PROFILE_ID, requestedAt: updatedAt, requestedBy: null
          });
          tx.create(studioReviewWorkStatePath(ADDRESS, id), {
            schemaVersion: 1, state: "queued", attempt: 0, runner: null,
            leaseUntil: null, updatedAt, outputs: null, failure: null
          });
          tx.set(studioReviewWorkIndexPath(ADDRESS), { format: "studio-review-work-index-v1", ids: [id] });
          if (source === "accepted") tx.create(`${path}/launch/current`, { format: "studio-review-launch-v1", atMs: NOW - 120_000, attempts: 1 });
        });
        if (source === "object") {
          const hex = digest.slice(7);
          await world.driver.upload("archive-review", `store-v2/sha256/${hex.slice(0, 2)}/${hex}`, bytes, { contentType: "application/json" });
        }
        if (source === "staged-object") {
          const name = studioReviewSourceStagingObjectName({ ...ADDRESS, unitId: `review-media/${input.stageId}`, operation: id }, digest);
          await world.driver.upload("archive-review", name, bytes, { contentType: "application/json" });
        }
        const staging = world.store.staging!;
        let raced = false;
        const raceStore: StudioMediaStore = {
          ...world.store, staging: {
            ...staging, async sourceMetadata(name) {
              const metadata = await staging.sourceMetadata!(name);
              if (!raced && source.startsWith("racing-")) {
                raced = true;
                await db.transaction(async (tx) => {
                  if (source === "racing-launch") tx.create(`${path}/launch/current`, { format: "studio-review-launch-v1", atMs: NOW, attempts: 1 });
                  if (source === "racing-grant") tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId), { digest, productionId: ADDRESS.productionId });
                  if (source === "racing-attempt") {
                    tx.create(`${path}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", token: "new-attempt", phase: "uploading" });
                    tx.set(studioReviewWorkStatePath(ADDRESS, id), {
                      schemaVersion: 1, state: "queued", attempt: 0, runner: null,
                      leaseUntil: null, updatedAt: new Date(NOW).toISOString(), outputs: null, failure: null
                    });
                  }
                });
              }
              return metadata;
            }
          }
        };
        const rt = { ...world.rt, media: { ...world.rt.media, store: raceStore } };
        expect(await db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId))).toBeNull();
        await expect(archiveStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        if (source === "absent") {
          expect(await db.get(studioReviewWorkStatePath(ADDRESS, id))).toMatchObject({ state: "failed", failure: { code: "source_missing" } });
          expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
          expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
          expect(world.starts).toEqual([]);
        } else {
          expect(await db.get(studioReviewWorkStatePath(ADDRESS, id))).toMatchObject({ state: "queued" });
          expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([id]);
          await expect(archiveStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        }
      } finally {
        await rm(world.dir, { recursive: true, force: true });
      }
    });
  }


  for (const failure of ["throw", "halt"] as const) {
    test(`archive recovers an obsolete review request whose source upload ${failure === "throw" ? "failed" : "never began"}`, async () => {
      const db = await fixture();
      let derives = 0, now = NOW;
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      const world = await reviewWorld(db, async () => { derives++; }, () => now);
      const firstSource = { ...world.source, version: 1, label: "Version 1" };
      const digest = `sha256:${createHash("sha256").update(canonicalStateJson(firstSource)).digest("hex")}`;
      const id = `rm_${createHash("sha256").update(`${REVIEW_PROFILE_ID}\n${digest}`).digest("hex").slice(0, 40)}`;
      const staging = world.store.staging!;
      const store: StudioMediaStore = {
        ...world.store, staging: {
          ...staging, async stageSource(owner, bytes, mediaType, guard, attemptToken) {
            if (owner.operation === id) {
              entered.resolve();
              if (failure === "halt") await release.promise;
              else throw new Error("source upload failed");
            }
            return staging.stageSource!(owner, bytes, mediaType, guard, attemptToken);
          },
        },
      };
      const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
      const faulting: StudioReviewRuntime = { ...rt, media: { ...rt.media, store } };
      const producer = requestStudioReviewMedia(faulting, ADDRESS, firstSource, null);
      try {
        await entered.promise;
        if (failure === "throw") {
          await expect(producer).rejects.toThrow("source upload failed");
          expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
        } else {
          expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([id]);
          await expect(archiveStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        }
        for (const version of [2, 3]) {
          const request = await requestStudioReviewMedia(rt, ADDRESS, { ...world.source, version, label: `Version ${version}` }, null);
          expect((await runStudioReviewMedia(rt, ADDRESS, request.id, { runner: `new-${version}` })).state).toBe("finished");
        }
        now = NOW + 62_000;
        if (failure === "halt") {
          await expect(archiveStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
          expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([id]);
        }
        now++;
        expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
        expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
        expect(await db.get(studioReviewWorkStatePath(ADDRESS, id))).toMatchObject({ state: "failed" });
        const starts = [...world.starts], derived = derives;
        release.resolve();
        if (failure === "halt") await expect(producer).rejects.toThrow();
        expect(world.starts).toEqual(starts);
        expect((await runStudioReviewMedia(rt, ADDRESS, id, { runner: "late" })).state).toBe("failed");
        expect(derives).toBe(derived);
        const hex = digest.slice("sha256:".length);
        expect(await world.driver.stat("archive-review", `store-v2/sha256/${hex.slice(0, 2)}/${hex}`)).toBeNull();
        expect(await db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
        expect(await db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId))).toBeNull();
        expect(await db.get(hostedArtifactSourceGrantPath(ACCOUNT, digest, { ...ADDRESS, unitId: `review-media/${firstSource.stageId}`, operation: id }))).toBeNull();
      } finally {
        release.resolve();
        await producer.catch(() => undefined);
        await rm(world.dir, { recursive: true, force: true });
      }
    });
  }

  test("an upload paused before atomic source ownership cannot grant access after archive", async () => {
    const db = await fixture();
    let transactions = 0, now = NOW;
    const world = await reviewWorld(db, async () => { }, () => now);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const held: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        if (++transactions === 1) {
          entered.resolve();
          await release.promise;
        }
        return db.transaction(body);
      },
    };
    const store = createStudioMediaStore({
      db: held, driver: world.driver, bucket: "archive-review", cacheDir: world.dir, clock: () => now, maxClockSkewMs: 1_000,
      probe: async (_source, _type, boundary) => {
        if (boundary) { await boundary.authorize(); boundary.signal().throwIfAborted(); await boundary.complete?.(); }
        return { durationSeconds: 6 };
      },
    });
    const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
    const producer = requestStudioReviewMedia({ ...rt, media: { ...rt.media, store } }, ADDRESS, world.source, null);
    try {
      await entered.promise;
      const [id] = await readStudioReviewWorkIndex(db, ADDRESS);
      const digest = `sha256:${createHash("sha256").update(canonicalStateJson(world.source)).digest("hex")}`;
      const grant = hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId);
      const sourceGrant = hostedArtifactSourceGrantPath(ACCOUNT, digest, { ...ADDRESS, unitId: `review-media/${world.source.stageId}`, operation: id! });
      expect(await db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
      expect(await db.get(grant)).toBeNull();
      now += 62_001;
      expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
      release.resolve();
      await expect(producer).rejects.toThrow();
      expect(await db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
      expect(await db.get(grant)).toBeNull();
      expect(await db.get(sourceGrant)).toBeNull();
      expect(world.starts).toEqual([]);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
    } finally {
      release.resolve();
      await producer.catch(() => undefined);
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("a delayed launch stays busy until its worker finishes before archive", async () => {
    const db = await fixture();
    let derives = 0, now = NOW;
    const world = await reviewWorld(db, async () => { derives++; }, () => now);
    const checkpoint = Promise.withResolvers<StudioMediaLaunch>(), release = Promise.withResolvers<void>();
    const workerStates: StudioReviewMediaState[] = [], starts: string[] = [], dispositions: string[] = [];
    const rt: StudioReviewRuntime = world.rt;
    const producerRuntime: StudioReviewRuntime = {
      ...rt, media: {
        ...rt.media, jobs: {
          async start(target) {
            await target.authorize();
            starts.push(target.id);
            checkpoint.resolve(target);
            await release.promise;
            workerStates.push(await runStudioReviewMedia(rt, ADDRESS, target.id, {
              runner: "late-launch", launchAttempt: target.attemptId, epoch: target.epoch,
              onDisposition: (status) => dispositions.push(status),
            }));
            return true;
          },
        },
      },
    };
    const producer = requestStudioReviewMedia(producerRuntime, ADDRESS, world.source, null);
    try {
      const target = await Promise.race([checkpoint.promise, producer.then(() => { throw new Error("launch never reached its permit"); })]);
      const id = target.id;
      const sourceDigest = `sha256:${createHash("sha256").update(canonicalStateJson(world.source)).digest("hex")}`;
      const sourceGrant = hostedArtifactProductionGrantPath(ACCOUNT, sourceDigest, ADDRESS.productionId);
      const beforeGrant = await db.get(sourceGrant);
      expect(beforeGrant).not.toBeNull();
      const watched = observed(db);
      await expect(archiveStudioProduction({ ...rt, db: watched.db }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(watched.writes).toEqual([]);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([id]);
      release.resolve();
      expect((await producer).started).toBe(true);
      expect(starts).toEqual([id]);
      expect(workerStates).toHaveLength(1);
      expect(workerStates[0]!.state).toBe("finished");
      expect(dispositions).toEqual(["claimed"]);
      expect(derives).toBe(1);
      expect(await db.get(sourceGrant)).toEqual(beforeGrant);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
      await expectBusyWithoutWrites(db);
      now = await afterReviewPermits(db, now);
      expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
      expect(await restoreStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
      const stopped = observed(db);
      const restored = await runStudioReviewMedia({ ...rt, db: stopped.db }, ADDRESS, id, {
        runner: "after-restore", launchAttempt: target.attemptId, epoch: target.epoch,
        onDisposition: (status) => dispositions.push(status),
      });
      expect(restored.state).toBe("finished");
      expect(dispositions).toEqual(["claimed", "busy"]);
      expect(stopped.writes).toEqual([]);
      expect(derives).toBe(1);
    } finally {
      release.resolve();
      await producer.catch(() => undefined);
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("an unconfirmed review launch is named in what Archive refuses with, so an operator can find the ticket", async () => {
    const db = await fixture();
    const world = await reviewWorld(db, async () => undefined);
    try {
      const { id } = await requestStudioReviewMedia(world.rt, ADDRESS, world.source, null);
      expect(world.starts).toEqual([id]);
      // The launch was sent, no worker has claimed it, and nothing shows that its execution ended: Archive refuses and says which review.
      const refusal = await refusalOf(() => archiveStudioProduction(world.rt, ADDRESS, OWNER));
      expect(refusal).toEqual({ code: "busy", message: studioLaunchUnconfirmedMessage("Archive", [id]) });
      expect(refusal.message).toContain(id);
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  for (const replacement of ["requeue", "claim"] as const) {
    test(`archive does not abandon review work that gains a concurrent ${replacement}`, async () => {
      const db = await fixture();
      const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      let now = NOW;
      const world = await reviewWorld(db, async () => { entered.resolve(); await release.promise; }, () => now);
      const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
      let worker: Promise<StudioReviewMediaState> | null = null;
      try {
        const first = await requestStudioReviewMedia(rt, ADDRESS, world.source, null);
        now += 62_001;
        const race = raceAfterListing(db, async () => {
          if (replacement === "requeue") {
            await requestStudioReviewMedia(rt, ADDRESS, world.source, null);
          } else {
            worker = runStudioReviewMedia(rt, ADDRESS, first.id, { runner: "concurrent" });
            await entered.promise;
          }
        });
        await expect(archiveStudioProduction({ ...rt, db: race.db }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
        expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([first.id]);
        expect(await db.get(studioReviewWorkStatePath(ADDRESS, first.id))).toMatchObject({ state: replacement === "requeue" ? "queued" : "running" });
        expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
      } finally {
        release.resolve();
        if (worker !== null) await worker;
        await rm(world.dir, { recursive: true, force: true });
      }
    });
  }

  test("an accepted review stays busy despite a slow writer and fast archive clock", async () => {
    const db = await fixture();
    let now = NOW;
    const world = await reviewWorld(db, async () => { }, () => now - 1_000);
    try {
      const writer: StudioReviewRuntime = world.rt;
      const request = await requestStudioReviewMedia(writer, ADDRESS, world.source, null);
      now += 60_000;
      const archiver: StudioRuntime = { ...runtime(db), clock: () => now + 1_000 };
      await expect(archiveStudioProduction(archiver, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([request.id]);
      now++;
      await expect(archiveStudioProduction(archiver, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([request.id]);
      expect((await runStudioReviewMedia(writer, ADDRESS, request.id, { runner: "late" })).state).toBe("finished");
      expect(await archiveStudioProduction(archiver, ADDRESS, OWNER)).toEqual({ changed: true });
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("a fresh review keeps older stale work intact until the fresh worker finishes", async () => {
    const db = await fixture();
    let now = NOW, derives = 0;
    const world = await reviewWorld(db, async () => { derives++; }, () => now);
    const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
    try {
      const old = await requestStudioReviewMedia(rt, ADDRESS, { ...world.source, version: 1 }, null);
      now += 62_001;
      const fresh = await requestStudioReviewMedia(rt, ADDRESS, { ...world.source, version: 2 }, null);
      const oldLaunchPath = `${productionPath}/reviewMedia/${old.id}/launch/current`;
      const originalLaunch = await db.get<{ attemptId: string; wireNonce: string }>(oldLaunchPath);
      if (originalLaunch === null) throw new Error("missing original review launch");
      const oldState = await db.get(studioReviewWorkStatePath(ADDRESS, old.id));
      const freshState = await db.get(studioReviewWorkStatePath(ADDRESS, fresh.id));
      const watched = observed(db);
      await expect(archiveStudioProduction({ ...rt, db: watched.db }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expectOnlyReviewLaunchBookkeeping(watched.writes, old.id);
      const retry = await db.get<{ attemptId: string; wireNonce: string }>(oldLaunchPath);
      expect(retry?.attemptId).toBe(originalLaunch.attemptId);
      expect(retry?.wireNonce).not.toBe(originalLaunch.wireNonce);
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, old.id))).toEqual(oldState);
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, fresh.id))).toEqual(freshState);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
      expect(await db.get(`${productionPath}/studioWork/resumeHold`)).toBeNull();
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([old.id, fresh.id].sort());
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, old.id))).toMatchObject({ state: "queued" });
      expect((await runStudioReviewMedia(rt, ADDRESS, fresh.id, { runner: "fresh" })).state).toBe("finished");
      await expect(archiveStudioProduction(rt, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([old.id]);
      const dispositions: string[] = [];
      expect((await runStudioReviewMedia(rt, ADDRESS, old.id, {
        runner: "old", launchAttempt: originalLaunch.attemptId, epoch: null, onDisposition: (status) => dispositions.push(status),
      })).state).toBe("finished");
      expect(dispositions).toEqual(["claimed"]);
      expect(derives).toBe(2);
      const duplicate = observed(db);
      await runStudioReviewMedia({ ...rt, db: duplicate.db }, ADDRESS, old.id, {
        runner: "duplicate", launchAttempt: originalLaunch.attemptId, epoch: null, onDisposition: (status) => dispositions.push(status),
      });
      expect(dispositions).toEqual(["claimed", "busy"]);
      expect(duplicate.writes).toEqual([]);
      expect(derives).toBe(2);
      now = await afterReviewPermits(db, now);
      expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
      expect(await restoreStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
      const oldEpoch = observed(db);
      await runStudioReviewMedia({ ...rt, db: oldEpoch.db }, ADDRESS, old.id, {
        runner: "old-epoch", launchAttempt: originalLaunch.attemptId, epoch: null, onDisposition: (status) => dispositions.push(status),
      });
      expect(dispositions).toEqual(["claimed", "busy", "busy"]);
      expect(oldEpoch.writes).toEqual([]);
      expect(derives).toBe(2);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("archive never abandons a queued state with a committed review claim", async () => {
    const db = await fixture();
    let now = NOW;
    const world = await reviewWorld(db, async () => { }, () => now);
    const staging = world.store.staging!;
    const store: StudioMediaStore = { ...world.store, staging: { ...staging, async promote() { return null; } } };
    const rt: StudioReviewRuntime = { ...world.rt, clock: () => now, media: { ...world.rt.media, store } };
    try {
      const request = await requestStudioReviewMedia(rt, ADDRESS, world.source, null);
      const pending = await runStudioReviewMedia(rt, ADDRESS, request.id, { runner: "committing" });
      expect(pending.state).toBe("running");
      const claimPath = `${productionPath}/reviewMedia/${request.id}/claim/current`;
      const committed = await db.get<{ readonly committed?: unknown }>(claimPath);
      expect(committed?.committed).toBeDefined();
      await db.transaction(async (tx) => {
        tx.set(studioReviewWorkStatePath(ADDRESS, request.id), { ...pending, state: "queued", attempt: 0, runner: null, leaseUntil: null });
      });
      const queued = await db.get(studioReviewWorkStatePath(ADDRESS, request.id));
      now += 62_001;
      const watched = observed(db);
      await expect(archiveStudioProduction({ ...rt, db: watched.db }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expectOnlyReviewLaunchBookkeeping(watched.writes, request.id);
      expect(await db.get(studioReviewWorkStatePath(ADDRESS, request.id))).toEqual(queued);
      expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
      expect(await db.get(`${productionPath}/studioWork/resumeHold`)).toBeNull();
      expect(await db.get(claimPath)).toEqual(committed);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([request.id]);
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("archive pages abandoned review jobs without exceeding the write budget", async () => {
    const db = await fixture();
    let now = NOW;
    const world = await reviewWorld(db, async () => { }, () => now);
    const rt: StudioReviewRuntime = { ...world.rt, clock: () => now };
    const staging = world.store.staging!;
    const allEntered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let entered = 0;
    const pending: Promise<unknown>[] = [];
    const stalled: StudioReviewRuntime = {
      ...rt, media: {
        ...rt.media, store: {
          ...world.store, staging: {
            ...staging, async stageSource(owner, bytes, mediaType, guard, attemptToken) {
              if (++entered === STATE_MUTATION_MAX_DOCUMENTS + 1) allEntered.resolve();
              await release.promise;
              return staging.stageSource!(owner, bytes, mediaType, guard, attemptToken);
            },
          },
        },
      },
    };
    const batches: number[] = [];
    const counted: StateDatabase = wrapSimulatedMemoryDatabase(db, {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
        let writes = 0;
        const result = await body({
          get: <V>(path: string) => tx.get<V>(path),
          create: (path, value) => { writes++; tx.create(path, value); },
          set: (path, value) => { writes++; tx.set(path, value); },
          delete: (path) => { writes++; tx.delete(path); },
        });
        if (writes) batches.push(writes);
        return result;
      }),
    });
    try {
      for (let version = 1; version <= STATE_MUTATION_MAX_DOCUMENTS + 1; version++) {
        pending.push(requestStudioReviewMedia(stalled, ADDRESS, { ...world.source, version, label: `Version ${version}` }, null).catch((error) => error));
      }
      await allEntered.promise;
      const ids = await readStudioReviewWorkIndex(db, ADDRESS);
      expect(ids).toHaveLength(STATE_MUTATION_MAX_DOCUMENTS + 1);
      now += 62_001;
      await db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), { ...BUDGET, reservedMicros: 1 }); });
      await expect(archiveStudioProduction({ ...rt, db: counted }, ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
      expect(batches).toEqual([]);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toHaveLength(STATE_MUTATION_MAX_DOCUMENTS + 1);
      await db.transaction(async (tx) => { tx.set(productionBudgetPath(ACCOUNT, ADDRESS.productionId), BUDGET); });
      expect(await archiveStudioProduction({ ...rt, db: counted }, ADDRESS, OWNER)).toEqual({ changed: true });
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
      expect(batches).toContain(STATE_MUTATION_MAX_DOCUMENTS);
      expect(batches).toContain(3);
      expect(batches.every((size) => size <= STATE_MUTATION_MAX_DOCUMENTS)).toBe(true);
      for (const id of ids) expect(await db.get(studioReviewWorkStatePath(ADDRESS, id))).toMatchObject({ state: "failed" });
    } finally {
      release.resolve();
      await Promise.all(pending);
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("an archived production cannot accept a new review request", async () => {
    const db = await fixture();
    const world = await reviewWorld(db, async () => { });
    try {
      await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
      const watched = observed(db);
      await expect(requestStudioReviewMedia({ ...world.rt, db: watched.db }, ADDRESS, world.source, null)).rejects.toMatchObject({ name: "StudioWorkStopped", fence: { state: "archived" } });
      expect(watched.writes).toEqual([]);
      expect(world.starts).toEqual([]);
      expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
    } finally {
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("a legacy unindexed worker cannot write output after archive", async () => {
    const db = await fixture();
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    let now = NOW;
    const world = await reviewWorld(db, async () => { entered.resolve(); await release.promise; }, () => now);
    let worker: Promise<StudioReviewMediaState> | null = null;
    try {
      const requested = await requestStudioReviewMedia(world.rt, ADDRESS, world.source, null);
      worker = runStudioReviewMedia(world.rt, ADDRESS, requested.id, { runner: "legacy" });
      await entered.promise;
      // An older writer could have left this running job out of the active index.
      await db.transaction(async (tx) => { tx.delete(studioReviewWorkIndexPath(ADDRESS)); });
      await expectBusyWithoutWrites(db);
      now = await afterReviewPermits(db, now);
      now = await afterReviewLease(db, requested.id, now);
      expect(await archiveStudioProduction(world.rt, ADDRESS, OWNER)).toEqual({ changed: true });
      release.resolve();
      const stopped = await worker;
      expect(stopped.state).toBe("running");
      expect(stopped.outputs).toBeNull();
      const digest = `sha256:${createHash("sha256").update("archive review copy").digest("hex")}`;
      expect(await db.get(hostedArtifactPath(ACCOUNT, digest))).toBeNull();
      expect(await db.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, ADDRESS.productionId))).toBeNull();
    } finally {
      release.resolve();
      if (worker !== null) await worker.catch(() => undefined);
      await rm(world.dir, { recursive: true, force: true });
    }
  });

  test("a legacy committed worker cannot finish after archive while promotion is pending", async () => {
    const db = await fixture();
    let now = NOW;
    const world = await reviewWorld(db, async () => { }, () => now);
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
    const staging = world.store.staging!;
    let paused = false;
    const store: StudioMediaStore = {
      ...world.store, staging: {
        ...staging, async promote(...args) {
          if (!paused) { paused = true; entered.resolve(); await release.promise; }
          return staging.promote(...args);
        },
      },
    };
    const rt: StudioReviewRuntime = { ...world.rt, media: { ...world.rt.media, store } };
    let worker: Promise<StudioReviewMediaState> | null = null;
    try {
      const requested = await requestStudioReviewMedia(rt, ADDRESS, world.source, null);
      worker = runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "legacy" });
      await entered.promise;
      const root = `${productionPath}/reviewMedia/${requested.id}`;
      expect(await db.get(`${root}/claim/current`)).toHaveProperty("committed");
      await db.transaction(async (tx) => { tx.delete(studioReviewWorkIndexPath(ADDRESS)); });
      await expectBusyWithoutWrites(db);
      now = await afterReviewPermits(db, now);
      now = await afterReviewLease(db, requested.id, now);
      expect(await archiveStudioProduction(rt, ADDRESS, OWNER)).toEqual({ changed: true });
      release.resolve();
      const stopped = await worker;
      expect(stopped.state).toBe("running");
      expect(stopped.outputs).toBeNull();
      expect(await db.get(`${root}/promotion/${String(1).padStart(20, "0")}`)).toBeNull();
      const replay = await runStudioReviewMedia(rt, ADDRESS, requested.id, { runner: "after-archive" });
      expect(replay).toEqual(stopped);
    } finally {
      release.resolve();
      if (worker !== null) await worker.catch(() => undefined);
      await rm(world.dir, { recursive: true, force: true });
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
        await repository.enqueue({
          productionId: ADDRESS.productionId, expectedRevision: current.revision, nextStatus: "active", nextState: current.state,
          action: { id: `new-gate-${call}`, kind: "studio.gate", paid: false, payload: {} }
        });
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
      await repo.enqueue({
        productionId: ADDRESS.productionId, expectedRevision: current.revision, nextStatus: "active", nextState: current.state,
        action: { id: "new-work", kind: "studio.generate", paid: false, payload: {} }
      });
    });
    const watched = observed(race.db);
    await expect(archiveStudioProduction(runtime(watched.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "busy" });
    expect(watched.writes).toEqual([]);
    expect(await db.get(hostedActionPath(ACCOUNT, "new-work"))).toMatchObject({ status: "pending" });
    expect(await db.get(studioArchivedPath(ACCOUNT))).toBeNull();
  });

  test("a claimed Change blocks archive until its real send finishes, without changing financial records", async () => {
    const db = new MemoryStateDatabase();
    const entered = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    const text = 'Replace "Energy storage" with "Battery storage"';
    const interpreter = {
      ...scriptedInterpreter(async () => {
        entered.resolve();
        await resume.promise;
        return literalReplace(text, STARTER_SCRIPT);
      }),
      quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
    };
    const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreter));
    const productionId = await seedStarterFixture(rt, CHANGE_OWNER.accountId, "Archive and Change", "archive-sending-first");
    const address = { accountId: CHANGE_OWNER.accountId, productionId };
    await seedReadiness(db, address);
    const quoted = await quoteStudioChange(rt, address, { person: CHANGE_OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text });
    if (quoted.kind !== "quoted") throw new Error("expected a quote");
    const budgetBefore = await db.get(productionBudgetPath(address.accountId, productionId));
    expect(budgetBefore).toMatchObject({ reservedMicros: 0 });
    const ledgerBefore = await readOperationLedger(db, address.accountId, productionId);
    const sending = Promise.withResolvers<StudioChangeSendResult>();
    const race = raceAfterListing(db, async (call) => {
      if (call !== 1) throw new Error("unexpected second action scan");
      void sendStudioChange(rt, address, { person: CHANGE_OWNER, requestId: quoted.requestId }).then(sending.resolve, sending.reject);
      await Promise.race([entered.promise, sending.promise.then(() => { throw new Error("send finished before its claim could be inspected"); })]);
    });
    const watched = observed(race.db);
    const archive = archiveStudioProduction(withSimulatedHoldWriterCutover(runtimeOver(watched.db, interpreter)), address, CHANGE_OWNER);
    await Promise.race([entered.promise, archive.then(() => { throw new Error("archive finished before the send claim"); })]);
    try {
      const markerPath = studioChangeSendPath(address.accountId, productionId, quoted.requestId);
      const indexPath = studioChangeSendIndexPath(address);
      const budgetPath = productionBudgetPath(address.accountId, productionId);
      const paths = [markerPath, indexPath, budgetPath, hostedProductionPath(address.accountId, productionId)];
      const before = await Promise.all(paths.map((path) => db.get(path)));
      expect(before[0]).toMatchObject({ state: "sending" });
      expect(await readStudioChangeSendIndex(db, address)).toEqual([quoted.requestId]);
      const actions = await db.listActions(hostedAccountKey(address.accountId), productionId);
      expect(actions.some((action) => action.kind === STUDIO_INTERPRET_ACTION_KIND)).toBe(false);
      const now = (rt.clock ?? Date.now)();
      expect(actions.every((action) => action.kind === STUDIO_GATE_ACTION_KIND &&
        (action.status === "pending" || (action.status === "running" && !action.paid && action.expiresAtMs !== null &&
          action.expiresAtMs <= now - rt.maxClockSkewMs)))).toBe(true);
      expect((await readAgentWorkIndex(db, address)).open.some((work) => work.state === "running")).toBe(false);
      await expect(archive).rejects.toMatchObject({ code: "busy" });
      expect(race.calls()).toBe(1);
      expect(watched.writes).toEqual([]);
      expect(watched.reads).toContain(indexPath);
      expect(watched.reads).toContain(markerPath);
      expect(await Promise.all(paths.map((path) => db.get(path)))).toEqual(before);
      expect(await isStudioProductionArchived(db, address)).toBe(false);
    } finally {
      resume.resolve();
    }
    expect((await sending.promise).kind).toBe("proposal");
    expect(await db.get(studioChangeSendPath(address.accountId, productionId, quoted.requestId))).toMatchObject({ result: { kind: "proposal" } });
    expect(await db.get(productionBudgetPath(address.accountId, productionId))).toEqual(budgetBefore);
    expect(await readOperationLedger(db, address.accountId, productionId)).toEqual(ledgerBefore);
    expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
    expect(await archiveStudioProduction(rt, address, CHANGE_OWNER)).toEqual({ changed: true });
  });

  test("unverified archive coverage does not block an existing Change", async () => {
    const db = new MemoryStateDatabase();
    const text = 'Replace "Energy storage" with "Battery storage"';
    const interpreter = {
      ...scriptedInterpreter(() => literalReplace(text, STARTER_SCRIPT)),
      quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
    };
    const rt = runtimeOver(db, interpreter);
    const productionId = await seedStarterFixture(rt, CHANGE_OWNER.accountId, "Existing Change", "archive-unverified-change");
    const address = { accountId: CHANGE_OWNER.accountId, productionId };
    expect(await db.get(studioChangeSendReadinessPath(address))).toBeNull();
    const quoted = await quoteStudioChange(rt, address, { person: CHANGE_OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text });
    if (quoted.kind !== "quoted") throw new Error("expected a quote");
    expect((await sendStudioChange(rt, address, { person: CHANGE_OWNER, requestId: quoted.requestId })).kind).toBe("proposal");
    expect(await db.get(studioChangeSendReadinessPath(address))).toBeNull();
    expect(await readStudioChangeSendIndex(db, address)).toEqual([]);
  });

  test("archive winning before Change prevents the real send from claiming or spending", async () => {
    const db = new MemoryStateDatabase();
    const text = 'Replace "Energy storage" with "Battery storage"';
    const interpreter = {
      ...scriptedInterpreter(() => literalReplace(text, STARTER_SCRIPT)),
      quote: async () => ({ kind: "quoted" as const, provider: "openai", model: "fixture", maximumMicros: 1, capMicros: 10, quotedCandidates: 1, quoteDigest: "fixture-digest" }),
    };
    const rt = withSimulatedHoldWriterCutover(runtimeOver(db, interpreter));
    const productionId = await seedStarterFixture(rt, CHANGE_OWNER.accountId, "Archive and Change", "archive-archive-first");
    const address = { accountId: CHANGE_OWNER.accountId, productionId };
    await seedReadiness(db, address);
    const quoted = await quoteStudioChange(rt, address, { person: CHANGE_OWNER, stageId: "pages", artifactId: "script", baseRevision: 1, text });
    if (quoted.kind !== "quoted") throw new Error("expected a quote");
    const ledgerBefore = await readOperationLedger(db, address.accountId, productionId);
    expect(await archiveStudioProduction(rt, address, CHANGE_OWNER)).toEqual({ changed: true });
    const markerPath = studioChangeSendPath(address.accountId, productionId, quoted.requestId);
    const budgetPath = productionBudgetPath(address.accountId, productionId);
    const indexPath = studioChangeSendIndexPath(address);
    const paths = [markerPath, indexPath, budgetPath, hostedProductionPath(address.accountId, productionId), studioArchivedPath(address.accountId)];
    const before = await Promise.all(paths.map((path) => db.get(path)));
    const watched = observed(db);
    await expect(sendStudioChange(runtimeOver(watched.db, interpreter), address, { person: CHANGE_OWNER, requestId: quoted.requestId }))
      .rejects.toMatchObject({ name: "StudioWorkStopped", fence: { state: "archived" } });
    expect(watched.writes).toEqual([]);
    expect(await readOperationLedger(db, address.accountId, productionId)).toEqual(ledgerBefore);
    expect(await Promise.all(paths.map((path) => db.get(path)))).toEqual(before);
    expect(interpreter.calls).toEqual([]);
    expect(await isStudioProductionArchived(db, address)).toBe(true);
  });

  test("restore records the act without starting queued work, including on replay", async () => {
    const db = new MemoryStateDatabase(); const rt = runtime(db);
    const result = await createStudioProduction(rt, {
      accountId: ACCOUNT, person: OWNER, title: "The actual commission", createToken: "archive-commission",
      from: "brief", form: "commercial", medium: "picture", story: "factual essay", ask: "Make the commercial.",
      choice: { client: { projectId: "own" }, part: null }
    });
    const address = { accountId: ACCOUNT, productionId: result.productionId };
    const queued = studioAgentWorkRecordSchema.parse({
      ...workFixture, workId: `work_${"f".repeat(64)}`, productionId: address.productionId,
      stageId: "brief", role: "producer", kind: "make", executor: null,
      startedBy: { kind: "commission", stageId: "brief", id: address.productionId, at: new Date(NOW).toISOString(), person: OWNER },
    });
    await db.transaction(async (tx) => {
      const [index, open] = await Promise.all([readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, ACCOUNT)]);
      const entry = { workId: queued.workId, stageId: queued.stageId, kind: queued.kind, executor: queued.executor, state: queued.state };
      tx.set(agentWorkIndexPath(address), { ...index, open: [...index.open, entry] });
      tx.set(agentWorkOpenPath(ACCOUNT), { ...open, items: [...open.items, { productionId: address.productionId, workId: queued.workId }] });
      tx.set(agentWorkPath(address, queued.workId), queued);
    });
    expect((await setAgentExecutor(rt, address, { person: OWNER, executor: "studio", expectedRevision: 0 })).candidates).toContainEqual({ productionId: address.productionId, epoch: null });
    expect((await listAgentWorkForExecutor(rt, ACCOUNT, "studio")).map((work) => work.workId)).toContain(queued.workId);

    const expectNoOp = async () => {
      const watched = observed(db);
      const dispatches: string[] = [];
      const watchedRuntime = { ...runtime(watched.db), workDispatcher: { async dispatch(target: typeof address) { dispatches.push(target.productionId); } } };
      const before = storeSnapshot(db);
      expect(await restoreStudioProduction(watchedRuntime, address, OWNER)).toEqual({ changed: false });
      expect(storeSnapshot(db)).toEqual(before);
      expect(watched.writes).toEqual([]);
      expect(watched.directReads).toEqual([]);
      expect(dispatches).toEqual([]);
    };

    await expectNoOp();
    await seedReadiness(db, address);
    expect(await archiveStudioProduction(rt, address, OWNER)).toEqual({ changed: true });
    const archive = await readStudioArchivedView(rt, ACCOUNT, OWNER);
    expect(archive.items).toHaveLength(1);
    expect(archive.items[0]).toMatchObject({ productionId: address.productionId, title: "The actual commission", formWord: "Commercial", spend: { spentMicros: 0 } });

    const before = storeSnapshot(db);
    const watched = observed(db);
    const dispatches: string[] = [];
    const watchedRuntime = { ...runtime(watched.db), workDispatcher: { async dispatch(target: typeof address) { dispatches.push(target.productionId); } } };
    expect(await restoreStudioProduction(watchedRuntime, address, OWNER)).toEqual({ changed: true });
    expect((await readStudioArchived(db, ACCOUNT)).size).toBe(0);
    expect(watched.writes).toHaveLength(2);
    expect(watched.writes[0]).toMatchObject({ kind: "set", path: studioArchivedPath(ACCOUNT) });
    const acts = watched.writes.filter((write) => write.kind === "create" && write.path.includes("/archiveActs/"));
    expect(acts).toHaveLength(1);
    expect(acts[0]!.value).toMatchObject({ act: "restore", by: OWNER });
    expect(watched.directReads).toEqual([]);
    expect(dispatches).toEqual([]);
    const after = storeSnapshot(db);
    before.delete(studioArchivedPath(ACCOUNT));
    after.delete(studioArchivedPath(ACCOUNT));
    after.delete(acts[0]!.path);
    expect(after).toEqual(before);
    expect(await db.get(agentWorkPath(address, queued.workId))).toEqual(queued);
    await expectNoOp();
  });
});
