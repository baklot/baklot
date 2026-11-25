import { describe, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { productionBudgetPath, reservationPath, type Budget, type Reservation } from "../../src/hosted/budget-state.ts";
import { appendOperationLedgerEntry } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { STATE_MUTATION_MAX_DOCUMENTS } from "../../src/hosted/state-values.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { prepareStudioActJournal, readStudioActJournal, studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { studioChangeSendIndexPath, studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioArtifactPointerPath, studioChangeSendPath, studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { PLAN_ARTIFACT, readStudioPlanPointer } from "../../src/hosted/studio/controller-core.ts";
import { STUDIO_GATE_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { readStudioHoldFollowOn } from "../../src/hosted/studio/follow-on.ts";
import { archiveStudioProduction, pauseStudioProduction, restoreStudioProduction, StudioArchiveRefused, studioLaunchUnconfirmedMessage } from "../../src/hosted/studio/production-archive.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { isStudioProductionArchived, readStudioArchived, readStudioListedProductions, studioArchivedPath, STUDIO_ARCHIVED_FORMAT } from "../../src/hosted/studio/production-listing.ts";
import { readStudioReviewWorkIndex, studioReviewWorkIndexPath, studioReviewWorkStatePath } from "../../src/hosted/studio/review-media-index.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { assertStudioWorkActive, readStudioResumeAct, readStudioResumeHold, readStudioWorkFence, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { studioAgentWorkId } from "../../src/hosted/studio/agent-work-id.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { armStudioActionAfterWork, nudgeStudioWork, readStudioOpenWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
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
async function studioFixture(): Promise<MemoryStateDatabase> {
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, OWNER, { clock: () => NOW });
  await ensureStudioTitle(db, ADDRESS, "A local production");
  await ensureStudioIndexEntry(db, ADDRESS.accountId, ADDRESS.productionId, new Date(NOW).toISOString());
  await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
  return db;
}

function snapshot(db: MemoryStateDatabase): Map<unknown, unknown> {
  const documents: unknown = Reflect.get(db, "documents");
  if (!(documents instanceof Map)) throw new Error("missing local test store");
  return structuredClone(documents);
}

function assertOnlyReviewedPlanPublished(
  before: Map<unknown, unknown>, after: Map<unknown, unknown>, scope: string, digest: string,
): { readonly manifestPath: string; readonly pagePath: string } {
  const manifestPath = `${scope}/stateValues/studio-document-${digest.slice(7)}`;
  const pagePath = `${manifestPath}/pages/000000000000`;
  expect([...after.keys()].filter((path) => !before.has(path)).sort()).toEqual([manifestPath, pagePath].sort());
  const existing = new Map(after);
  existing.delete(manifestPath);
  existing.delete(pagePath);
  expect(existing).toEqual(before);
  const page = after.get(pagePath) as {
    readonly format: string; readonly scope: string; readonly kind: string; readonly digest: string;
    readonly ordinal: number; readonly bytes: number; readonly chunkDigest: string; readonly data: string;
  };
  const bytes = Buffer.from(page.data, "base64");
  expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(digest);
  expect(after.get(manifestPath)).toEqual({
    format: "json-pages-manifest-v1", scope,
    ref: { format: "json-pages-v1", kind: "studio-document", digest, bytes: bytes.length, pageCount: 1 },
  });
  expect(page).toEqual({
    format: "json-page-v1", scope, kind: "studio-document", digest, ordinal: 0,
    bytes: bytes.length, chunkDigest: digest, data: bytes.toString("base64"),
  });
  return { manifestPath, pagePath };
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

function wakeRuntime(db: StateDatabase): StudioWorkRuntime {
  return {
    db, clock: () => NOW, maxClockSkewMs: 1_000, workerId: "resume-recovery", leaseMs: 60_000,
    releaseKey: studioDigest("resume-recovery-release"),
    async stepMedia() { throw new Error("unexpected media work"); },
    async stepGeneration() { throw new Error("unexpected generation work"); },
    async afterWork() { throw new Error("unexpected after-work"); },
    async reconcileUnknown() { throw new Error("unexpected provider operation"); },
    async settle() { return 0; },
    async productions() { return []; },
    log() { },
  };
}

function failFirstPlanWrite(db: MemoryStateDatabase): { readonly db: StateDatabase; readonly failures: () => number } {
  const pointerPath = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, PLAN_ARTIFACT);
  let failures = 0;
  const maybeFail = (path: string) => {
    if (path === pointerPath && failures === 0) {
      failures++;
      throw new Error("injected plan write failure");
    }
  };
  return {
    failures: () => failures,
    db: wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: (path, value) => { maybeFail(path); tx.create(path, value); },
        set: (path, value) => { maybeFail(path); tx.set(path, value); },
        delete: (path) => tx.delete(path),
      })),
    }),
  };
}

async function paused(db: MemoryStateDatabase): Promise<void> {
  await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
  await restoreStudioProduction(runtime(db), ADDRESS, OWNER);
}

describe("owner Pause", () => {
  test("pauses a listed production, records one immutable act, and leaves Resume to the owner", async () => {
    const db = await fixture();
    const recorded = watched(db);
    expect(await pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).toEqual({ changed: true });
    const hold = await readStudioResumeHold(db, ADDRESS);
    if (hold === null || hold.source.kind !== "pause_act") throw new Error("pause hold missing");
    expect(hold.state).toBe("held");
    expect(hold.archivedBy).toEqual(OWNER);
    expect(await readStudioWorkFence(db, ADDRESS)).toEqual({ state: "paused", epoch: hold.holdId });
    expect(await isStudioProductionArchived(db, ADDRESS)).toBe(false);
    expect((await readStudioListedProductions(db, ADDRESS.accountId)).map((item) => item.productionId)).toContain(ADDRESS.productionId);
    const eventPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/archiveActs/${hold.source.id}`;
    expect(hold.source.id).toMatch(new RegExp(`^${NOW}-pause-[0-9a-f]{32}$`));
    expect(await db.get(eventPath)).toEqual({
      format: "studio-pause-act-v1", act: "pause", at: new Date(NOW).toISOString(), by: OWNER, holdId: hold.holdId,
      followOn: { journal: [], afterWork: [] },
    });
    expect(recorded.writes).toEqual([studioResumeHoldPath(ADDRESS), eventPath]);
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(view).toMatchObject({ holdId: hold.holdId, items: [], refusal: null });
    expect(await resumeStudioProduction(runtime(db), ADDRESS, OWNER, view, allowed)).toMatchObject({ holdId: hold.holdId, changed: true });
    expect(await readStudioWorkFence(db, ADDRESS)).toEqual({ state: "active", epoch: hold.holdId });
  });

  test("Pause, Archive and Restore refuse a failed owner fence without writing", async () => {
    for (const act of ["pause", "archive", "restore"] as const) {
      const db = await fixture();
      if (act === "restore") await archiveStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
      const recorded = watched(db);
      const before = snapshot(db);
      let checks = 0;
      const denied = async (tx: StateTransaction) => {
        checks++;
        await tx.get("test/owner-fence");
        return false;
      };
      const result = act === "pause" ? pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, denied)
        : act === "archive" ? archiveStudioProduction(runtime(recorded.db), ADDRESS, OWNER, denied)
          : restoreStudioProduction(runtime(recorded.db), ADDRESS, OWNER, denied);
      await expect(result).rejects.toMatchObject({ code: "not_found" });
      expect(checks).toBe(1);
      expect(recorded.writes).toEqual([]);
      expect(snapshot(db)).toEqual(before);
      if (act === "restore") expect(await isStudioProductionArchived(db, ADDRESS)).toBe(true);
      else expect(await readStudioResumeHold(db, ADDRESS)).toBeNull();
    }
  });

  test("Pause rejects a missing owner fence before reading or starting a transaction", async () => {
    const db = await fixture();
    const calls: string[] = [];
    const recorded = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => { calls.push("get"); return db.get<T>(path); },
      listActions: (account, production) => { calls.push("listActions"); return db.listActions(account, production); },
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => { calls.push("transaction"); return db.transaction(body); },
    });
    await expect(pauseStudioProduction(runtime(recorded), ADDRESS, OWNER, undefined as unknown as (tx: StateTransaction) => Promise<boolean>))
      .rejects.toThrow("invalid pause owner fence");
    expect(calls).toEqual([]);
  });

  test("non-owners, an already held production and an archived production cause no writes", async () => {
    const db = await fixture();
    const denied = watched(db);
    const before = snapshot(db);
    await expect(pauseStudioProduction(runtime(denied.db), ADDRESS, OTHER, allowed)).rejects.toMatchObject({ code: "not_found" });
    expect(denied.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
    await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
    const held = watched(db);
    const heldBefore = snapshot(db);
    expect(await pauseStudioProduction(runtime(held.db), ADDRESS, OWNER, allowed)).toEqual({ changed: false });
    expect(held.writes).toEqual([]);
    expect(snapshot(db)).toEqual(heldBefore);
    const heldWithoutCutover = runtimeWithFixedReadiness({ db: held.db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null });
    expect(await pauseStudioProduction(heldWithoutCutover, ADDRESS, OWNER, allowed)).toEqual({ changed: false });
    expect(held.writes).toEqual([]);
    expect(snapshot(db)).toEqual(heldBefore);

    const archivedDb = await fixture();
    await archiveStudioProduction(runtime(archivedDb), ADDRESS, OWNER);
    const archived = watched(archivedDb);
    const archivedBefore = snapshot(archivedDb);
    expect(await pauseStudioProduction(runtime(archived.db), ADDRESS, OWNER, allowed)).toEqual({ changed: false });
    expect(archived.writes).toEqual([]);
    expect(snapshot(archivedDb)).toEqual(archivedBefore);
  });

  test("concurrent Pause requests create one hold and one act", async () => {
    const db = await fixture();
    const recorded = watched(db);
    const rt = runtime(recorded.db);
    const outcomes = await Promise.all([
      pauseStudioProduction(rt, ADDRESS, OWNER, allowed), pauseStudioProduction(rt, ADDRESS, OWNER, allowed),
    ]);
    expect(outcomes.filter((outcome) => outcome.changed)).toHaveLength(1);
    expect(outcomes.filter((outcome) => !outcome.changed)).toHaveLength(1);
    expect(recorded.writes.filter((path) => path === studioResumeHoldPath(ADDRESS))).toHaveLength(1);
    expect(recorded.writes.filter((path) => path.includes("/archiveActs/"))).toHaveLength(1);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held", source: { kind: "pause_act" } });
  });

  test("requires the same v2 coverage and hold-writer boundary as Archive", async () => {
    for (const missing of ["coverage", "cutover"] as const) {
      const db = await fixture();
      if (missing === "coverage") await db.transaction(async (tx) => tx.delete(studioChangeSendReadinessPath(ADDRESS)));
      const recorded = watched(db);
      const rt = missing === "cutover"
        ? runtimeWithFixedReadiness({ db: recorded.db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null })
        : runtime(recorded.db);
      const before = snapshot(db);
      await expect(pauseStudioProduction(rt, ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "not_ready" });
      expect(recorded.writes).toEqual([]);
      expect(snapshot(db)).toEqual(before);
    }
  });

  test("a live action lease or reserved budget refuses Pause without writes", async () => {
    for (const busy of ["lease", "reserved"] as const) {
      const db = await fixture();
      await db.transaction(async (tx) => {
        if (busy === "reserved") {
          tx.set(productionBudgetPath(ADDRESS.accountId, ADDRESS.productionId), { ...BUDGET, reservedMicros: 1 });
        } else {
          const action: Action = {
            id: "live-gate", productionId: ADDRESS.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: {},
            fingerprint: "live-gate", status: "running", epoch: 1, owner: "worker", claimId: "claim", expiresAtMs: NOW + 60_000,
            createdAtMs: NOW, updatedAtMs: NOW, result: null,
          };
          tx.create(hostedActionPath(ADDRESS.accountId, action.id), action);
        }
      });
      const before = snapshot(db);
      const recorded = watched(db);
      await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
      expect(recorded.writes).toEqual([]);
      expect(snapshot(db)).toEqual(before);
    }
  });

  test("an ordinary journal entry and a deliverable after-work obligation each refuse Pause without writes", async () => {
    for (const kind of ["journal", "after-work"] as const) {
      const db = await fixture();
      if (kind === "journal") {
        await db.transaction(async (tx) => {
          const journal = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
          journal.append({ kind: "stage_call", stageId: "brief", callId: "ordinary-call" });
          journal.write();
        });
      } else {
        const action: Action = {
          id: "finished-action", productionId: ADDRESS.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: {},
          fingerprint: "finished-action", status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null,
          createdAtMs: NOW, updatedAtMs: NOW, result: null,
        };
        await db.transaction(async (tx) => tx.create(hostedActionPath(ADDRESS.accountId, action.id), action));
        await armStudioActionAfterWork({ db, clock: () => NOW, leaseMs: 60_000, maxClockSkewMs: 1_000 },
          ADDRESS, action.id, NOW + 10_000, async () => { });
      }
      // A refused Pause must not first clear this otherwise recoverable expired marker.
      await db.transaction(async (tx) => {
        tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: ["old-marker"] });
        tx.set(studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, "old-marker"), {
          format: "studio-change-request-sent-v1", state: "sending", claimId: "old", expiresAtMs: NOW - 60_000,
        });
      });
      const before = snapshot(db);
      const recorded = watched(db);
      await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
      expect(recorded.writes).toEqual([]);
      expect(snapshot(db)).toEqual(before);
    }
  });

  test("a reviewed retained continuation still awaiting delivery refuses a new Pause", async () => {
    const db = await studioFixture();
    const token = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
      const saved = journal.append({ kind: "plan_assessed", actionId: "reviewed-continuation" });
      journal.write();
      return saved;
    });
    const holdId = randomUUID(), at = new Date(NOW).toISOString(), previewDigest = studioDigest("reviewed-continuation");
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: "studio-resume-hold-v1", holdId, archivedAt: at, archivedBy: OWNER,
        source: { kind: "legacy_archive_entry" }, state: "released", wake: "pending",
        release: { previewDigest, at, by: OWNER },
      });
      tx.create(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: OWNER,
        approvedHeadroomMicros: 0, journal: [token], afterWork: [], rendererWaits: [], agentWork: [], instrumentGates: [],
      });
    });
    expect(await readStudioResumeAct(db, ADDRESS, holdId)).toMatchObject({ journal: [token] });
    const before = snapshot(db);
    const recorded = watched(db);
    await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("a released epoch can be paused again with a new hold for pending or done wake", async () => {
    for (const wake of ["pending", "done"] as const) {
      const db = await fixture();
      await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
      const first = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
      await resumeStudioProduction(runtime(db), ADDRESS, OWNER, first, allowed);
      const released = await readStudioResumeHold(db, ADDRESS);
      if (released === null || released.state !== "released") throw new Error("release missing");
      await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), { ...released, wake }));
      const priorAct = await readStudioResumeAct(db, ADDRESS, first.holdId);
      expect(await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed)).toEqual({ changed: true });
      const hold = await readStudioResumeHold(db, ADDRESS);
      expect(hold).toMatchObject({ state: "held", source: { kind: "pause_act" } });
      expect(hold?.holdId).not.toBe(first.holdId);
      expect(await readStudioResumeAct(db, ADDRESS, first.holdId)).toEqual(priorAct);
      const stale = watched(db);
      await expect(resumeStudioProduction(runtime(stale.db), ADDRESS, OWNER, first, allowed)).rejects.toMatchObject({
        code: "hold_changed", message: "The production's hold changed. Review its waiting work before resuming.",
      });
      expect(stale.writes).toEqual([]);
      expect(await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed)).toMatchObject({ holdId: hold?.holdId, refusal: null });
    }
  });

  test("a late held root can be paused and the next Resume binds its exact token", async () => {
    const db = await studioFixture();
    await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
    const first = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, first, allowed);
    const act = { kind: "plan_assessed" as const, actionId: "late-held-continuation" };
    const key = studioDigest(act);
    const tokenId = randomUUID();
    await db.transaction(async (tx) => tx.set(studioActJournalPath(ADDRESS), {
      format: "studio-act-journal-v1",
      entries: { [key]: { key, tokenId, act, dueAtMs: NOW, failures: 0, authorizedEpoch: null } },
    }));
    expect(await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed)).toEqual({ changed: true });
    const second = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(second.refusal).toBeNull();
    expect(second.items).toContainEqual(expect.objectContaining({ id: `continuation:${key}`, cost: "no_studio_charge" }));
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, second, allowed);
    expect(await readStudioResumeAct(db, ADDRESS, second.holdId)).toMatchObject({ journal: [{ key, tokenId }] });
  });

  test("Pause and paused-to-Archive preserve captured roots without counting a later root", async () => {
    const db = await fixture();
    await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
    const initial = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, initial, allowed);
    const acts = ["z-root", "a-root"].map((actionId) => ({ kind: "plan_assessed" as const, actionId }));
    const entries = Object.fromEntries(acts.map((act) => {
      const key = studioDigest(act);
      return [key, { key, tokenId: randomUUID(), act, dueAtMs: NOW, failures: 0, authorizedEpoch: null }];
    }));
    const ordered = Object.values(entries).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    const action: Action = {
      id: "held-after-work", productionId: ADDRESS.productionId, kind: STUDIO_GATE_ACTION_KIND, paid: false, payload: {},
      fingerprint: "held-after-work", status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null,
      createdAtMs: NOW, updatedAtMs: NOW, result: null,
    };
    const afterPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/studioWork/afterWork`;
    const obligation = { tokenId: randomUUID(), dueAtMs: NOW, failures: 0, fingerprint: action.fingerprint, authorizedEpoch: null };
    await db.transaction(async (tx) => {
      tx.set(studioActJournalPath(ADDRESS), { format: "studio-act-journal-v1", entries });
      tx.create(hostedActionPath(ADDRESS.accountId, action.id), action);
      tx.set(afterPath, { format: "studio-after-work-v3", obligations: { [action.id]: obligation } });
    });
    await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
    const hold = await readStudioResumeHold(db, ADDRESS);
    if (!hold || hold.state !== "held" || hold.source.kind !== "pause_act") throw new Error("pause hold missing");
    const eventPath = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/archiveActs/${hold.source.id}`;
    const event = await db.get<Record<string, unknown>>(eventPath);
    expect(event?.followOn).toEqual({
      journal: ordered.map(({ key, tokenId }) => ({ key, tokenId })),
      afterWork: [{ actionId: action.id, tokenId: obligation.tokenId }],
    });
    expect(await readStudioHoldFollowOn(db, ADDRESS, hold.holdId)).toBe(3);
    const transactionReads: string[][] = [];
    const marker = "test/owner-fence";
    const recording = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => {
        const reads: string[] = [];
        transactionReads.push(reads);
        return db.transaction((tx) => body({
          get: <V>(path: string) => { reads.push(path); return tx.get<V>(path); },
          create: (path, value) => tx.create(path, value),
          set: (path, value) => tx.set(path, value),
          delete: (path) => tx.delete(path),
        }));
      },
    });
    const view = await readStudioResumeView(runtime(recording), ADDRESS, OWNER, async (tx) => {
      await tx.get(marker);
      return true;
    });
    expect(view.followOn).toBe(3);
    const authorizedReads = transactionReads.filter((reads) => reads.includes(marker));
    expect(authorizedReads).toHaveLength(1);
    expect(authorizedReads[0]).toEqual(expect.arrayContaining([eventPath, studioActJournalPath(ADDRESS), afterPath]));
    const lateAct = { kind: "plan_assessed" as const, actionId: "late-unrelated-root" };
    const lateKey = studioDigest(lateAct);
    await db.transaction(async (tx) => tx.set(studioActJournalPath(ADDRESS), {
      format: "studio-act-journal-v1",
      entries: { ...entries, [lateKey]: { key: lateKey, tokenId: randomUUID(), act: lateAct, dueAtMs: NOW, failures: 0, authorizedEpoch: null } },
    }));
    expect(await readStudioHoldFollowOn(db, ADDRESS, hold.holdId)).toBe(3);

    await archiveStudioProduction(runtime(db), ADDRESS, OWNER);
    const archived = await readStudioResumeHold(db, ADDRESS);
    if (!archived || archived.state !== "held" || archived.source.kind !== "archive_act") throw new Error("archive hold missing");
    const archiveEvent = await db.get<Record<string, unknown>>(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/archiveActs/${archived.source.id}`);
    expect(archiveEvent?.followOn).toEqual(event?.followOn);
    expect(await readStudioHoldFollowOn(db, ADDRESS, archived.holdId)).toBe(3);
    await restoreStudioProduction(runtime(db), ADDRESS, OWNER);
    expect(await readStudioHoldFollowOn(db, ADDRESS, archived.holdId)).toBe(3);
  });

  test("Archive and Restore remain available when the journal cannot supply a held count", async () => {
    const db = await fixture();
    await db.transaction(async (tx) => tx.set(studioActJournalPath(ADDRESS), { format: "invalid", entries: {} }));
    await expect(archiveStudioProduction(runtime(db), ADDRESS, OWNER)).resolves.toEqual({ changed: true });
    const hold = await readStudioResumeHold(db, ADDRESS);
    if (!hold || hold.state !== "held") throw new Error("archive hold missing");
    expect(await readStudioHoldFollowOn(db, ADDRESS, hold.holdId)).toBe(0);
    await expect(restoreStudioProduction(runtime(db), ADDRESS, OWNER)).resolves.toEqual({ changed: true });
    expect(await readStudioHoldFollowOn(db, ADDRESS, hold.holdId)).toBe(0);
  });

  test("safe expired-marker cleanup and the Pause act commit or roll back together", async () => {
    const db = await fixture();
    const requestId = "pause-expired";
    const marker = studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, requestId);
    await db.transaction(async (tx) => {
      tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: [requestId] });
      tx.set(marker, { format: "studio-change-request-sent-v1", state: "sending", claimId: "old", expiresAtMs: NOW - 60_000 });
    });
    const before = snapshot(db);
    const failing = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        set: (path, value) => tx.set(path, value),
        delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("pause act failed"); tx.create(path, value); },
      })),
    });
    await expect(pauseStudioProduction(runtime(failing), ADDRESS, OWNER, allowed)).rejects.toThrow("pause act failed");
    expect(snapshot(db)).toEqual(before);
    expect(await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed)).toEqual({ changed: true });
    expect(await db.get(marker)).toEqual({ format: "studio-change-request-sent-v1", state: "idle" });
    expect(await db.get(studioChangeSendIndexPath(ADDRESS))).toEqual({ format: "studio-change-send-index-v1", requestIds: [] });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held", source: { kind: "pause_act" } });
  });

  test("stale unlaunched review cleanup commits atomically with Pause", async () => {
    const db = await fixture();
    const digest = `sha256:${"b".repeat(64)}`;
    const id = `rm_${createHash("sha256").update(`review-h264-v1\n${digest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
    const old = new Date(NOW - 120_000).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioReviewWorkIndexPath(ADDRESS), { format: "studio-review-work-index-v1", ids: [id] });
      tx.set(root, {
        schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1,
        sourceDigest: digest, profile: "review-h264-v1", requestedAt: old, requestedBy: null
      });
      tx.set(studioReviewWorkStatePath(ADDRESS, id), {
        schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: old, outputs: null, failure: null,
      });
      tx.set(`${root}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", phase: "uploading", token: "simulated-upload" });
      tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds: ["review-and-change"] });
      tx.set(studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, "review-and-change"), {
        format: "studio-change-request-sent-v1", state: "sending", claimId: "old", expiresAtMs: NOW - 60_000,
      });
    });
    const before = snapshot(db);
    const failing = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        set: (path, value) => tx.set(path, value),
        delete: (path) => tx.delete(path),
        create: (path, value) => { if (path.includes("/archiveActs/")) throw new Error("pause act failed"); tx.create(path, value); },
      })),
    });
    await expect(pauseStudioProduction(runtime(failing), ADDRESS, OWNER, allowed)).rejects.toThrow("pause act failed");
    expect(snapshot(db)).toEqual(before);
    const recorded = watched(db);
    expect(await pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).toEqual({ changed: true });
    expect(await readStudioReviewWorkIndex(db, ADDRESS)).toEqual([]);
    expect(await db.get(studioReviewWorkStatePath(ADDRESS, id))).toMatchObject({
      state: "failed", failure: { code: "worker_unavailable" },
    });
    expect(await db.get(studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, "review-and-change")))
      .toEqual({ format: "studio-change-request-sent-v1", state: "idle" });
    expect(await db.get(studioChangeSendIndexPath(ADDRESS))).toEqual({ format: "studio-change-send-index-v1", requestIds: [] });
    expect(recorded.writes).toContain(studioReviewWorkStatePath(ADDRESS, id));
    expect(recorded.writes).toContain(studioReviewWorkIndexPath(ADDRESS));
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held", source: { kind: "pause_act" } });
  });

  test("fresh review work blocks Pause without recovery or writes", async () => {
    const db = await fixture();
    const digest = `sha256:${"c".repeat(64)}`;
    const id = `rm_${createHash("sha256").update(`review-h264-v1\n${digest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
    const at = new Date(NOW).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioReviewWorkIndexPath(ADDRESS), { format: "studio-review-work-index-v1", ids: [id] });
      tx.set(root, {
        schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1,
        sourceDigest: digest, profile: "review-h264-v1", requestedAt: at, requestedBy: null
      });
      tx.set(studioReviewWorkStatePath(ADDRESS, id), {
        schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: at, outputs: null, failure: null,
      });
      tx.set(`${root}/sourceAttempt/current`, { format: "studio-review-source-attempt-v1", phase: "uploading", token: "simulated-upload" });
    });
    const before = snapshot(db);
    const recorded = watched(db);
    await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("an unconfirmed review launch blocks Pause with a sentence that names the review, and writes nothing", async () => {
    const db = await fixture();
    const digest = `sha256:${"e".repeat(64)}`;
    const id = `rm_${createHash("sha256").update(`review-h264-v2\n${digest}`).digest("hex").slice(0, 40)}`;
    const root = `${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/reviewMedia/${id}`;
    const at = new Date(NOW).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioReviewWorkIndexPath(ADDRESS), { format: "studio-review-work-index-v1", ids: [id] });
      tx.set(root, {
        schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId: "animatic", version: 1,
        sourceDigest: digest, profile: "review-h264-v2", requestedAt: at, requestedBy: null
      });
      tx.set(studioReviewWorkStatePath(ADDRESS, id), {
        schemaVersion: 1, state: "queued", attempt: 0, runner: null, leaseUntil: null, updatedAt: at, outputs: null, failure: null,
      });
      // The launch was sent and no worker claimed it: nothing shows its execution ended, and nothing can be found to ask.
      tx.set(`${root}/launch/current`, {
        format: "studio-review-launch-v2", atMs: NOW - 5_000, attempts: 1, attemptId: "11111111-1111-4111-8111-111111111111", epoch: null,
        deadlineMs: NOW + 25_000, wireNonce: "22222222-2222-4222-8222-222222222222", consumed: false, delivery: "unconfirmed",
      });
    });
    const before = snapshot(db);
    const recorded = watched(db);
    const thrown = await pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed).then(() => null, (error: unknown) => error);
    expect(thrown).toBeInstanceOf(StudioArchiveRefused);
    expect({ code: (thrown as StudioArchiveRefused).code, message: (thrown as StudioArchiveRefused).message }).toEqual({ code: "busy", message: studioLaunchUnconfirmedMessage("Pause", [id]) });
    expect((thrown as StudioArchiveRefused).message).toContain(id);
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("a Pause whose required cleanup cannot fit atomically refuses without a partial batch", async () => {
    const db = await fixture();
    const requestIds = Array.from({ length: STATE_MUTATION_MAX_DOCUMENTS - 2 }, (_, index) => `old-${index}`);
    await db.transaction(async (tx) => {
      tx.set(studioChangeSendIndexPath(ADDRESS), { format: "studio-change-send-index-v1", requestIds });
      for (const requestId of requestIds) tx.set(studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, requestId), {
        format: "studio-change-request-sent-v1", state: "sending", claimId: "old", expiresAtMs: NOW - 60_000,
      });
    });
    const before = snapshot(db);
    const recorded = watched(db);
    await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("a continuation arriving after action listing is rechecked in the Pause transaction", async () => {
    const db = await fixture();
    let afterInsertion: Map<unknown, unknown> | undefined;
    const racing = wrapSimulatedMemoryDatabase(db, {
      get: <T>(path: string) => db.get<T>(path),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
      listActions: async (account, production) => {
        const actions = await db.listActions(account, production);
        await db.transaction(async (tx) => {
          const journal = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
          journal.append({ kind: "stage_call", stageId: "brief", callId: "racing-call" });
          journal.write();
        });
        afterInsertion = snapshot(db);
        return actions;
      },
    });
    const recorded = watched(racing);
    await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "busy" });
    expect(afterInsertion).toBeDefined();
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(afterInsertion!);
  });

  test("an unverifiable continuation journal fails closed without changing the production", async () => {
    const db = await fixture();
    await db.transaction(async (tx) => tx.set(studioActJournalPath(ADDRESS), { format: "invalid", entries: {} }));
    const before = snapshot(db);
    const recorded = watched(db);
    await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "not_ready" });
    expect(recorded.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
  });

  test("malformed pause sources never authorize a hold", async () => {
    const db = await fixture();
    await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
    const valid = await readStudioResumeHold(db, ADDRESS);
    if (valid === null) throw new Error("pause hold missing");
    for (const source of [
      { kind: "pause_act" }, { kind: "pause_act", id: "" }, { kind: "pause_act", id: "valid", extra: true },
      { kind: "pause_act", id: 42 }, { kind: "pause_act", id: "x".repeat(501) }, { kind: "other", id: "valid" },
    ]) {
      await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), { ...valid, source }));
      await expect(readStudioResumeHold(db, ADDRESS)).rejects.toMatchObject({ name: "StateConflict" });
      const before = snapshot(db);
      const recorded = watched(db);
      await expect(pauseStudioProduction(runtime(recorded.db), ADDRESS, OWNER, allowed)).rejects.toMatchObject({ code: "not_ready" });
      expect(recorded.writes).toEqual([]);
      expect(snapshot(db)).toEqual(before);
    }
  });
});

describe("studio archive holds and owner Resume", () => {
  test("v2 intent and approval reads are strict while historical acts remain readable", async () => {
    const db = await fixture(), holdId = randomUUID(), at = new Date(NOW).toISOString();
    const a = studioDigest("base"), b = studioDigest("inputs"), c = studioDigest("compiled");
    const path = studioResumeActPath(ADDRESS, holdId);
    const base = {
      format: "studio-resume-act-v2", act: "resume", holdId, previewDigest: a, at, by: OWNER,
      approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: []
    };
    await db.transaction(async (tx) => tx.set(path, base));
    expect((await readStudioResumeAct(db, ADDRESS, holdId))?.format).toBe("studio-resume-act-v2");
    const intent = {
      compile: { base: { revision: 1, digest: a }, inputDigest: b, compiledDigest: c },
      start: null, replan: { from: { planRevision: 1, planDigest: a }, to: { revision: 2, digest: c } }
    };
    await db.transaction(async (tx) => tx.set(path, { ...base, intent }));
    expect(await readStudioResumeAct(db, ADDRESS, holdId)).toMatchObject({ intent });
    const invalid = [
      { ...intent, start: { plan: { revision: 2, digest: c } } },
      { ...intent, replan: { ...intent.replan, to: { revision: 3, digest: c } } },
      { ...intent, compile: { ...intent.compile, inputDigest: "bad" } },
      { ...intent, replan: { from: { planRevision: 2, planDigest: c }, to: { revision: 2, digest: c } } },
      { ...intent, compile: { ...intent.compile, compiledDigest: a } },
      { ...intent, extra: true },
    ];
    for (const candidate of invalid) {
      await db.transaction(async (tx) => tx.set(path, { ...base, intent: candidate }));
      await expect(readStudioResumeAct(db, ADDRESS, holdId)).rejects.toThrow("invalid resume wake manifest");
    }
    const inputBindingDigest = studioDigest("gate binding");
    const workId = studioAgentWorkId(ADDRESS.productionId, "script-review", "read", "story-editor", inputBindingDigest, 1);
    const approval = { workId, actionId: "gate", fingerprint: "fingerprint", inputBindingDigest, executor: "assistant", stageId: "script-review", role: "story-editor" };
    const twin = { workId, inputBindingDigest, executor: "assistant" };
    await db.transaction(async (tx) => tx.set(path, { ...base, approvalReads: [approval], agentWork: [twin] }));
    expect(await readStudioResumeAct(db, ADDRESS, holdId)).toMatchObject({ approvalReads: [approval] });
    for (const candidate of [
      { approvalReads: [approval], agentWork: [] },
      { approvalReads: [{ ...approval, extra: true }], agentWork: [twin] },
      { approvalReads: [{ ...approval, workId: `work_${"f".repeat(64)}` }], agentWork: [twin] },
      { approvalReads: Array.from({ length: 29 }, () => approval), agentWork: [twin] },
    ]) {
      await db.transaction(async (tx) => tx.set(path, { ...base, ...candidate }));
      await expect(readStudioResumeAct(db, ADDRESS, holdId)).rejects.toThrow("invalid resume wake manifest");
    }
  });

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

  test("a reviewed free plan update survives a lost Resume response and a restarted wake applies it once", async () => {
    const db = await studioFixture();
    const pointerPath = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, PLAN_ARTIFACT);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    await paused(db);
    expect(await readStudioActJournal(db, ADDRESS)).toBeNull();
    const previewRead = watched(db);
    const beforePreview = snapshot(db);
    const view = await readStudioResumeView(runtime(previewRead.db), ADDRESS, OWNER, allowed);
    expect(view.refusal).toBeNull();
    expect(view.budget.remainingMicros).toBe(0);
    expect(view.items).toContainEqual(expect.objectContaining({
      id: "intent:compile", kind: "continuation", label: "Update the production plan", cost: "no_studio_charge",
    }));
    expect(previewRead.writes).toEqual([]);
    expect(snapshot(db)).toEqual(beforePreview);

    const release = watched(db);
    expect((await resumeStudioProduction(runtime(release.db), ADDRESS, OWNER, view, allowed)).changed).toBe(true);
    expect(release.writes).not.toContain(pointerPath);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    const act = await readStudioResumeAct(db, ADDRESS, view.holdId);
    if (act?.format !== "studio-resume-act-v2" || !act.intent?.compile) throw new Error("reviewed plan update missing");
    expect(act.intent.compile.base).toBeNull();
    expect(act.journal).toEqual([]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);

    const replay = watched(db), beforeReplay = snapshot(db);
    expect((await resumeStudioProduction(runtime(replay.db), ADDRESS, OWNER, view, allowed)).changed).toBe(false);
    expect(replay.writes).toEqual([]);
    expect(snapshot(db)).toEqual(beforeReplay);

    const wake = watched(db);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(wake.writes.filter((path) => path === pointerPath)).toHaveLength(1);
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest: act.intent.compile.compiledDigest });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
    expect(await readStudioActJournal(db, ADDRESS)).toBeNull();
    const nextWake = watched(db);
    await nudgeStudioWork(wakeRuntime(nextWake.db), ADDRESS, { budgetMs: 10_000 });
    expect(nextWake.writes).toEqual([]);
  });

  test("a failed reviewed plan write leaves the wake discoverable for a later retry", async () => {
    const db = await studioFixture();
    const retryAddress = { ...ADDRESS, productionId: "other-retry-control" };
    await db.transaction(async (tx) => tx.create(hostedProductionPath(retryAddress.accountId, retryAddress.productionId), {
      id: retryAddress.productionId, revision: 1, status: "active", state: { format: "test" }, updatedAtMs: NOW,
    } satisfies Production));
    const retryToken = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, retryAddress, NOW, null);
      const saved = journal.append({ kind: "plan_assessed", actionId: "retry-bookkeeping-control" });
      journal.write();
      return saved;
    });
    const retryJournal = await readStudioActJournal(db, retryAddress);
    if (!retryJournal?.entries[retryToken.key]) throw new Error("retry control missing");
    await paused(db);
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, view, allowed);
    const act = await readStudioResumeAct(db, ADDRESS, view.holdId);
    if (act?.format !== "studio-resume-act-v2" || !act.intent?.compile) throw new Error("reviewed plan update missing");
    const before = snapshot(db);
    const failure = failFirstPlanWrite(db);
    await nudgeStudioWork(wakeRuntime(failure.db), ADDRESS, { budgetMs: 10_000 });
    expect(failure.failures()).toBe(1);
    const after = snapshot(db);
    const scope = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
    const digest = act.intent.compile.compiledDigest;
    const { manifestPath, pagePath } = assertOnlyReviewedPlanPublished(before, after, scope, digest);
    const pointerPath = studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, PLAN_ARTIFACT);
    const holdPath = studioResumeHoldPath(ADDRESS), retryPath = studioActJournalPath(retryAddress);
    const titlePath = studioTitlePath(ADDRESS.accountId, ADDRESS.productionId);
    const hold = after.get(holdPath) as { readonly wake: string };
    const title = after.get(titlePath) as { readonly title: string };
    const manifest = after.get(manifestPath) as Record<string, unknown>;
    const page = after.get(pagePath) as Record<string, unknown>;
    const extraPath = `${scope}/unexpected/control`;
    expect(after.has(pointerPath)).toBe(false);
    expect(hold.wake).toBe("pending");
    expect(retryJournal.entries[retryToken.key]!.failures).toBe(0);
    expect(after.get(retryPath)).toEqual(retryJournal);
    expect(title.title).toBe("A local production");
    expect(after.has(extraPath)).toBe(false);
    const mutations: readonly { readonly path: string; readonly value: unknown }[] = [
      { path: pointerPath, value: { revision: 1, digest } },
      { path: holdPath, value: { ...hold, wake: "done" } },
      {
        path: retryPath, value: {
          ...retryJournal, entries: {
            ...retryJournal.entries, [retryToken.key]: { ...retryJournal.entries[retryToken.key]!, failures: 1, dueAtMs: NOW + 60_000 },
          }
        }
      },
      { path: titlePath, value: { ...title, title: "Unexpected title" } },
      { path: extraPath, value: { changed: true } },
      { path: manifestPath, value: { ...manifest, format: "invalid" } },
      { path: pagePath, value: { ...page, digest: studioDigest("different plan") } },
    ];
    for (const mutation of mutations) {
      const changed = new Map(after);
      changed.set(mutation.path, mutation.value);
      expect(changed.get(mutation.path)).not.toEqual(after.get(mutation.path));
      expect(() => assertOnlyReviewedPlanPublished(before, changed, scope, digest)).toThrow();
    }
    assertOnlyReviewedPlanPublished(before, after, scope, digest);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);

    const retry = watched(db);
    await nudgeStudioWork(wakeRuntime(retry.db), ADDRESS, { budgetMs: 10_000 });
    expect(retry.writes.filter((path) => path === pointerPath)).toHaveLength(1);
    expect(retry.writes.filter((path) => path.startsWith(`${scope}/stateValues/`))).toEqual([]);
    const afterRetry = snapshot(db);
    expect(afterRetry.get(manifestPath)).toEqual(after.get(manifestPath));
    expect(afterRetry.get(pagePath)).toEqual(after.get(pagePath));
    expect([...afterRetry.keys()].filter((path) =>
      typeof path === "string" && path.startsWith(`${scope}/stateValues/`) && !after.has(path))).toEqual([]);
    expect(await readStudioPlanPointer(db, ADDRESS)).toMatchObject({ revision: 1, digest });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  });

  test("a new Pause stops the pending wake without writing and the next Resume reviews the update again", async () => {
    const db = await studioFixture();
    await paused(db);
    const first = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, first, allowed);
    await pauseStudioProduction(runtime(db), ADDRESS, OWNER, allowed);
    const stopped = watched(db), before = snapshot(db);
    await nudgeStudioWork(wakeRuntime(stopped.db), ADDRESS, { budgetMs: 10_000 });
    expect(stopped.writes).toEqual([]);
    expect(snapshot(db)).toEqual(before);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    const next = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(next.holdId).not.toBe(first.holdId);
    expect(next.refusal).toBeNull();
    expect(next.items).toContainEqual(expect.objectContaining({ id: "intent:compile", cost: "no_studio_charge" }));
  });

  test("a reviewed retained assessment carries the compile instead of an idle wake", async () => {
    const db = await studioFixture();
    await paused(db);
    const journalAct = { kind: "plan_assessed" as const, actionId: "retained-plan-assessment" };
    const key = studioDigest(journalAct), tokenId = randomUUID();
    await db.transaction(async (tx) => tx.set(studioActJournalPath(ADDRESS), {
      format: "studio-act-journal-v1",
      entries: { [key]: { key, tokenId, act: journalAct, dueAtMs: NOW, failures: 0, authorizedEpoch: null } },
    }));
    const view = await readStudioResumeView(runtime(db), ADDRESS, OWNER, allowed);
    expect(view.refusal).toBeNull();
    await resumeStudioProduction(runtime(db), ADDRESS, OWNER, view, allowed);
    const act = await readStudioResumeAct(db, ADDRESS, view.holdId);
    expect(act).toMatchObject({ journal: [{ key, tokenId }], intent: { compile: { base: null } } });
    const wake = watched(db);
    await nudgeStudioWork(wakeRuntime(wake.db), ADDRESS, { budgetMs: 10_000 });
    expect(wake.writes).not.toContain(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, PLAN_ARTIFACT));
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    expect((await readStudioActJournal(db, ADDRESS))?.entries[key]).toMatchObject({ tokenId, act: journalAct });
  });

  test("an orphan agent gate is explicitly approved without a synthetic continuation", async () => {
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
    const view = await readStudioResumeView(rt, address, owner, allowed);
    expect(view.refusal).toBeNull();
    const result = await resumeStudioProduction(rt, address, owner, view, allowed);
    expect(result.changed).toBe(true);
    const act = await readStudioResumeAct(db, address, view.holdId);
    if (act?.format !== "studio-resume-act-v2") throw new Error("reviewed release missing");
    const approval = act.approvalReads?.find((item) => gates.some((gate) => gate.id === item.actionId));
    expect(approval).toBeDefined();
    expect(act.agentWork).toContainEqual({ workId: approval!.workId, inputBindingDigest: approval!.inputBindingDigest, executor: approval!.executor });
    const work = await readAgentWork(db, address, approval!.workId);
    expect(work).toMatchObject({
      state: "queued", authorizedEpoch: view.holdId, releaseHoldId: view.holdId,
      startedBy: { kind: "approval", id: view.holdId, at: act.at, person: owner },
      subject: { kind: "gate", actionId: approval!.actionId },
    });
    expect((await readAgentWorkIndex(db, address)).open.some((item) => item.workId === approval!.workId)).toBe(true);
    expect((await db.get<{ items: { productionId: string; workId: string }[] }>(agentWorkOpenPath(accountId)))?.items).toContainEqual({ productionId, workId: approval!.workId });
    expect(await db.get<Action>(hostedActionPath(accountId, approval!.actionId))).toMatchObject({ studioWorkId: approval!.workId, fingerprint: approval!.fingerprint });
    expect((await resumeStudioProduction(rt, address, owner, view, allowed)).changed).toBe(false);
  });

  test("a failed retained assessment keeps its identity and schedules a bounded retry", async () => {
    const db = await studioFixture();
    const token = await db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, ADDRESS, NOW, null);
      const saved = journal.append({ kind: "plan_assessed", actionId: "retry-assessment" });
      journal.write();
      return saved;
    });
    const failure = failFirstPlanWrite(db);
    await expect(deliverStudioJournalAct(runtime(failure.db), ADDRESS, token, null)).rejects.toThrow("injected plan write failure");
    expect(failure.failures()).toBe(1);
    expect(await readStudioPlanPointer(db, ADDRESS)).toBeNull();
    const saved = (await readStudioActJournal(db, ADDRESS))?.entries[token.key];
    expect(saved).toMatchObject({ tokenId: token.tokenId, failures: 1, dueAtMs: NOW + 60_000 });
    const early = watched(db);
    await expect(deliverStudioJournalAct(runtime(early.db), ADDRESS, token, null)).rejects.toThrow("act journal retry not due");
    expect(early.writes).toEqual([]);
    expect((await readStudioActJournal(db, ADDRESS))?.entries[token.key]).toEqual(saved);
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
