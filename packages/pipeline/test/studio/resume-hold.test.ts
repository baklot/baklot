import { describe, expect, test } from "bun:test";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { appendOperationLedgerEntry } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { deliverStudioJournalAct, prepareStudioActJournal, prepareStudioCompileOnlyJournals, readStudioActJournal } from "../../src/hosted/studio/act-journal.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioArtifactPointerPath, studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { PLAN_ARTIFACT, readStudioPlanPointer } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { archiveStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { readStudioArchived, studioArchivedPath, STUDIO_ARCHIVED_FORMAT } from "../../src/hosted/studio/production-listing.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { assertStudioWorkActive, readStudioResumeAct, readStudioResumeHold, readStudioWorkFence, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { readStudioOpenWork } from "../../src/hosted/studio/work-index.ts";
import { withSimulatedHoldWriterCutover, wrapSimulatedMemoryDatabase } from "./fixtures/hold-cutover-simulation.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";
import { seedStarterFixture } from "./fixtures/starter-production.ts";

const NOW = Date.UTC(2026, 10, 20, 12);
const ADDRESS = { accountId: "hold-owner", productionId: "hold-film" };
const OWNER: StudioPerson = { kind: "person", accountId: ADDRESS.accountId };
const OTHER: StudioPerson = { kind: "person", accountId: "other-owner" };
const BUDGET: Budget = { limitMicros: 1_000_000, spentMicros: 100_000, reservedMicros: 0, breached: false, revision: 1 };
const allowed = async () => true;

function runtime(db: StateDatabase): StudioRuntime {
  return withSimulatedHoldWriterCutover(runtimeWithFixedReadiness({ db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null }));
}
async function fixture(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  const production: Production = { id: ADDRESS.productionId, revision: 1, status: "active", state: { format: "test" }, updatedAtMs: NOW };
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId), production);
    tx.create(studioIndexPath(ADDRESS.accountId), { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() }] });
    tx.create(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "A local production" });
    tx.create(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), BUDGET);
    tx.create(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
  });
  return db;
}
function snapshot(db: MemoryStateDatabase): Map<unknown, unknown> {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("missing local test store");
  return structuredClone(documents);
}
function watched(db: StateDatabase): { readonly db: StateDatabase; readonly writes: string[] } {
  const writes: string[] = [];
  return {
    writes, db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      })),
    })
  };
}

async function paused(db: MemoryStateDatabase): Promise<void> {
  await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
  await restoreStudioProduction(runtime(db), ADDRESS, OWNER);
}

describe("studio archive holds and owner Resume", () => {
  test("archive writes the hold and membership atomically, and restore leaves the hold in place", async () => {
    const db = await fixture();
    const recorded = watched(db);
    expect(await archiveStudioProduction(runtime(recorded.db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(recorded.writes).toHaveLength(3);
    expect(recorded.writes).toContain(studioArchivedPath(ADDRESS.accountId));
    expect(recorded.writes).toContain(studioResumeHoldPath(ADDRESS));
    const hold = await readStudioResumeHold(db, ADDRESS);
    if (hold === null) throw new Error("archive did not create its hold");
    const entry = (await readStudioArchived(db, ADDRESS.accountId)).get(ADDRESS.productionId);
    expect(hold?.state).toBe("held");
    expect(entry?.holdId).toBe(hold?.holdId);
    expect(hold?.source.kind).toBe("archive_act");
    const beforeReplay = snapshot(db);
    const replay = watched(db);
    expect(await archiveStudioProduction(runtime(replay.db), ADDRESS, OWNER)).toEqual({ changed: false });
    expect(replay.writes).toEqual([]);
    expect(snapshot(db)).toEqual(beforeReplay);
    const restored = watched(db);
    expect(await restoreStudioProduction(runtime(restored.db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(restored.writes).toHaveLength(2);
    expect(restored.writes).not.toContain(studioResumeHoldPath(ADDRESS));
    expect(await readStudioWorkFence(db, ADDRESS)).toEqual({ state: "paused", epoch: hold.holdId });
    const afterRestore = snapshot(db);
    const restoreReplay = watched(db);
    expect(await restoreStudioProduction(runtime(restoreReplay.db), ADDRESS, OWNER)).toEqual({ changed: false });
    expect(restoreReplay.writes).toEqual([]);
    expect(snapshot(db)).toEqual(afterRestore);
  });

  test("legacy restore installs its hold in the same transaction and replay writes nothing", async () => {
    const db = await fixture();
    const archivedAt = new Date(NOW - 10_000).toISOString();
    await db.transaction(async (tx) => tx.set(studioArchivedPath(ADDRESS.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: ADDRESS.productionId, archivedAt, archivedBy: OWNER }] }));
    const recorded = watched(db);
    expect(await restoreStudioProduction(runtime(recorded.db), ADDRESS, OWNER)).toEqual({ changed: true });
    expect(recorded.writes).toHaveLength(3);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held", archivedAt, archivedBy: OWNER, source: { kind: "legacy_archive_entry" } });
    expect((await readStudioWorkFence(db, ADDRESS)).state).toBe("paused");
    const replay = watched(db);
    await restoreStudioProduction(runtime(replay.db), ADDRESS, OWNER);
    expect(replay.writes).toEqual([]);
  });

  test("legacy restore refuses an unready production without writing a hold or changing visibility", async () => {
    const db = await fixture();
    await db.transaction(async (tx) => {
      tx.set(studioArchivedPath(ADDRESS.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: ADDRESS.productionId, archivedAt: new Date(NOW).toISOString(), archivedBy: OWNER }] });
      tx.delete(studioChangeSendReadinessPath(ADDRESS));
    });
    const before = snapshot(db);
    const recorded = watched(db);
    await expect(restoreStudioProduction(runtime(recorded.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("a named but missing archive hold fails closed without restoring", async () => {
    const db = await fixture();
    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    await db.transaction(async (tx) => tx.delete(studioResumeHoldPath(ADDRESS)));
    const before = snapshot(db);
    const recorded = watched(db);
    await expect(restoreStudioProduction(runtime(recorded.db), ADDRESS, OWNER)).rejects.toMatchObject({ code: "not_ready" });
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("preview changes require a new click; exact Resume replay has no writes", async () => {
    const db = await fixture();
    await paused(db);
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(view.items).toEqual([]);
    expect(view.budget).toEqual({ spentMicros: 100_000, reservedMicros: 0, remainingMicros: 900_000 });
    await db.transaction(async (tx) => tx.set(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), { ...BUDGET, limitMicros: 2_000_000, revision: 2 }));
    const stale = watched(db);
    await expect(resumeStudioProduction(runtime(stale.db), ADDRESS, OWNER, view, allowed)).rejects.toMatchObject({ code: "preview_changed" });
    expect(stale.writes).toEqual([]);
    const fresh = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    const released = watched(db);
    expect(await resumeStudioProduction(runtime(released.db), ADDRESS, OWNER, fresh, allowed)).toEqual({ productionId: ADDRESS.productionId, holdId: fresh.holdId, changed: true });
    expect(released.writes).toHaveLength(2);
    expect(await readStudioResumeAct(db, ADDRESS, fresh.holdId)).toMatchObject({ previewDigest: fresh.previewDigest, instrumentGates: [] });
    expect((await readStudioWorkFence(db, ADDRESS)).state).toBe("active");
    const beforeReplay = snapshot(db);
    const replay = watched(db);
    expect((await resumeStudioProduction(runtime(replay.db), ADDRESS, OWNER, fresh, allowed)).changed).toBe(false);
    expect(replay.writes).toEqual([]);
    expect(snapshot(db)).toEqual(beforeReplay);
  });

  test("stale epochs and stale owner tokens cannot cross another archive and restore", async () => {
    const db = await fixture();
    const oldEpoch = (await readStudioWorkFence(db, ADDRESS)).epoch;
    await paused(db);
    const first = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, first, allowed);
    const stale = watched(db);
    await expect(stale.db.transaction((tx) => assertStudioWorkActive(tx, ADDRESS, oldEpoch))).rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect(stale.writes).toEqual([]);
    await paused(db);
    const before = snapshot(db);
    const retry = watched(db);
    await expect(resumeStudioProduction(runtime(retry.db), ADDRESS, OWNER, first, allowed)).rejects.toMatchObject({ code: "hold_changed" });
    expect(retry.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
    await expect(readStudioResumeView(runtime(db), ADDRESS, OTHER, allowed)).rejects.toMatchObject({ code: "not_found" });
    await expect(resumeStudioProduction(runtime(db), ADDRESS, OWNER, await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed), async () => false)).rejects.toMatchObject({ code: "not_found" });
  });

  test("a crash after journal commit leaves the original token held without a retry write", async () => {
    const db = await fixture();
    const token = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
      const appended = journal.append({ kind: "stage_call", stageId: "brief", callId: "accepted-call" });
      journal.write();
      return appended;
    });
    try { throw new Error("injected crash after commit"); } catch { /* the committed continuation survives */ }
    await paused(db);
    const held = await readStudioActJournal(db, ADDRESS);
    expect(held?.entries[token.key]?.tokenId).toBe(token.tokenId);
    const refused = watched(db);
    expect(await deliverStudioJournalAct(runtime(refused.db), ADDRESS, token, null)).toBe("stopped");
    expect(refused.writes).toEqual([]);
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]?.tokenId).toBe(token.tokenId);
  });

  test("shared compile continuations are atomic and use one batch-safe discovery index", async () => {
    const db = await fixture();
    const other = { ...ADDRESS, productionId: "second-film" };
    await db.transaction(async (tx) => {
      tx.create(hostedProductionPath(other.accountId, other.productionId), { id: other.productionId, revision: 1, status: "active", state: { format: "test" }, updatedAtMs: NOW } satisfies Production);
    });
    const sourceId = studioDigest({ asset: "shared test asset", proposalId: "accepted-proposal" });
    const entries = await db.transaction(async (tx) => {
      const prepared = await prepareStudioCompileOnlyJournals(tx, [ADDRESS, other], sourceId, NOW);
      prepared.write();
      return prepared.entries;
    });
    expect(entries).toHaveLength(2);
    const open = await readStudioOpenWork(db);
    expect(open.map((entry) => entry.productionId).sort()).toEqual([ADDRESS.productionId, other.productionId].sort());
    for (const entry of entries) expect((await readStudioActJournal(db, entry.address))?.entries[entry.token.key]?.act).toEqual({ kind: "compile_only", sourceId });
  });

  test("shared acceptance records a held recipient without waking it, and free compilation can resume at zero headroom", async () => {
    const db = await fixture();
    await paused(db);
    await db.transaction(async (tx) => tx.set(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), { ...BUDGET, limitMicros: 0, spentMicros: 0, revision: 2 }));
    const other = { ...ADDRESS, productionId: "active-peer" };
    await db.transaction(async (tx) => {
      tx.create(hostedProductionPath(other.accountId, other.productionId), { id: other.productionId, revision: 1, status: "active", state: { format: "test" }, updatedAtMs: NOW } satisfies Production);
      tx.set(studioIndexPath(ADDRESS.accountId), {
        format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [
          { productionId: ADDRESS.productionId, createdAt: new Date(NOW).toISOString() },
          { productionId: other.productionId, createdAt: new Date(NOW).toISOString() },
        ]
      });
    });
    const sourceId = studioDigest({ asset: "shared test asset", proposalId: "another-accepted-proposal" });
    const entries = await db.transaction(async (tx) => {
      const prepared = await prepareStudioCompileOnlyJournals(tx, [ADDRESS, other], sourceId, NOW);
      prepared.write();
      return prepared.entries;
    });
    expect(entries.find((entry) => entry.address.productionId === ADDRESS.productionId)?.fence.state).toBe("paused");
    expect((await readStudioOpenWork(db)).map((entry) => entry.productionId)).toEqual([other.productionId]);
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(view.refusal).toBeNull();
    expect(view.items).toContainEqual(expect.objectContaining({ kind: "continuation", cost: "no_studio_charge" }));
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, view, allowed);
    expect((await readStudioOpenWork(db)).map((entry) => entry.productionId).sort()).toEqual([ADDRESS.productionId, other.productionId].sort());
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
  });

  test("a compile-only acceptance survives a lost response and retries once by original identity", async () => {
    const db = new MemoryStateDatabase();
    const rt = runtime(db);
    const accountId = "resume-recovery";
    const productionId = "compile-only-recovery";
    const address = { accountId, productionId };
    const owner: StudioPerson = { kind: "person", accountId };
    await seedStudioStarter(db, address, owner, { clock: () => NOW });
    await ensureStudioTitle(db, address, "Recovery fixture");
    await ensureStudioIndexEntry(db, accountId, productionId, new Date(NOW).toISOString());
    await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(address), TEST_READINESS));
    const pointerPath = studioArtifactPointerPath(accountId, productionId, PLAN_ARTIFACT);
    expect(await readStudioPlanPointer(db, address)).toBeNull();
    expect(await db.listActions(hostedAccountKey(accountId), productionId)).toEqual([]);
    await archiveStudioProduction(rt, address, owner);
    const restore = watched(db);
    await restoreStudioProduction(runtime(restore.db), address, owner);
    expect(restore.writes).not.toContain(pointerPath);
    expect(await readStudioPlanPointer(db, address)).toBeNull();
    const sourceId = studioDigest({ asset: "shared", proposalId: "accepted-before-crash" });
    const [entry] = await db.transaction(async (tx) => {
      const prepared = await prepareStudioCompileOnlyJournals(tx, [address], sourceId, NOW);
      prepared.write();
      return prepared.entries;
    });
    if (!entry) throw new Error("missing committed compile continuation");
    try { throw new Error("injected response loss after commit"); } catch { /* resume on the same durable store */ }
    const held = watched(db);
    expect(await deliverStudioJournalAct(runtime(held.db), address, entry.token, entry.fence.epoch)).toBe("stopped");
    expect(held.writes).toEqual([]);
    expect((await readStudioActJournal(db, address))?.entries[entry.token.key]?.tokenId).toBe(entry.token.tokenId);
    const view = await readStudioResumeView(runtime(db), address, owner, allowed);
    expect(view.refusal).toBeNull();
    expect(view.budget.remainingMicros).toBe(0);
    expect(view.items).toContainEqual(expect.objectContaining({ kind: "continuation", cost: "no_studio_charge" }));
    const release = watched(db);
    await resumeStudioProduction(runtime(release.db), address, owner, view, allowed);
    expect(release.writes).not.toContain(pointerPath);
    expect(await readStudioPlanPointer(db, address)).toBeNull();
    const stale = watched(db);
    expect(await deliverStudioJournalAct(runtime(stale.db), address, entry.token, null)).toBe("stopped");
    expect(stale.writes).toEqual([]);
    const delivery = watched(db);
    expect(await deliverStudioJournalAct(runtime(delivery.db), address, entry.token, view.holdId)).toBe("delivered");
    expect(delivery.writes.filter((path) => path === pointerPath)).toHaveLength(1);
    expect(await readStudioPlanPointer(db, address)).not.toBeNull();
    expect((await readStudioActJournal(db, address))?.entries[entry.token.key]).toBeUndefined();
    const replay = watched(db);
    expect(await deliverStudioJournalAct(runtime(replay.db), address, entry.token, view.holdId)).toBe("delivered");
    expect(replay.writes).toEqual([]);
  });

  test("an orphan agent gate remains unresolved beside a free compile continuation", async () => {
    const db = new MemoryStateDatabase();
    const rt = runtime(db);
    const accountId = "resume-orphan";
    const productionId = await seedStarterFixture(rt, accountId, "Orphan fixture");
    const address = { accountId, productionId };
    const owner: StudioPerson = { kind: "person", accountId };
    await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(address), TEST_READINESS));
    const actions = await db.listActions(hostedAccountKey(accountId), productionId);
    const gates = actions.filter((action) => action.kind === STUDIO_GATE_ACTION_KIND && (action.payload as { authority?: string } | null)?.authority === "agent");
    const index = await readAgentWorkIndex(db, address);
    const records = await Promise.all(index.open.map((item) => readAgentWork(db, address, item.workId)));
    expect(gates.some((gate) => !records.some((work) => work?.kind === "read" && work.subject?.kind === "gate" && work.subject.actionId === gate.id))).toBe(true);
    await archiveStudioProduction(rt, address, owner);
    await restoreStudioProduction(rt, address, owner);
    await db.transaction(async (tx) => {
      const prepared = await prepareStudioCompileOnlyJournals(tx, [address], studioDigest({ proposalId: "free-compile" }), NOW);
      prepared.write();
    });
    const view = await readStudioResumeView(rt, address, owner, allowed);
    expect(view.refusal?.code).toBe("unresolved_work");
    const refused = watched(db);
    await expect(resumeStudioProduction(runtime(refused.db), address, owner, view, allowed)).rejects.toMatchObject({ code: "unresolved_work" });
    expect(refused.writes).toEqual([]);
  });

  test("a failed compile-only delivery keeps its identity and schedules a bounded retry", async () => {
    const db = await fixture();
    const [entry] = await db.transaction(async (tx) => {
      const prepared = await prepareStudioCompileOnlyJournals(tx, [ADDRESS], studioDigest({ proposalId: "uncompilable" }), NOW);
      prepared.write();
      return prepared.entries;
    });
    if (!entry) throw new Error("missing compile continuation");
    await expect(deliverStudioJournalAct(runtime(db), ADDRESS, entry.token, null)).rejects.toThrow();
    expect((await readStudioActJournal(db, ADDRESS))?.entries[entry.token.key]).toMatchObject({
      tokenId: entry.token.tokenId, failures: 1, dueAtMs: NOW + 60_000,
    });
  });

  test("duplicate journal acceptance retains the original token without discovery writes", async () => {
    const db = await fixture();
    const act = { kind: "stage_call", stageId: "brief", callId: "same-call" } as const;
    const token = await db.transaction(async (tx) => {
      const prepared = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
      const result = prepared.append(act);
      prepared.write();
      return result;
    });
    const observed = watched(db);
    const duplicate = await observed.db.transaction(async (tx) => {
      const prepared = await prepareStudioActJournal(tx, ADDRESS, NOW + 1, null);
      const result = prepared.append(act);
      prepared.write();
      return result;
    });
    expect(duplicate).toEqual(token);
    expect(observed.writes).toEqual([]);
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toMatchObject({ tokenId: token.tokenId, dueAtMs: NOW, failures: 0 });
  });

  test("a settled metered debit is included in spend rather than treated as an open liability", async () => {
    const db = await fixture();
    const operationId = "settled-metered", accounting = { schema: 1 as const, basis: "metered_list_price" as const, provisionalMicros: 45_000 };
    const operation: ProviderOperation = {
      id: operationId, productionId: ADDRESS.productionId, parentActionId: "prior-action", logicalStepId: "prior-step", inputBindingDigest: "binding",
      provider: "fixture", model: "fixture", credentialRevision: 1, requestDigest: "request", quoteDigest: "quote", maximumMicros: 50_000,
      state: "settled", dispatchNonce: null, providerJobId: null, acknowledgementDigest: null, resultDigest: "result",
      costEvidenceDigest: "usage-evidence", actualMicros: null, accounting, createdAtMs: NOW - 2_000,
    };
    const reservation: Reservation = {
      actionId: operationId, productionId: ADDRESS.productionId, maximumMicros: 50_000, status: "settled",
      actualMicros: null, settlementEvidence: "usage-evidence", accounting, productionOnly: true,
    };
    await db.transaction(async (tx) => {
      const append = await appendOperationLedgerEntry(tx, ADDRESS.accountId, ADDRESS.productionId,
        { operationId, actionId: "prior-action", operationClass: "agent-authoring", stationId: null, createdAtMs: NOW - 2_000 });
      tx.create(hostedOperationPath(ADDRESS.accountId, operationId), operation);
      tx.create(reservationPath(ADDRESS.accountId, operationId), reservation);
      append.commit();
    });
    await paused(db);
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(view.refusal).toBeNull();
    expect(view.budget.spentMicros).toBe(BUDGET.spentMicros);
    expect((await resumeStudioProduction(runtime(db), ADDRESS, OWNER, view, allowed)).changed).toBe(true);
  });

  test("an expired connected claim follows the current hosted executor and its cap", async () => {
    const db = await fixture();
    const work = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: ADDRESS.productionId, startedBy: { ...workFixture.startedBy, person: OWNER },
      state: "running", executor: "assistant", lease: { owner: "old-runner", claimId: "old-claim", epoch: 1, expiresAtMs: NOW - 10_000 },
    });
    await db.transaction(async (tx) => {
      tx.create(agentWorkPath(ADDRESS, work.workId), work);
      tx.create(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] });
      tx.create(agentWorkOpenPath(ADDRESS.accountId), { ...emptyAgentWorkOpen(), items: [{ productionId: ADDRESS.productionId, workId: work.workId }] });
    });
    await paused(db);
    await setAgentExecutor(runtime(db), { accountId: ADDRESS.accountId }, { person: OWNER, executor: "studio", expectedRevision: 0 });
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(view.items).toContainEqual(expect.objectContaining({ id: `agent:${work.workId}`, availability: "ready", cost: "priced_at_start" }));
    expect(view.refusal?.code).toBe("budget_unavailable");
    const refused = watched(db);
    await expect(resumeStudioProduction(runtime(refused.db), ADDRESS, OWNER, view, allowed)).rejects.toMatchObject({ code: "budget_unavailable" });
    expect(refused.writes).toEqual([]);
  });
});
