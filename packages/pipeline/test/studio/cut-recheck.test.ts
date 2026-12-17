import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { BudgetRepository } from "../../src/hosted/budget-state.ts";
import { readOperationLedger } from "../../src/hosted/operation-ledger.ts";
import { hostedOperationPath, type ProviderOperation } from "../../src/hosted/operation-state.ts";
import { hostedActionPath, ProductionRepository, type Action, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { enqueueStudioGateAction, readStudioProductionView, recompileStudioPlan } from "../../src/hosted/studio/controller.ts";
import { CUT_UNIT, studioArtifactRevisionPath, studioDigest, studioReviewHeadPath } from "../../src/hosted/studio/contract.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { readStudioCutRecheck, recheckStudioCut, StudioCutRecheckRefused } from "../../src/hosted/studio/editorial/cut-recheck.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { seedRecheckableCut } from "./fixtures/cut-recheck.ts";
import { pauseProduction, resumedHold } from "./fixtures/hold.ts";
import { clock, editDocument, OPTIONS } from "./fixtures/produce-flow.ts";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import { editorialRenderFor, editorialRenderPath } from "../../src/hosted/studio/editorial/renders.ts";
import { studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentEntry, type StudioMediaInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";
import { admitStudioSend } from "../../src/hosted/studio/send-cutoff.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, StudioConsentFenceMoved, StudioConsentHeld } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioLayerArtifact, studioLayerArtifactRevisionPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";

function interceptReads(db: MemoryStateDatabase, onRead: (path: string, value: unknown) => Promise<void>): StateDatabase {
  return studioRecordingsThrough({
    async get<T>(path: string): Promise<T | null> {
      const value = await db.get<T>(path);
      await onRead(path, value);
      return value;
    },
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(body),
  }, db);
}

function barrier() {
  const reached = Promise.withResolvers<void>();
  const proceed = Promise.withResolvers<void>();
  return { reached: reached.promise, proceed: proceed.promise, signal: reached.resolve, release: proceed.resolve };
}

test("a resumed unchanged cut offers a check after only its tool pin moves", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const budget = await new BudgetRepository(db, fixture.address.accountId).getProductionBudget(fixture.address.productionId);
  expect(budget).toMatchObject({ reservedMicros: 0, spentMicros: 0 });
  const ledger = await readOperationLedger(db, fixture.address.accountId, fixture.address.productionId);
  expect(ledger).toHaveLength(6);
  for (const entry of ledger) {
    expect(await db.get<ProviderOperation>(hostedOperationPath(fixture.address.accountId, entry.operationId))).toMatchObject({ state: "settled", actualMicros: 0 });
  }
  const current = await readStudioCutRecheck(studioRuntime(db, fixture.releaseA), fixture.address);
  expect(current).toEqual({ state: "none", reason: "current" });
  const offer = await readStudioCutRecheck(studioRuntime(db, fixture.releaseB), fixture.address);
  expect(offer.state).toBe("offered");
  expect(await readStudioCutRecheck(studioRuntime(db, fixture.releaseB), fixture.address)).toEqual(offer);
  const instrument = fixture.releaseB.instruments["fixture-cut-lock"];
  if (!instrument) throw new Error("fixture cut instrument is missing");
  const controls = Object.fromEntries(Object.keys(instrument.controls).map((key) => [key, studioDigest("changed control")]));
  expect(Object.keys(controls).length).toBeGreaterThan(0);
  const changed = { ...fixture.releaseB, instruments: { ...fixture.releaseB.instruments, "fixture-cut-lock": { ...instrument, controls } } };
  expect(await readStudioCutRecheck(studioRuntime(db, changed), fixture.address)).toEqual({ state: "none", reason: "changed" });
  await editDocument(db, fixture.releaseB, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 4 }));
  await rederiveStudioEditDecision(db, fixture.address, { clock });
  const edited = db.exportDocuments();
  expect(await readStudioCutRecheck(studioRuntime(db, fixture.releaseB), fixture.address)).toEqual({ state: "none", reason: "not_ready" });
  if (offer.state !== "offered") throw new Error("no original offer");
  await expect(recheckStudioCut(studioRuntime(db, fixture.releaseB), fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "not_offered", reason: "not_ready" });
  expect(db.exportDocuments()).toEqual(edited);
}, 15000);

test("the owner-specific seed contains a usable program and a focused check runs once", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { ownerAccountId: "test-cut-owner", hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  expect(await STUDIO_STAGE_MODULES["cut-review"].reviewSource!(rt, fixture.address, 1, "cut-review")).not.toBeNull();
  const offer = await readStudioCutRecheck(rt, fixture.address);
  expect(offer.state).toBe("offered");
  if (offer.state !== "offered") throw new Error("no offer");
  const before = db.exportDocuments();
  const count = (await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length;
  const result = await recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true });
  expect(result.actionId).toBe(offer.actionId);
  expect(result.result).toBe("env_blocked");
  const action = await db.get<Action>(hostedActionPath(fixture.address.accountId, result.actionId));
  expect(action).toMatchObject({
    status: "succeeded", paid: false, payload: { gate: "cut_lock", authority: "instrument", cost: "free" },
    result: { detail: "unimplemented: fixture-cut-lock has no registry entry", instrumentAvailable: false, result: "env_blocked" }
  });
  expect((await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length).toBe(count + 1);
  expect(await outstandingStudioActions(db, fixture.address)).toEqual([]);
  const after = db.exportDocuments();
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)));
  expect(changed.filter((key) => /operations|budgets|reservations|agentWork|renders|stageCalls|policy|resumeHold/i.test(key))).toEqual([]);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "current" });
}, 15000);

test("an owner authority refusal does not create an action", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("no offer");
  const before = db.exportDocuments();
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => false })).rejects.toMatchObject({ code: "not_found" } satisfies Partial<StudioCutRecheckRefused>);
  expect(db.exportDocuments()).toEqual(before);
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: "stale", ownerFence: async () => true })).rejects.toMatchObject({ code: "view_changed" });
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: "00000000-0000-4000-8000-000000000000", recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ message: "work_epoch_changed" });
  expect(db.exportDocuments()).toEqual(before);
  let authorityReads = 0;
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => ++authorityReads === 1 })).rejects.toMatchObject({ code: "not_found" });
  expect(await db.get(hostedActionPath(fixture.address.accountId, offer.actionId))).toBeNull();
  expect(await outstandingStudioActions(db, fixture.address)).toEqual([]);
}, 15000);

test("the real media boundary refuses judged work and a replaced lease before sending", async () => {
  const seed = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(seed, { hold: "resumed", prior: true });
  const saved = seed.exportDocuments();
  const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
  const original = registry["fixture-cut-lock"];
  let judged = false;
  const instrument: StudioMediaInstrumentEntry = {
    name: "fixture-cut-lock", kind: "media", labels: { probe: "Probe" }, judged: [],
    subject: () => ({ subjects: [{ medium: "document", files: [], input: null, documents: [] }] }),
    operation: (subject, run) => run.measure.measure({
      operation: "fixture-check", subject, checks: run.checks,
      judge: judged ? { model: { provider: "fixture", model: "fixture" }, identity: null, instructionsDigest: studioDigest("fixture") } : null
    }),
  };
  registry["fixture-cut-lock"] = instrument;
  try {
    for (const kind of ["judge", "free", "replacement"] as const) {
      const db = MemoryStateDatabase.fromDocuments(saved);
      let now = clock();
      let forwarded = 0;
      let sent = 0;
      let replacement: Action | null = null;
      const base = studioRuntime(db, fixture.releaseB);
      const rt = {
        ...base, clock: () => now, measure: {
          deadlineMs: 1000,
          async measure() {
            forwarded++;
            const offerAction = await db.get<Action>(hostedActionPath(fixture.address.accountId, actionId));
            if (!offerAction) throw new Error("missing claim");
            expect(offerAction.expiresAtMs).toBe(clock() + base.leaseMs + 1000);
            if (kind === "replacement") {
              now = offerAction.expiresAtMs! + base.maxClockSkewMs + 1;
              const production = await new ProductionRepository(db, fixture.address.accountId, { clock: () => now, maxClockSkewMs: base.maxClockSkewMs }).getProduction(fixture.address.productionId);
              if (!production) throw new Error("missing production");
              const lease = await new ProductionRepository(db, fixture.address.accountId, { clock: () => now, maxClockSkewMs: base.maxClockSkewMs })
                .claim(fixture.address.productionId, actionId, production.revision, "successor", "replacement", base.leaseMs, offerAction.workEpoch);
              if (!lease) throw new Error("successor did not claim");
              replacement = await db.get<Action>(hostedActionPath(fixture.address.accountId, actionId));
            }
            await db.transaction(admitStudioSend);
            sent++;
            return { unavailable: "fixture measurement" };
          },
        }
      };
      const offer = await readStudioCutRecheck(rt, fixture.address);
      if (offer.state !== "offered") throw new Error(`fixture not offered: ${JSON.stringify(offer)}`);
      const actionId = offer.actionId;
      judged = kind === "judge";
      const run = recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true });
      if (kind === "judge") await expect(run).rejects.toMatchObject({ code: "not_offered", reason: "not_ready" });
      else if (kind === "replacement") await expect(run).rejects.toMatchObject({ code: "busy" });
      else expect((await run).result).toBe("env_blocked");
      expect(forwarded).toBe(kind === "judge" ? 0 : 1);
      expect(sent).toBe(kind === "free" ? 1 : 0);
      if (kind === "replacement") expect(await db.get<Action>(hostedActionPath(fixture.address.accountId, actionId))).toEqual(replacement);
    }
  } finally {
    if (original === undefined) delete registry["fixture-cut-lock"];
    else registry["fixture-cut-lock"] = original;
  }
}, 20000);

test("a consent snapshot that moves during the advisory read hides the offer and refuses the press", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("fixture has no offer");
  const render = await editorialRenderFor(db, fixture.address, "cut", 1);
  if (!render) throw new Error("fixture has no render");
  const path = editorialRenderPath(fixture.address, render.renderId);
  const race = (): StateDatabase => {
    let armed = false;
    return studioRecordingsThrough({
      async get<T>(key: string): Promise<T | null> {
        const value = await db.get<T>(key);
        if (key === path) armed = true;
        return value;
      },
      listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
        if (armed) { armed = false; throw new StudioConsentFenceMoved(); }
        return body(tx);
      }),
    }, db);
  };
  const before = db.exportDocuments();
  expect(await readStudioCutRecheck({ ...rt, db: race() }, fixture.address)).toEqual({ state: "none", reason: "not_ready" });
  await expect(recheckStudioCut({ ...rt, db: race() }, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "view_changed" });
  expect(db.exportDocuments()).toEqual(before);
}, 20000);

test("the admission consent fence follows a copied recording to its original rights", async () => {
  const original = await audioRecordingFixture();
  const series = await readStudioArtifact(original.db, { ...original.address, artifactId: "series-state" });
  if (!series?.content || typeof series.content !== "object" || Array.isArray(series.content)) throw new Error("original series missing");
  await writeStudioArtifact(original.db, {
    ...original.address, artifactId: "series-state", type: "series-state", baseRevision: series.revision.revision,
    content: { ...series.content, episodeNumber: 2, inheritance: { kind: "locked", digest: studioDigest("prior") } },
    author: original.person, origin: "human_edit", summary: "Distinct episode", lineage: { from: "human_input" }
  }, { clock: AUDIO_CLOCK });
  const target = await audioRecordingFixture({ db: original.db, accountId: original.address.accountId, productionId: "cut-recheck-audio-copy", locked: false });
  try {
    await seedAudioDocuments(original.db, original.address);
    await seedAudioDocuments(target.db, target.address);
    await original.grant("ana-ruiz");
    const take = await addStudioRecording(original.rt, original.address, { ...original.input, recordingId: "R01" });
    const source = await readStudioArtifact(original.db, { ...original.address, artifactId: "cast" });
    if (!source) throw new Error("original cast missing");
    await original.db.transaction(async (tx) => tx.set(studioArtifactRevisionPath(original.address.accountId, original.address.productionId, "cast", source.revision.revision), {
      ...source.revision, inputs: [{ artifactId: take.artifactId, revision: take.revision, digest: `sha256:${original.input.hex}` }],
    }));
    const layer = { kind: "project" as const, projectId: "own" };
    const content = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };
    await writeStudioLayerArtifacts(target.db, target.address.accountId, [{
      lineage: { from: "human_input" }, layer, artifactId: "cast", type: "cast",
      baseRevision: null, content, author: target.person, origin: "human_edit", summary: "Copied cast"
    }], { clock: AUDIO_CLOCK });
    const first = await readStudioLayerArtifact(target.db, target.address.accountId, layer, "cast");
    if (!first) throw new Error("copied cast missing");
    const copy = { productionId: original.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
    await target.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(target.address.accountId, layer, "cast", 1), {
      ...first.revision, origin: "change_request", proposalId: "share-test", inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
    }));
    const compiled = await recompileStudioPlan(target.db, target.address, { clock: AUDIO_CLOCK });
    if (compiled.failures.length || !compiled.pointer) throw new Error("audio plan did not compile");
    const scope = { refs: [{ artifactId: "production-plan", revision: compiled.pointer.revision, digest: compiled.pointer.digest }], digests: [] };
    const consent = await prepareStudioConsentFence(target.rt, target.address, scope);
    expect(consent.medium === "audio" && consent.snapshot.linked.some((item) => item.productionId === original.address.productionId)).toBe(true);
    await target.db.transaction((tx) => assertStudioConsentFence(tx, target.address, new Date(AUDIO_CLOCK()).toISOString(), consent));
    await original.withdraw("ana-ruiz");
    await expect(target.db.transaction((tx) => assertStudioConsentFence(tx, target.address, new Date(AUDIO_CLOCK()).toISOString(), consent))).rejects.toBeInstanceOf(StudioConsentHeld);
  } finally { await target.close(); await original.close(); }
}, 20000);

test("a moved review fence cleans up created and reused claims without a receipt", async () => {
  const seed = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(seed, { hold: "resumed", prior: true });
  for (const reuse of [false, true]) {
    const db = MemoryStateDatabase.fromDocuments(seed.exportDocuments());
    const rt = studioRuntime(db, fixture.releaseB);
    const offered = await readStudioCutRecheck(rt, fixture.address);
    if (offered.state !== "offered") throw new Error("fixture has no offer");
    if (reuse) await enqueueStudioGateAction(db, fixture.address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: fixture.releaseB, expectedEpoch: offered.epoch });
    const count = (await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length;
    const headPath = studioReviewHeadPath(fixture.address.accountId, fixture.address.productionId);
    const actionPath = hostedActionPath(fixture.address.accountId, offered.actionId);
    let moved = false;
    const wrapped = interceptReads(db, async (path, value) => {
      if (moved || path !== actionPath || (value as Action | null)?.status !== "running") return;
      moved = true;
      await db.transaction(async (tx) => {
        const head = await tx.get<{ sequence: number }>(headPath);
        if (!head) throw new Error("fixture review head is missing");
        tx.set(headPath, { ...head, sequence: head.sequence + 1 });
      });
    });
    await expect(recheckStudioCut({ ...rt, db: wrapped }, fixture.address, { stageId: "cut-review", expectedEpoch: offered.epoch, recheckDigest: offered.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "view_changed" });
    expect(moved).toBe(true);
    const action = await db.get<Action>(actionPath);
    if (reuse) expect(action).toMatchObject({ status: "pending", owner: null, claimId: null, epoch: 1 });
    else expect(action).toBeNull();
    expect((await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length).toBe(count);
  }
}, 20000);

test("a pause after claim prevents settlement from changing any document", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("fixture has no offer");
  const path = hostedActionPath(fixture.address.accountId, offer.actionId);
  const holdPath = studioResumeHoldPath(fixture.address);
  let afterPause: ReadonlyMap<string, unknown> | undefined;
  const wrapped = interceptReads(db, async (readPath, value) => {
    if (afterPause || readPath !== path || (value as Action | null)?.status !== "running") return;
    await db.transaction(async (tx) => {
      const current = await tx.get<Record<string, unknown>>(holdPath);
      if (!current) throw new Error("fixture hold missing");
      const { release: _release, wake: _wake, ...held } = current;
      tx.set(holdPath, { ...held, state: "held" });
    });
    afterPause = db.exportDocuments();
  });
  await expect(recheckStudioCut({ ...rt, db: wrapped }, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ message: "production_paused" });
  if (!afterPause) throw new Error("the fixture did not pause during the claim");
  expect(db.exportDocuments()).toEqual(afterPause);
}, 20000);

test("a real plan recompile after claim cannot replan or publish a gate receipt", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("fixture has no offer");
  const count = (await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length;
  const path = hostedActionPath(fixture.address.accountId, offer.actionId);
  let afterRecompile: ReadonlyMap<string, unknown> | undefined;
  const wrapped = interceptReads(db, async (readPath, value) => {
    if (afterRecompile || readPath !== path || (value as Action | null)?.status !== "running") return;
    await editDocument(db, fixture.releaseB, "shot-contract/SH02", (shot) => ({ ...shot, prompt: "A different camera view of the studio." }));
    const result = await recompileStudioPlan(db, fixture.address, { clock });
    if (!result.pointer || result.failures.length) throw new Error(`recompile failed: ${JSON.stringify(result.failures)}`);
    afterRecompile = db.exportDocuments();
  });
  await expect(recheckStudioCut({ ...rt, db: wrapped }, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "view_changed" });
  expect(afterRecompile).toBeDefined();
  const expected = new Map(afterRecompile);
  expected.delete(path);
  expect(db.exportDocuments()).toEqual(expected);
  expect((await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length).toBe(count);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "not_ready" });
}, 20000);

test("losing the reviewed Resume after the offer read prevents both enqueue and reuse", async () => {
  const seed = new MemoryStateDatabase();
  const { address, releaseB } = await seedRecheckableCut(seed, { hold: "resumed", prior: true });
  const offer = await readStudioCutRecheck(studioRuntime(seed, releaseB), address);
  if (offer.state !== "offered") throw new Error("fixture has no offer");
  const act = studioResumeActPath(address, offer.epoch);
  for (const reuse of [false, true]) {
    const db = MemoryStateDatabase.fromDocuments(seed.exportDocuments());
    if (reuse) await enqueueStudioGateAction(db, address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: releaseB, expectedEpoch: offer.epoch });
    let afterRemoval: ReadonlyMap<string, unknown> | undefined;
    const wrapped = interceptReads(db, async (path, value) => {
      if (afterRemoval || path !== act || !value) return;
      await db.transaction(async (tx) => tx.delete(act));
      afterRemoval = db.exportDocuments();
    });
    const rt = { ...studioRuntime(db, releaseB), db: wrapped };
    await expect(recheckStudioCut(rt, address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true }))
      .rejects.toMatchObject({ code: "not_offered", reason: "not_ready" });
    if (!afterRemoval) throw new Error("the fixture did not remove the Resume act");
    expect(db.exportDocuments()).toEqual(afterRemoval);
  }
}, 20000);

test("a same-version render requeue refuses before an enqueue or reused claim", async () => {
  const seed = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(seed, { hold: "resumed", prior: true });
  for (const reuse of [false, true]) {
    const db = MemoryStateDatabase.fromDocuments(seed.exportDocuments());
    const rt = studioRuntime(db, fixture.releaseB);
    const offer = await readStudioCutRecheck(rt, fixture.address);
    if (offer.state !== "offered") throw new Error("fixture has no offer");
    if (reuse) await enqueueStudioGateAction(db, fixture.address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: fixture.releaseB, expectedEpoch: offer.epoch });
    const render = await editorialRenderFor(db, fixture.address, "cut", 1);
    if (!render) throw new Error("fixture has no cut render");
    const path = editorialRenderPath(fixture.address, render.renderId);
    let afterRequeue: ReadonlyMap<string, unknown> | undefined;
    const wrapped = interceptReads(db, async (readPath, value) => {
      if (afterRequeue || readPath !== path || !value) return;
      await db.transaction(async (tx) => tx.set(path, { ...render, state: "queued", outcome: null }));
      afterRequeue = db.exportDocuments();
    });
    await expect(recheckStudioCut({ ...rt, db: wrapped }, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "view_changed" });
    if (!afterRequeue) throw new Error("the fixture did not requeue the render");
    expect(db.exportDocuments()).toEqual(afterRequeue);
  }
}, 20000);

test("pause, archive and new epoch between entry and admission propagate their stopped state", async () => {
  const seed = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(seed, { hold: "resumed", prior: true });
  for (const transition of ["pause", "archive", "epoch"] as const) {
    const db = MemoryStateDatabase.fromDocuments(seed.exportDocuments());
    const rt = studioRuntime(db, fixture.releaseB);
    const offer = await readStudioCutRecheck(rt, fixture.address);
    if (offer.state !== "offered") throw new Error("fixture has no offer");
    const path = studioResumeHoldPath(fixture.address);
    let reads = 0;
    let afterStop: ReadonlyMap<string, unknown> | undefined;
    const wrapped = interceptReads(db, async (readPath, value) => {
      if (readPath !== path || ++reads !== 2 || !value || typeof value !== "object") return;
      const hold = value as Record<string, unknown>;
      await db.transaction(async (tx) => {
        if (transition === "archive") tx.set(studioArchivedPath(fixture.address.accountId), {
          format: "studio-archived-v1", productions: [{
            productionId: fixture.address.productionId, archivedAt: new Date(clock()).toISOString(), archivedBy: { kind: "person", accountId: fixture.address.accountId },
          }]
        });
        else if (transition === "epoch") tx.set(path, { ...hold, holdId: "00000000-0000-4000-8000-000000000000" });
        else {
          const { release: _release, wake: _wake, ...held } = hold;
          tx.set(path, { ...held, state: "held" });
        }
      });
      afterStop = db.exportDocuments();
    });
    const message = transition === "pause" ? "production_paused" : transition === "archive" ? "production_archived" : "work_epoch_changed";
    await expect(recheckStudioCut({ ...rt, db: wrapped }, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ message });
    if (!afterStop) throw new Error(`the fixture did not trigger ${transition}`);
    expect(db.exportDocuments()).toEqual(afterStop);
  }
}, 20000);

test("an expired claim cannot run after a successor claims the same action", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  let now = clock();
  const base = { ...studioRuntime(db, fixture.releaseB), clock: () => now };
  const offer = await readStudioCutRecheck(base, fixture.address);
  if (offer.state !== "offered") throw new Error("fixture has no offer");
  const count = (await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length;
  const path = hostedActionPath(fixture.address.accountId, offer.actionId);
  const first = barrier(), second = barrier();
  const stopped = (gate: ReturnType<typeof barrier>) => {
    let reached = false;
    return interceptReads(db, async (readPath, value) => {
      if (!reached && readPath === path && (value as Action | null)?.status === "running") {
        reached = true;
        gate.signal();
        await gate.proceed;
      }
    });
  };
  const args = { stageId: "cut-review" as const, expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true };
  const old = recheckStudioCut({ ...base, db: stopped(first) }, fixture.address, args);
  await first.reached;
  now += base.leaseMs + base.maxClockSkewMs + 1;
  const successor = recheckStudioCut({ ...base, db: stopped(second) }, fixture.address, args);
  await second.reached;
  const afterReplacement = db.exportDocuments();
  first.release();
  await expect(old).rejects.toMatchObject({ code: "busy" });
  expect(db.exportDocuments()).toEqual(afterReplacement);
  second.release();
  expect((await successor).actionId).toBe(offer.actionId);
  expect((await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length).toBe(count + 1);
}, 20000);

test("never-resumed, paused and unchecked cuts do not offer or perform a check", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "none", prior: false });
  const rt = studioRuntime(db, fixture.releaseB);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "not_resumed" });
  const snapshot = db.exportDocuments();
  await pauseProduction(db, fixture.address);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "not_active" });
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: "00000000-0000-4000-8000-000000000000", recheckDigest: "old", ownerFence: async () => true })).rejects.toMatchObject({ message: "production_paused" });
  const resumed = MemoryStateDatabase.fromDocuments(snapshot);
  await resumedHold(resumed, fixture.address);
  expect(await readStudioCutRecheck(studioRuntime(resumed, fixture.releaseB), fixture.address)).toEqual({ state: "none", reason: "no_prior_check" });
}, 15000);

test("a busy production refuses without writing and concurrent owners run at most once", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("no offer");
  const initial = db.exportDocuments();
  const otherId = "busy-cut-recheck-fixture";
  await db.transaction(async (tx) => tx.create(hostedActionPath(fixture.address.accountId, otherId), {
    id: otherId, productionId: fixture.address.productionId, kind: "fixture.other", paid: false, payload: {}, fingerprint: otherId,
    status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null,
  }));
  expect((await readStudioCutRecheck(rt, fixture.address)).state).toBe("busy");
  const blocked = db.exportDocuments();
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "busy" });
  expect(db.exportDocuments()).toEqual(blocked);
  const queued = MemoryStateDatabase.fromDocuments(initial);
  const pending = await enqueueStudioGateAction(queued, fixture.address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: fixture.releaseB, expectedEpoch: offer.epoch });
  const queuedRt = studioRuntime(queued, fixture.releaseB);
  const queuedOffer = await readStudioCutRecheck(queuedRt, fixture.address);
  expect(queuedOffer).toMatchObject({ state: "offered", pendingActionId: pending.action.id });
  const pendingState = queued.exportDocuments();
  const leased = MemoryStateDatabase.fromDocuments(pendingState);
  await leased.transaction(async (tx) => tx.set(hostedActionPath(fixture.address.accountId, pending.action.id), { ...pending.action, status: "running", owner: "foreign", claimId: "foreign", expiresAtMs: clock() + 60000 }));
  expect((await readStudioCutRecheck(studioRuntime(leased, fixture.releaseB), fixture.address)).state).toBe("busy");
  const held = MemoryStateDatabase.fromDocuments(pendingState);
  await held.transaction(async (tx) => tx.set(hostedActionPath(fixture.address.accountId, pending.action.id), { ...pending.action, authorizedEpoch: null }));
  expect((await readStudioCutRecheck(studioRuntime(held, fixture.releaseB), fixture.address)).state).toBe("busy");
  const agentWaiting = MemoryStateDatabase.fromDocuments(initial);
  await agentWaiting.transaction(async (tx) => tx.create(hostedActionPath(fixture.address.accountId, "pending-agent"), {
    ...pending.action, id: "pending-agent", payload: { ...pending.action.payload as Record<string, unknown>, authority: "agent" },
  }));
  expect((await readStudioCutRecheck(studioRuntime(agentWaiting, fixture.releaseB), fixture.address)).state).toBe("offered");
  const reused = await recheckStudioCut(queuedRt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true });
  expect(reused.actionId).toBe(pending.action.id);
  expect(await outstandingStudioActions(queued, fixture.address)).toEqual([]);
  const concurrent = MemoryStateDatabase.fromDocuments(initial);
  const shared = studioRuntime(concurrent, fixture.releaseB);
  const results = await Promise.allSettled([1, 2].map(() => recheckStudioCut(shared, fixture.address, {
    stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true,
  })));
  expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((entry) => entry.status === "rejected");
  expect(rejected?.status === "rejected" && ["busy", "not_offered"].includes(rejected.reason.code)).toBe(true);
  expect(await readStudioCutRecheck(shared, fixture.address)).toEqual({ state: "none", reason: "current" });
}, 15000);
