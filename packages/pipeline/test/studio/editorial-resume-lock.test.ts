import { expect, spyOn, test } from "bun:test";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { OperationRepository } from "../../src/hosted/operation-state.ts";
import { StateConflict, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { TEST_READINESS } from "../../../../apps/studio/proof/archive-readiness-fixture.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioArtifactRevisionPath, studioDigest, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadHistory } from "../../src/hosted/state-history.ts";
import { deliverStudioJournalAct } from "../../src/hosted/studio/act-journal.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { prepareStudioActJournal, readStudioActJournal, studioActJournalPath, type StudioActJournal, type StudioJournalAct } from "../../src/hosted/studio/act-journal-store.ts";
import { studioChangeSendReadinessPath } from "../../src/hosted/studio/change-send-index.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { archiveStudioProduction, pauseStudioProduction, restoreStudioProduction } from "../../src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction } from "../../src/hosted/studio/production-resume.ts";
import { readStudioResumeAct } from "../../src/hosted/studio/resume-hold.ts";
import { readStageBinding, recordStageCall, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageCallView } from "../../src/hosted/studio/stage-view.ts";
import { editorialRenderIndexPath } from "../../src/hosted/studio/editorial/renders.ts";
import { canMakeFinal, finishingLock } from "../../src/hosted/studio/editorial/finishing-candidates.ts";
import { nudgeStudioWork, type StudioWorkRuntime } from "../../src/hosted/studio/work-index.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";
import { withSimulatedHoldWriterCutover } from "./fixtures/hold-cutover-simulation.ts";
import { spend, studioRuntime } from "./fixtures/l-prod-world.ts";
import { ADDRESS, OWNER, clock, committedFixture, editDocument, lockIntent, ownMedia, passAllShots, passAssembly, passAudio, passCutLock, runOf, runtimeOf, seedWorld, takeRefs, writeCut, writeNamedDocument } from "./fixtures/produce-flow.ts";

const person = { kind: "person" as const, accountId: ADDRESS.accountId };
const allowed = async () => true;

async function world(secondCut = false) {
  const { db, release } = await seedWorld();
  const { media: _media, ...base } = studioRuntime(db, release);
  let renderStarts = 0;
  const rt = withSimulatedHoldWriterCutover({ ...base, editorial: { worker: null, jobs: { start: async () => { renderStarts++; return false; } } } });
  await ensureStudioTitle(db, ADDRESS, "Final checks resume");
  await ensureStudioIndexEntry(db, ADDRESS.accountId, ADDRESS.productionId, new Date(clock()).toISOString());
  await db.transaction(async (tx) => tx.set(studioChangeSendReadinessPath(ADDRESS), TEST_READINESS));
  await lockIntent(db, release);
  await passAllShots(db, runtimeOf(release, spend), release);
  // The fixture's fake provider results do not include billing evidence. Close their reservations at their recorded ceilings.
  const operations = new OperationRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: rt.maxClockSkewMs, authority: {
    async quote() { throw new Error("unexpected quote"); },
    async dispatch() { throw new Error("unexpected dispatch"); },
    async cost() { throw new Error("unexpected cost"); },
  } });
  for (const entry of await readOperationLedger(db, ADDRESS.accountId, ADDRESS.productionId)) {
    await operations.writeOffOperation({ operationId: entry.operationId, evidenceDigest: studioDigest(entry.operationId), states: ["result_ready"] });
  }
  await passAudio(db, release);
  const takes = await takeRefs(db, F3_SHOT_IDS);
  await writeCut(db, takes);
  if (secondCut) {
    await editDocument(db, release, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 4 }));
    expect((await rederiveStudioEditDecision(db, ADDRESS, { clock })).pointer?.revision).toBe(2);
  }
  await passCutLock(db, release, takes);
  for (const artifactId of ["picture-treatment", "mix", "titles", "captions"] as const) await writeNamedDocument(db, artifactId, committedFixture(artifactId));
  for (const stageId of ["picture", "mix", "titles-captions"] as const) {
    const { binding } = await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId[stageId], release);
    const id = `call_resume_${stageId}`;
    await db.transaction(async (tx) => {
      tx.set(studioStageCallPath(ADDRESS, stageId, id), { schemaVersion: 1, id, productionId: ADDRESS.productionId, stageId, call: "accept", binding, version: 1, noteIds: [], actor: OWNER, createdAt: new Date(clock()).toISOString() });
      tx.set(studioStageCallsHeadPath(ADDRESS, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId, callIds: [id] });
    });
  }
  await passAssembly(db, release);
  const shown = await readStudioStageCallView(rt, ADDRESS, person, "qc", { reads: { release, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" });
  expect(shown.waiting).toBe(true);
  const qc = await recordStageCall(rt, ADDRESS, { person, call: "accept", clientViewDigest: shown.viewDigest, view: shown, expectedEpoch: null });
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]?.act).toEqual({ kind: "stage_call", stageId: "qc", callId: qc.callId });
  return { db, release, rt, qc, renderStarts: () => renderStarts };
}

async function holdAndResume(rt: StudioRuntime) {
  // Pause refuses an already deliverable journal entry; Archive can retain it, then Restore leaves it paused.
  await expect(pauseStudioProduction(rt, ADDRESS, person, allowed)).rejects.toMatchObject({ code: "busy" });
  expect(await archiveStudioProduction(rt, ADDRESS, person, allowed)).toEqual({ changed: true });
  expect(await restoreStudioProduction(rt, ADDRESS, person, allowed)).toEqual({ changed: true });
  const view = await readStudioResumeView(rt, ADDRESS, person, allowed);
  expect(view.refusal).toBeNull();
  expect((await resumeStudioProduction(rt, ADDRESS, person, view, allowed)).changed).toBe(true);
  return view.holdId;
}

function wakeRuntime(rt: StudioRuntime, outcomes: string[]): StudioWorkRuntime {
  return {
    db: rt.db, clock: rt.clock!, maxClockSkewMs: rt.maxClockSkewMs, workerId: "qc-resume", leaseMs: rt.leaseMs,
    releaseKey: studioDigest("qc-resume-test"),
    async stepMedia() { throw new Error("unexpected media work"); },
    async stepGeneration() { throw new Error("unexpected generation work"); },
    async afterWork() { throw new Error("unexpected after-work"); },
    async reconcileUnknown() { throw new Error("unexpected provider work"); },
    async settle() { return 0; },
    async productions() { return []; },
    async deliverJournalAct(address, token, epoch) { const result = await deliverStudioJournalAct(rt, address, token, epoch); outcomes.push(result); return result; },
    log() {},
  };
}

async function produceLocks(rt: StudioRuntime) {
  const head = await readStudioHead(rt.db, ADDRESS);
  if (!head) throw new Error("missing controller head");
  return (await loadHistory(rt.db, studioProductionScope(ADDRESS.accountId, ADDRESS.productionId), head))
    .filter((entry) => entry.kind === "studio.lock" && entry.payload !== null && typeof entry.payload === "object" && !Array.isArray(entry.payload) && entry.payload.station === "produce");
}

async function append(rt: StudioRuntime, act: StudioJournalAct) {
  return rt.db.transaction(async (tx) => {
    const prepared = await prepareStudioActJournal(tx, ADDRESS, clock(), null);
    const token = prepared.append(act);
    prepared.write();
    return token;
  });
}

/** Record committed lock and acknowledgement transactions, or inject one lock-commit conflict. */
function observeLock(rt: StudioRuntime, journalKey: string, conflict = false) {
  const events: string[] = [];
  let injected = false;
  const db: StateDatabase = {
    get: rt.db.get.bind(rt.db),
    listActions: rt.db.listActions.bind(rt.db),
    async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      let locked = false, acknowledged = false, hadToken = false;
      const result = await rt.db.transaction((tx) => body({
        get: async <V>(path: string) => {
          const value = await tx.get<V>(path);
          if (path === studioActJournalPath(ADDRESS)) hadToken = (value as StudioActJournal | null)?.entries[journalKey] !== undefined;
          return value;
        },
        create: (path, value) => {
          if (value !== null && typeof value === "object" && "kind" in value && value.kind === "studio.lock" && "payload" in value
            && value.payload !== null && typeof value.payload === "object" && "station" in value.payload && value.payload.station === "produce") {
            if (conflict && !injected) { injected = true; throw new StateConflict("injected produce lock conflict"); }
            locked = true;
          }
          tx.create(path, value);
        },
        set: (path, value) => {
          if (path === studioActJournalPath(ADDRESS) && !(value as StudioActJournal).entries[journalKey]) acknowledged = true;
          tx.set(path, value);
        },
        delete: (path) => { if (path === studioActJournalPath(ADDRESS)) acknowledged = true; tx.delete(path); },
      }));
      if (locked) events.push("lock committed");
      if (acknowledged && hadToken) events.push("token acknowledged");
      return result;
    },
  };
  return { rt: { ...rt, db }, events, injected: () => injected };
}

test("Resume replays the retained Final checks acceptance before acknowledging its token", async () => {
  const { db, rt, qc, renderStarts } = await world();
  expect(await produceLocks(rt)).toHaveLength(0);
  const epoch = await holdAndResume(rt);
  const released = await readStudioResumeAct(db, ADDRESS, epoch);
  if (released?.format !== "studio-resume-act-v2") throw new Error("reviewed release missing");
  expect(released.journal).toContainEqual(qc.continuation);
  const beforeRenders = await db.get(editorialRenderIndexPath(ADDRESS));
  const outcomes: string[] = [];
  const observed = observeLock(rt, qc.continuation.key);
  await nudgeStudioWork(wakeRuntime(observed.rt, outcomes), ADDRESS, { budgetMs: 10_000 });
  expect(observed.events).toEqual(["lock committed", "token acknowledged"]);
  expect(outcomes).toContain("delivered");
  expect(Object.values((await readStudioActJournal(db, ADDRESS))?.entries ?? {}).some((entry) => entry.act.kind === "make_ready")).toBe(false);
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toBeUndefined();
  const locks = await produceLocks(rt);
  expect(locks).toHaveLength(1);
  const payload = locks[0]!.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload) || !payload.manifest) throw new Error("missing lock manifest");
  expect((await runOf(db)).run.stations.find((station) => station.slug === "deliver")?.units[0]?.outputs).toEqual([studioDigest(payload.manifest)]);
  expect(await db.get(editorialRenderIndexPath(ADDRESS))).toEqual(beforeRenders);
  expect(renderStarts()).toBe(0);
}, 120_000);

test("a different retained stage call does not advance editorial or lock current QC", async () => {
  const { db, rt, qc, renderStarts } = await world();
  const other = await append(rt, { kind: "stage_call", stageId: "brief", callId: "call_other_stage" });
  const epoch = await holdAndResume(rt);
  const released = await readStudioResumeAct(db, ADDRESS, epoch);
  if (released?.format !== "studio-resume-act-v2") throw new Error("reviewed release missing");
  expect(released.journal).toEqual(expect.arrayContaining([qc.continuation, other]));
  const beforeRenders = await db.get(editorialRenderIndexPath(ADDRESS));
  await deliverStudioJournalAct(rt, ADDRESS, other, epoch);
  expect(await produceLocks(rt)).toHaveLength(0);
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]?.tokenId).toBe(qc.continuation.tokenId);
  expect(await db.get(editorialRenderIndexPath(ADDRESS))).toEqual(beforeRenders);
  expect(renderStarts()).toBe(0);
  expect(Object.values((await readStudioActJournal(db, ADDRESS))?.entries ?? {}).some((entry) => entry.act.kind === "make_ready")).toBe(false);
}, 120_000);

test("a lock conflict retains the reviewed token and a later retry commits it", async () => {
  const { db, rt, qc } = await world();
  const epoch = await holdAndResume(rt);
  let now = clock();
  const observed = observeLock({ ...rt, clock: () => now }, qc.continuation.key, true);
  await expect(deliverStudioJournalAct(observed.rt, ADDRESS, qc.continuation, epoch)).rejects.toThrow("injected produce lock conflict");
  expect(observed.injected()).toBe(true);
  expect(observed.events).toEqual([]);
  expect(await produceLocks(rt)).toHaveLength(0);
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toMatchObject({
    tokenId: qc.continuation.tokenId, failures: 1, dueAtMs: now + 60_000,
  });
  now += 60_000;
  expect(await deliverStudioJournalAct(observed.rt, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect(observed.events).toEqual(["lock committed", "token acknowledged"]);
  expect(await produceLocks(rt)).toHaveLength(1);
}, 120_000);

test("a current acceptance waits without acknowledgement until its finishing prerequisites return", async () => {
  const { db, rt, qc, release } = await world();
  const epoch = await holdAndResume(rt);
  const path = studioStageCallsHeadPath(ADDRESS, "mix");
  const original = await db.get(path);
  const binding = (await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.qc, release)).binding.digest;
  await db.transaction(async (tx) => tx.delete(path));
  expect((await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.qc, release)).binding.digest).toBe(binding);
  expect((await canMakeFinal(rt, ADDRESS)).ok).toBe(false);
  let now = clock();
  const timed = { ...rt, clock: () => now };
  expect(await deliverStudioJournalAct(timed, ADDRESS, qc.continuation, epoch)).toBe("waiting");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toMatchObject({
    tokenId: qc.continuation.tokenId, failures: 0, dueAtMs: now + 15_000,
  });
  expect(await produceLocks(rt)).toHaveLength(0);
  await db.transaction(async (tx) => tx.set(path, original));
  now += 15_000;
  expect(await deliverStudioJournalAct(timed, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect(await produceLocks(rt)).toHaveLength(1);
}, 120_000);

test("a retained superseded QC acceptance cannot lock for a newer acceptance", async () => {
  const { db, rt, qc } = await world();
  const oldPath = studioStageCallPath(ADDRESS, "qc", qc.callId);
  const old = await db.get<Record<string, unknown>>(oldPath);
  if (!old) throw new Error("missing accepted QC call");
  const newerId = "call_newer_qc_accept";
  await db.transaction(async (tx) => {
    tx.create(studioStageCallPath(ADDRESS, "qc", newerId), { ...old, id: newerId });
    tx.set(studioStageCallsHeadPath(ADDRESS, "qc"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "qc", callIds: [qc.callId, newerId] });
  });
  const newer = await append(rt, { kind: "stage_call", stageId: "qc", callId: newerId });
  const epoch = await holdAndResume(rt);
  expect(await deliverStudioJournalAct(rt, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect(await produceLocks(rt)).toHaveLength(0);
  expect((await readStudioActJournal(db, ADDRESS))?.entries[newer.key]?.tokenId).toBe(newer.tokenId);
  expect(await deliverStudioJournalAct(rt, ADDRESS, newer, epoch)).toBe("delivered");
  expect(await produceLocks(rt)).toHaveLength(1);
}, 120_000);

test("a recut supersedes a retained QC acceptance before the new picture is locked", async () => {
  const { db, release, rt, qc, renderStarts } = await world(true);
  const acceptedCut = await readStudioArtifact(db, { ...ADDRESS, artifactId: "finished-cut" });
  const acceptedEdit = await readStudioArtifact(db, { ...ADDRESS, artifactId: "edit-decision" });
  expect(acceptedEdit?.revision.revision).toBe(2);
  expect(acceptedCut?.revision.inputs).toContainEqual({ artifactId: "edit-decision", revision: 2, digest: acceptedEdit!.revision.digest });
  const call = await db.get<{ readonly binding: { readonly artifacts: readonly unknown[] } }>(studioStageCallPath(ADDRESS, "qc", qc.callId));
  expect(call?.binding.artifacts).toContainEqual({ artifactId: "finished-cut", revision: acceptedCut!.revision.revision, digest: acceptedCut!.revision.digest });

  await editDocument(db, release, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 5 }));
  expect((await rederiveStudioEditDecision(db, ADDRESS, { clock })).pointer?.revision).toBe(3);
  expect((await finishingLock(rt, ADDRESS)).decision).toBeNull();
  expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: "finished-cut" }))?.revision).toEqual(acceptedCut?.revision);
  const epoch = await holdAndResume(rt);
  const released = await readStudioResumeAct(db, ADDRESS, epoch);
  if (released?.format !== "studio-resume-act-v2") throw new Error("reviewed release missing");
  expect(released.journal).toContainEqual(qc.continuation);

  const outcomes: string[] = [];
  const observed = observeLock(rt, qc.continuation.key);
  const log = spyOn(console, "info").mockImplementation(() => {});
  try {
    await nudgeStudioWork(wakeRuntime(observed.rt, outcomes), ADDRESS, { budgetMs: 10_000 });
    expect(outcomes).toContain("delivered");
    expect(observed.events).toEqual(["token acknowledged"]);
    expect(log).toHaveBeenCalledWith(JSON.stringify({ event: "studio_final_checks_acceptance_superseded", callId: qc.callId, reason: "edit_decision" }));
    expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toBeUndefined();
    expect(await produceLocks(rt)).toHaveLength(0);
    expect(renderStarts()).toBe(0);
    await nudgeStudioWork(wakeRuntime(observed.rt, outcomes), ADDRESS, { budgetMs: 10_000 });
    expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toBeUndefined();
    expect(log).toHaveBeenCalledTimes(1);
    expect(await produceLocks(rt)).toHaveLength(0);
  } finally {
    log.mockRestore();
  }
}, 120_000);

test("a retained current QC acceptance waits when only the picture lock is unavailable", async () => {
  const { db, release, rt, qc } = await world(true);
  const epoch = await holdAndResume(rt);
  const acceptedEdit = await readStudioArtifact(db, { ...ADDRESS, artifactId: "edit-decision" });
  const acceptedCut = await readStudioArtifact(db, { ...ADDRESS, artifactId: "finished-cut" });
  await editDocument(db, release, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 5 }));
  expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: "edit-decision" }))?.revision).toEqual(acceptedEdit?.revision);
  expect((await readStudioArtifact(db, { ...ADDRESS, artifactId: "finished-cut" }))?.revision).toEqual(acceptedCut?.revision);
  expect((await finishingLock(rt, ADDRESS)).decision).toBeNull();

  expect(await deliverStudioJournalAct(rt, ADDRESS, qc.continuation, epoch)).toBe("waiting");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toMatchObject({ tokenId: qc.continuation.tokenId, failures: 0 });
  expect(await produceLocks(rt)).toHaveLength(0);
  await editDocument(db, release, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 4 }));
  expect((await finishingLock(rt, ADDRESS)).decision?.revision).toBe(2);
  const later = { ...rt, clock: () => clock() + 15_000 };
  expect(await deliverStudioJournalAct(later, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toBeUndefined();
  expect(await produceLocks(rt)).toHaveLength(1);
}, 120_000);

test("a current QC acceptance waits when the reviewed render has no edit lineage", async () => {
  const { db, rt, qc } = await world(true);
  const original = await readStudioArtifact(db, { ...ADDRESS, artifactId: "finished-cut" });
  if (!original?.revision.inputs) throw new Error("missing original render lineage");
  const path = studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, "finished-cut", original.revision.revision);
  const epoch = await holdAndResume(rt);
  await db.transaction(async (tx) => tx.set(path, { ...original.revision, inputs: original.revision.inputs!.filter((item) => item.artifactId !== "edit-decision") }));
  expect((await finishingLock(rt, ADDRESS)).decision?.revision).toBe(2);
  expect(await deliverStudioJournalAct(rt, ADDRESS, qc.continuation, epoch)).toBe("waiting");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]?.tokenId).toBe(qc.continuation.tokenId);
  expect(await produceLocks(rt)).toHaveLength(0);
  await db.transaction(async (tx) => tx.set(path, original.revision));
  const later = { ...rt, clock: () => clock() + 15_000 };
  expect(await deliverStudioJournalAct(later, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect(await produceLocks(rt)).toHaveLength(1);
}, 120_000);

test("a newer QC call supersedes the retained call while the picture lock is unavailable", async () => {
  const { db, release, rt, qc } = await world(true);
  const old = await db.get<Record<string, unknown>>(studioStageCallPath(ADDRESS, "qc", qc.callId));
  if (!old) throw new Error("missing accepted QC call");
  const newerId = "call_newer_while_unlocked";
  await db.transaction(async (tx) => {
    tx.create(studioStageCallPath(ADDRESS, "qc", newerId), { ...old, id: newerId });
    tx.set(studioStageCallsHeadPath(ADDRESS, "qc"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "qc", callIds: [qc.callId, newerId] });
  });
  const newer = await append(rt, { kind: "stage_call", stageId: "qc", callId: newerId });
  const epoch = await holdAndResume(rt);
  await editDocument(db, release, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 5 }));
  expect((await finishingLock(rt, ADDRESS)).decision).toBeNull();
  expect(await deliverStudioJournalAct(rt, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toBeUndefined();
  expect((await readStudioActJournal(db, ADDRESS))?.entries[newer.key]?.tokenId).toBe(newer.tokenId);
  expect(await produceLocks(rt)).toHaveLength(0);
}, 120_000);

test("a newer finished cut supersedes its retained QC call while the picture lock is unavailable", async () => {
  const { db, release, rt, qc } = await world(true);
  const original = await readStudioArtifact(db, { ...ADDRESS, artifactId: "finished-cut" });
  if (!original?.revision.inputs || !original.revision.inputDigest) throw new Error("missing original render lineage");
  const epoch = await holdAndResume(rt);
  const digest = studioDigest("new finished render for the same edit");
  await ownMedia(db, digest, "video/mp4");
  await writeStudioArtifact(db, { lineage: original.revision.inputs?.length ? { from: "sources", refs: original.revision.inputs } : { from: "no_recording_content" },
    ...ADDRESS, artifactId: "finished-cut", type: "finished-cut", baseRevision: original.revision.revision,
    content: null, digest, author: { kind: "system", component: "studio.editorial" }, origin: "transform",
    inputs: original.revision.inputs, inputDigest: original.revision.inputDigest, summary: "New finished cut",
  }, { clock });
  await editDocument(db, release, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 5 }));
  expect((await finishingLock(rt, ADDRESS)).decision).toBeNull();
  expect(await deliverStudioJournalAct(rt, ADDRESS, qc.continuation, epoch)).toBe("delivered");
  expect((await readStudioActJournal(db, ADDRESS))?.entries[qc.continuation.key]).toBeUndefined();
  expect(await produceLocks(rt)).toHaveLength(0);
}, 120_000);
