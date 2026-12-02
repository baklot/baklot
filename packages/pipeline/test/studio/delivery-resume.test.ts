import { describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import { acceptDeliveryFixtureStage, seedDeliveryCut, writeDeliveryFixtureSpecifications } from "../../../../apps/studio/proof/fixtures/delivery-production.ts";
import { studioWorkRuntime } from "../../../../apps/studio/server/runtime.ts";
import type { StudioServerDeps } from "../../../../apps/studio/server/deps.ts";
import { hostedProductionPath, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { readStudioActJournal, studioActJournalPath } from "../../src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { studioMastersStart } from "../../src/hosted/studio/delivery/masters.ts";
import { readStudioDeliveryResume, resumeStudioDeliveryWork } from "../../src/hosted/studio/delivery/resume.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, runStudioDeliveryWork, StudioDeliveryFailure } from "../../src/hosted/studio/delivery/work.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { pauseStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { STUDIO_RESUME_HOLD_FORMAT, readStudioResumeHold, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import { nudgeStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { ACCOUNT, ADDRESS, clock, ownMedia, person } from "./fixtures/produce-flow.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { runtimeWithFixedReadiness } from "./fixtures/readiness-port.ts";

const owner = person(ACCOUNT);
const allow = async () => true;
const root = hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId);
const headPath = `${root}/deliveryWork/head`;
const recordPath = (id: string) => `${headPath}/records/${id}`;
const resumePath = (holdId: string) => `${root}/deliveryWork/resume-${holdId}`;

async function readyMasters() {
  const world = await seedDeliveryCut();
  for (const stage of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, stage);
  for (const [artifactId, mediaType, sources] of [
    ["program-mix", "audio/wav", ["edit-decision", "mix"]],
    ["finished-cut", "video/mp4", ["edit-decision", "picture-treatment", "titles", "program-mix"]],
  ] as const) {
    const state = (await readStudioProductionView(world.db, ADDRESS, world.release)).state;
    const binding = studioArtifactInputDigest(state, artifactId);
    if (!binding.ok) throw new Error(`${artifactId}: ${binding.reasons.join("; ")}`);
    const inputs = sources.map((id) => {
      const item = state.artifacts.get(id);
      if (!item) throw new Error(`${artifactId} needs ${id}`);
      return { artifactId: id, revision: item.revision, digest: item.digest };
    });
    const digest = studioDigest({ fixture: artifactId });
    await ownMedia(world.db, digest, mediaType);
    const previous = await readStudioArtifact(world.db, { ...ADDRESS, artifactId });
    await writeStudioArtifact(world.db, { lineage: { from: "no_recording_content" }, ...ADDRESS, artifactId, type: artifactId, baseRevision: previous?.revision.revision ?? null,
      content: null, digest, author: { kind: "system", component: "delivery-resume-test" }, origin: "transform", inputs, inputDigest: binding.digest,
      summary: "Fixture program" }, { clock });
  }
  await writeDeliveryFixtureSpecifications(world);
  await acceptDeliveryFixtureStage(world, "master-spec");
  // This in-memory upstream fixture does not settle its fake provider calls or drain their continuations.
  // Start the delivery exercise with those unrelated simulated operations absent.
  await world.db.transaction(async (tx) => {
    const paths = [`${root}/accounting/budget`, `${root}/stationBudgets/sources`, `${root}/stationBudgets/takes`];
    const budgets = await Promise.all(paths.map((path) => tx.get<Record<string, unknown>>(path)));
    for (const [index, budget] of budgets.entries()) if (budget) tx.set(paths[index]!, { ...budget, reservedMicros: 0 });
    tx.delete(`${root}/operationLedger/head`);
    tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS);
    tx.delete(studioActJournalPath(ADDRESS));
    tx.delete(`${root}/studioWork/afterWork`);
  });
  const launches: string[] = [];
  const rt: StudioRuntime = withSimulatedHoldWriterCutover({ ...studioRuntime(world.db, world.release),
    delivery: { jobs: { start: async ({ workId }) => { launches.push(workId); return true; } }, tool: null, signer: null },
  });
  const candidate = await studioMastersStart(rt, ADDRESS);
  if (!candidate) throw new Error("fixture has no masters candidate");
  return { ...world, rt, launches, candidate };
}

function wakeRuntime(rt: StudioRuntime, logs: string[] = []): StudioWorkRuntime {
  return {
    db: rt.db, clock, maxClockSkewMs: rt.maxClockSkewMs, workerId: "delivery-resume-test", leaseMs: 60_000, releaseKey: studioDigest("release"),
    async stepMedia() { throw new Error("unexpected media step"); },
    async stepGeneration() { throw new Error("unexpected generation step"); },
    async afterWork() { throw new Error("unexpected after-work delivery"); },
    async reconcileUnknown() { throw new Error("unexpected reconciliation"); },
    async settle() { return 0; }, async productions() { return []; },
    resumeDelivery: (address, holdId) => resumeStudioDeliveryWork(rt, address, holdId),
    log(line) { logs.push(line); },
  } as StudioWorkRuntime;
}

async function queuedAndPaused() {
  const world = await readyMasters();
  const [oldId] = await advanceStudioDeliveryWork(world.rt, ADDRESS, { kind: "state", cause: "before-pause", person: owner });
  if (!oldId) throw new Error("fixture did not queue masters");
  await pauseStudioProduction(world.rt, ADDRESS, owner, allow);
  return { ...world, oldId };
}

describe("delivery Resume hand-off", () => {
  test("Resume lists the stopped masters and its wake queues them under the hold epoch", async () => {
    const { db, rt, candidate, oldId, launches } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    expect(view.refusal).toBeNull();
    expect(view.items).toContainEqual({ id: "delivery:masters", kind: "continuation", label: "Master format: make the masters", availability: "ready", cost: "no_studio_charge" });
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    expect(await db.get(resumePath(view.holdId))).toEqual({ format: "studio-delivery-resume-v1", holdId: view.holdId,
      previewDigest: view.previewDigest, entries: [{ kind: "masters", inputDigest: candidate.inputDigest, prior: oldId }] });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    const next = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
    expect(next).toMatchObject({ state: "queued", epoch: view.holdId, attempt: 2, startedBy: { kind: "resume", id: view.holdId, person: owner } });
    expect(next?.workId).not.toBe(oldId);
    expect(await db.get(recordPath(oldId))).toMatchObject({ state: "superseded" });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
    expect(launches).toEqual([oldId, next!.workId]);
    const head = await db.get(headPath);
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await db.get(headPath)).toEqual(head);
    expect(launches).toEqual([oldId, next!.workId]);
  }, 75_000);

  test("the pending wake dispatches the same queued record after a crash before launch", async () => {
    const { db, rt, oldId, launches } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    const crashed = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async () => { throw new Error("crash before launch"); } } } } as StudioRuntime;
    await expect(resumeStudioDeliveryWork(crashed, ADDRESS, view.holdId)).rejects.toThrow("crash before launch");
    const queued = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
    expect(queued).toMatchObject({ state: "queued", epoch: view.holdId, attempt: 2 });
    expect(queued?.launchAccepted).toBeUndefined();
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await readLatestStudioDeliveryWork(db, ADDRESS, "masters")).toMatchObject({ workId: queued!.workId, launchAccepted: true });
    expect(launches).toEqual([oldId, queued!.workId]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("the wake stays pending while a dead dispatcher's claim is live, and a sweep after it lapses launches the reviewed record", async () => {
    const { db, rt, oldId, launches } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    // A dispatcher commits the queued record under its claim and dies before its launch is answered.
    const started = Promise.withResolvers<void>();
    const dying = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async () => { started.resolve(); return Promise.withResolvers<boolean>().promise; } } } } as StudioRuntime;
    void resumeStudioDeliveryWork(dying, ADDRESS, view.holdId);
    await started.promise;
    const queued = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
    expect(queued).toMatchObject({ state: "queued", epoch: view.holdId, lease: { owner: "studio-delivery" } });
    expect(queued?.launchAccepted).toBeUndefined();
    // A real sweep before the claim lapses launches nothing and leaves the wake pending.
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    expect(launches).toEqual([oldId]);
    // After it lapses, the same sweep launches the same record and closes the wake.
    const later = { ...rt, clock: () => clock() + 61_000 } as StudioRuntime;
    await nudgeStudioWork(wakeRuntime(later), ADDRESS, { budgetMs: 10_000 });
    expect(launches).toEqual([oldId, queued!.workId]);
    expect(await readLatestStudioDeliveryWork(db, ADDRESS, "masters")).toMatchObject({ workId: queued!.workId, launchAccepted: true });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("a claim that expires during one sweep keeps the wake pending, and the next sweep launches the record", async () => {
    const { db, rt, oldId, launches } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    const started = Promise.withResolvers<void>();
    const dying = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async () => { started.resolve(); return Promise.withResolvers<boolean>().promise; } } } } as StudioRuntime;
    void resumeStudioDeliveryWork(dying, ADDRESS, view.holdId);
    await started.promise;
    const queued = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
    const expiresAt = Date.parse(queued!.lease!.until);
    // The sweep's clock moves 20 s on every reading, starting 15 s before the claim lapses: it crosses the expiry within this one sweep.
    let readings = 0;
    const crossing = { ...rt, clock: () => expiresAt - 15_000 + 20_000 * readings++ } as StudioRuntime;
    await nudgeStudioWork(wakeRuntime(crossing), ADDRESS, { budgetMs: 10_000 });
    expect(readings).toBeGreaterThan(0);
    expect(launches).toEqual([oldId]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    const later = { ...rt, clock: () => expiresAt + 1_000 } as StudioRuntime;
    await nudgeStudioWork(wakeRuntime(later), ADDRESS, { budgetMs: 10_000 });
    expect(launches).toEqual([oldId, queued!.workId]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("nothing due produces no delivery row or record and the wake completes", async () => {
    const db = new MemoryStateDatabase();
    await seedStudioStarter(db, ADDRESS, owner, { clock });
    await ensureStudioTitle(db, ADDRESS, "A local production");
    await ensureStudioIndexEntry(db, ACCOUNT, ADDRESS.productionId, new Date(clock()).toISOString());
    await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
    const rt = withSimulatedHoldWriterCutover(runtimeWithFixedReadiness({ db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null }));
    await pauseStudioProduction(rt, ADDRESS, owner, allow);
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    expect(view.items.filter((item) => item.id.startsWith("delivery:"))).toEqual([]);
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    expect(await db.get(resumePath(view.holdId))).toBeNull();
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("work due but never queued is named and remains queued when the delivery port is absent", async () => {
    const { db, rt, candidate, launches } = await readyMasters();
    const { delivery: _delivery, ...withoutDelivery } = rt;
    await pauseStudioProduction(withoutDelivery, ADDRESS, owner, allow);
    const view = await readStudioResumeView(withoutDelivery, ADDRESS, owner, allow);
    await resumeStudioProduction(withoutDelivery, ADDRESS, owner, view, allow);
    expect(await db.get(resumePath(view.holdId))).toMatchObject({
      entries: [{ kind: "masters", inputDigest: candidate.inputDigest, prior: null }],
    });
    await nudgeStudioWork(wakeRuntime(withoutDelivery), ADDRESS, { budgetMs: 10_000 });
    expect(await readLatestStudioDeliveryWork(db, ADDRESS, "masters")).toMatchObject({
      state: "queued", epoch: view.holdId, launchAccepted: false, startedBy: { kind: "resume", person: owner },
    });
    expect(launches).toEqual([]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("a deferred wake replays without queuing the reviewed work twice", async () => {
    const { db, rt, oldId, launches } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    const first = { ...wakeRuntime(rt), resumeDelivery: async () => {
      expect(await resumeStudioDeliveryWork(rt, ADDRESS, view.holdId)).toBe("done");
      return "deferred" as const;
    } };
    await nudgeStudioWork(first, ADDRESS, { budgetMs: 10_000 });
    const work = await readLatestStudioDeliveryWork(db, ADDRESS, "masters");
    expect(work).toMatchObject({ state: "queued", epoch: view.holdId });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "pending" });
    const head = await db.get(headPath);
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await db.get(headPath)).toEqual(head);
    expect(launches).toEqual([oldId, work!.workId]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("failed work is listed as blocked and Resume does not retry it", async () => {
    const { db, rt, candidate, launches } = await readyMasters();
    const [id] = await advanceStudioDeliveryWork(rt, ADDRESS, { kind: "state", cause: "before-failure", person: owner });
    if (!id) throw new Error("fixture did not queue masters");
    await runStudioDeliveryWork(rt, ADDRESS, id, { runner: "test", execute: {
      async masters() { throw new StudioDeliveryFailure("store_failed", "fixture failure"); },
      async package() { throw new Error("unexpected package"); },
    } });
    // The failed settlement left its work_finished act in the journal, and a production with an undelivered act is not quiet enough to Pause.
    const entry = (await readStudioActJournal(db, ADDRESS))?.entries[studioDigest({ kind: "work_finished", workId: id })];
    if (!entry) throw new Error("the failed work left no journal act");
    expect(await deliverStudioJournalAct(rt, ADDRESS, entry, null)).toBe("delivered");
    await pauseStudioProduction(rt, ADDRESS, owner, allow);
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    expect(view.items).toContainEqual({ id: "delivery:masters", kind: "continuation", label: "Master format: make the masters", availability: "blocked", cost: "no_studio_charge" });
    await resumeStudioProduction(rt, ADDRESS, owner, view, allow);
    expect(await db.get(resumePath(view.holdId))).toBeNull();
    await nudgeStudioWork(wakeRuntime(rt), ADDRESS, { budgetMs: 10_000 });
    expect(await readLatestStudioDeliveryWork(db, ADDRESS, "masters")).toMatchObject({ workId: id, state: "failed", inputDigest: candidate.inputDigest });
    expect(launches).toEqual([id]);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "released", wake: "done" });
  }, 75_000);

  test("a missing or mismatched record never starts work, and malformed records are refused", async () => {
    const db = new MemoryStateDatabase(), holdId = randomUUID(), at = new Date(clock()).toISOString();
    const previewDigest = studioDigest("reviewed");
    const rt = runtimeWithFixedReadiness({ db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null });
    const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: owner,
      source: { kind: "legacy_archive_entry" }, state: "released", release: { at, by: owner, previewDigest }, wake: "pending" } as const;
    await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), hold));
    const server = studioWorkRuntime({ db, clock: { now: clock } } as unknown as StudioServerDeps, rt);
    expect(typeof server.resumeDelivery).toBe("function");
    expect(await server.resumeDelivery!(ADDRESS, holdId)).toBe("done");
    const record = { format: "studio-delivery-resume-v1", holdId, previewDigest: studioDigest("another preview"),
      entries: [{ kind: "masters", inputDigest: studioDigest("inputs"), prior: null }] } as const;
    await db.transaction(async (tx) => tx.set(resumePath(holdId), record));
    const log = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await server.resumeDelivery!(ADDRESS, holdId)).toBe("done");
      expect(log).toHaveBeenCalledWith(`studio delivery resume manifest mismatched: ${ADDRESS.productionId}`);
    } finally { log.mockRestore(); }
    expect(await db.get(headPath)).toBeNull();
    for (const invalid of [
      { ...record, entries: [] },
      { ...record, entries: [record.entries[0], record.entries[0]] },
      { ...record, entries: [{ ...record.entries[0], prior: "../other" }] },
      { ...record, extra: true },
    ]) {
      await db.transaction(async (tx) => tx.set(resumePath(holdId), invalid));
      await expect(readStudioDeliveryResume(db, ADDRESS, holdId)).rejects.toThrow("invalid delivery resume record");
    }
  });

  test("a Pause racing the hand-off defers rather than crossing its epoch", async () => {
    const db = new MemoryStateDatabase(), holdId = randomUUID(), at = new Date(clock()).toISOString();
    const previewDigest = studioDigest("reviewed");
    const held = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: randomUUID(), archivedAt: at, archivedBy: owner,
      source: { kind: "legacy_archive_entry" }, state: "held" } as const;
    await db.transaction(async (tx) => {
      tx.set(root, { id: ADDRESS.productionId, revision: 1, status: "active", updatedAtMs: clock(),
        state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null } });
      tx.set(studioResumeHoldPath(ADDRESS), { ...held, holdId, state: "released", release: { at, by: owner, previewDigest }, wake: "pending" });
      tx.set(resumePath(holdId), { format: "studio-delivery-resume-v1", holdId, previewDigest,
        entries: [{ kind: "masters", inputDigest: studioDigest("inputs"), prior: null }] });
    });
    let paused = false;
    const racing: StateDatabase = {
      async get<T>(path: string) {
        if (path === root && !paused) {
          paused = true;
          await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), held));
        }
        return db.get<T>(path);
      },
      transaction: (body) => db.transaction(body),
      listActions: (account, production) => db.listActions(account, production),
    };
    const rt = runtimeWithFixedReadiness({ db: racing, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null });
    expect(await resumeStudioDeliveryWork(rt, ADDRESS, holdId)).toBe("deferred");
    expect(paused).toBe(true);
    expect(await db.get(headPath)).toBeNull();
  });

  test("a delivery record that moves between preview and Resume refuses preview_changed", async () => {
    const { db, rt, oldId } = await queuedAndPaused();
    const view = await readStudioResumeView(rt, ADDRESS, owner, allow);
    const old = await db.get<Record<string, unknown>>(recordPath(oldId));
    if (!old) throw new Error("missing queued record");
    let armed = false, injected = false;
    const raced: StateDatabase = {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (account, production) => db.listActions(account, production),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        async get<V>(path: string) {
          const value = await tx.get<V>(path);
          if (armed && !injected && path === recordPath(oldId)) {
            injected = true;
            return { ...old, updatedAt: new Date(clock() + 1).toISOString() } as V;
          }
          return value;
        },
        create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
      })),
    };
    await expect(resumeStudioProduction({ ...rt, db: raced }, ADDRESS, owner, view, async () => { armed = true; return true; })).rejects.toMatchObject({ code: "preview_changed" });
    expect(injected).toBe(true);
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held" });
    expect(await db.get(resumePath(view.holdId))).toBeNull();
    await db.transaction(async (tx) => tx.set(recordPath(oldId), { ...old, updatedAt: new Date(clock() + 1).toISOString() }));
    await expect(resumeStudioProduction(rt, ADDRESS, owner, view, allow)).rejects.toMatchObject({ code: "preview_changed" });
    expect(await readStudioResumeHold(db, ADDRESS)).toMatchObject({ state: "held" });
    await db.transaction(async (tx) => tx.set(recordPath(oldId), old));
    expect(await resumeStudioProduction(rt, ADDRESS, owner, view, allow)).toMatchObject({ changed: true });
  }, 75_000);
});
