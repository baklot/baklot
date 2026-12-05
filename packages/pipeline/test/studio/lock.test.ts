import { interposed } from "./fixtures/produce-production.ts";
import { describe, expect, test } from "bun:test";
import type { ArtifactRef, EngineGate } from "../../../core/src/studio/common.ts";
import type { StudioGateRelease } from "../../../core/src/studio/gate-release.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import type { OwnedArtifact } from "../../src/hosted/artifact-registry-v2.ts";
import { ProductionRepository, StateConflict, hostedAccountKey, hostedProductionPath, type Json, type Production, type StateDatabase } from "../../src/hosted/production-state.ts";
import { loadProviderCatalog } from "../../src/hosted/provider-catalog.ts";
import { loadHistory } from "../../src/hosted/state-history.ts";
import { AUDIO_UNIT, CUT_UNIT, INTENT_UNIT, shotUnit, studioDigest, studioProductionScope, type StudioAssertionVerifier, type StudioUnitRef } from "../../src/hosted/studio/contract.ts";
import { writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { enqueueStudioGateAction, finishStudioGateAction, loadStudioBindingState, openStudioCutReview, openStudioIntentReview, openStudioStillRound, readStudioProductionView, readStudioWorkflow, recompileStudioPlan, replanStudioProduction } from "../../src/hosted/studio/controller.ts";
import { lockStudioIntent, lockStudioProduce, resolveStudioUnits } from "../../src/hosted/studio/lock.ts";
import { loadStudioRun, readStudioHead, StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioArtifactInputDigest } from "../../src/hosted/studio/graph.ts";
import { prepareStudioDecision, recordStudioDecision, type StudioDecisionInput } from "../../src/hosted/studio/review.ts";
import { amendStudioPolicy } from "../../src/hosted/studio/production.ts";
// The controller judges the cut gate from a stage registry that stages/index.ts binds when it loads (rendered-gate-inputs.ts), so a test that locks the cut loads it.
import "../../src/hosted/studio/stages/index.ts";
import { passAssembly } from "./fixtures/produce-flow.ts";
import { F3_ACCOUNT_ID, F3_GENERATED_SHOT_IDS, F3_PRODUCTION_ID, F3_SHOT_IDS, f3Policy, f3SoundEdit, f3Timeline, seedF3 } from "./fixtures/produce-production.ts";

/**
 * The pass loop and the locks (Phase C3 slice S8; L32 to L35). Built on fixture F3: intent is started, its five gates
 * pass through test executors and studio decisions, and the produce units are driven through their gates to a produce lock.
 * No network, no spend: the still and take media are bytes-free digests, written at run time.
 */

const ACCOUNT = F3_ACCOUNT_ID;
const PRODUCTION = F3_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const AT = "2026-11-12T00:00:00.000Z";
const clock = () => CLOCK_MS;
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const OPTIONS = { clock, maxClockSkewMs: SKEW_MS };
const CREDENTIAL = "credential-f3-lock";
const SYSTEM = { kind: "system", component: "f3-lock-test" } as const;
const person = (accountId: string) => ({ kind: "person" as const, accountId });
const OWNER = person("f3-owner");
const APPROVER = person("f3-approver-1");
const SCREENER = person("f3-screener-1");
const VIEWED = [studioDigest({ viewed: "f3" })];

const verifier: StudioAssertionVerifier = {
  async verify({ challenge, response }) {
    const named = typeof response === "object" && response !== null && !Array.isArray(response) ? response : {};
    const challengeId = typeof challenge === "object" && challenge !== null && !Array.isArray(challenge) ? challenge["id"] : undefined;
    if (named["challengeId"] !== challengeId || named["credentialId"] !== CREDENTIAL) throw new Error("the assertion names another challenge or an unknown credential");
    return { credentialId: CREDENTIAL };
  },
};

/**
 * Seeds F3 and amends its policy to version 2 with a person screener. F3's only screener is an invitee, and eligibility
 * reads persons only, so screening cannot pass as written. The owner and the approvers need no amendment.
 */
async function seedReviewable(db: StateDatabase): Promise<StudioGateRelease> {
  const seeded = await seedF3(db, { clock });
  const policy = f3Policy();
  const memberships = [
    ...policy.memberships,
    { schemaVersion: 1, scope: "production", scopeId: PRODUCTION, principal: SCREENER, role: "screener", grantedBy: SYSTEM, grantedAt: AT },
  ];
  await amendStudioPolicy(db, { accountId: ACCOUNT, productionId: PRODUCTION, expectedVersion: 1, policy: { ...policy, version: 2, memberships } }, OPTIONS);
  return seeded.release;
}

const opening = (release: StudioGateRelease) => ({
  release,
  eligibleReviewersByRole: { owner: [OWNER], approver: [APPROVER] },
  viewingDigests: VIEWED,
  workingDocumentsShown: [] as ArtifactRef[],
});

async function productionOf(db: StateDatabase): Promise<Production> {
  const production = await db.get<Production>(hostedProductionPath(ACCOUNT, PRODUCTION));
  if (production === null) throw new Error("F3 production is missing");
  return production;
}

/** Enqueues one gate action, claims it, and finishes it with a pass. */
async function pass(db: StateDatabase, unit: StudioUnitRef, gate: EngineGate, authority: "instrument" | "agent", release: StudioGateRelease): Promise<void> {
  const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit, gate, authority }, { ...OPTIONS, release });
  const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", `claim-${enqueued.action.id}`, LEASE_MS);
  if (lease === null) throw new Error(`${enqueued.action.id} could not be claimed`);
  await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: enqueued.production.revision, outcome: { result: "pass", evidenceId: `ev-${enqueued.action.id}`, instrumentAvailable: true, detail: "fixture pass" } }, OPTIONS);
}

/** Records one person's decision on a version, through a passkey challenge the test verifier accepts. */
async function decide(db: StateDatabase, version: number, actor: { kind: "person"; accountId: string }, parts: Pick<StudioDecisionInput, "decision" | "vector">): Promise<void> {
  const prepared = await prepareStudioDecision(db, ADDRESS, { actor, version, ...parts }, { clock });
  await recordStudioDecision(db, ADDRESS, { challengeId: prepared.challengeId, actor, response: { challengeId: prepared.challengeId, credentialId: CREDENTIAL } }, { verifier, clock });
}

/** Passes the five intent gates: plan, board and animatic by instruments, and the greenlight and screening by decisions. */
async function passIntent(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  await pass(db, INTENT_UNIT, "plan", "instrument", release);
  await pass(db, INTENT_UNIT, "plan", "agent", release);
  await pass(db, INTENT_UNIT, "board", "instrument", release);
  await pass(db, INTENT_UNIT, "animatic", "instrument", release);
  await pass(db, INTENT_UNIT, "greenlight", "instrument", release);
  const board = await openStudioIntentReview(db, ADDRESS, "board", opening(release), OPTIONS);
  await decide(db, board.version, APPROVER, { decision: { value: "approve" } });
  await pass(db, INTENT_UNIT, "screening", "instrument", release);
  const screening = await openStudioIntentReview(db, ADDRESS, "screening", opening(release), OPTIONS);
  await decide(db, screening.version, SCREENER, { decision: { value: "approve" } });
}

/** Makes one media artifact's bytes owned by the production, as the studio grants do. Digests stand in for the bytes. */
async function ownMedia(db: StateDatabase, digest: string, mediaType: string): Promise<void> {
  await db.transaction(async (tx) => {
    const owned = await tx.get(hostedArtifactPath(ACCOUNT, digest));
    const grant = await tx.get(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION));
    if (owned === null) tx.create(hostedArtifactPath(ACCOUNT, digest), { digest, mediaType, bytes: 4096, verifiedAtMs: CLOCK_MS } satisfies OwnedArtifact);
    if (grant === null) tx.create(hostedArtifactProductionGrantPath(ACCOUNT, digest, PRODUCTION), { digest, productionId: PRODUCTION });
  });
}

/** Writes a still (the shot's first) as a transform for SH01, the composite, and as a generation for the others. */
async function writeStill(db: StateDatabase, shotId: string, release: StudioGateRelease): Promise<void> {
  const artifactId = `shot-still/${shotId}/1`;
  const digest = studioDigest({ f3Still: artifactId });
  await ownMedia(db, digest, "image/png");
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const inputs = studioArtifactInputDigest(state, artifactId);
  if (!inputs.ok) throw new Error(`${artifactId} has no input digest: ${inputs.reasons.join("; ")}`);
  const common = { ...ADDRESS, artifactId, type: "shot-still" as const, baseRevision: null, content: null, digest, summary: `still of ${shotId}`, inputDigest: inputs.digest, lineage: { from: "no_recording_content" as const } };
  if (shotId === "SH01") {
    await writeStudioArtifact(db, { ...common, author: SYSTEM, origin: "transform", inputs: [] }, { clock });
    return;
  }
  await writeStudioArtifact(
    db,
    {
      ...common,
      author: SYSTEM,
      origin: "generation",
      operationId: `operation-${digest.slice(7)}`,
      generator: { provider: "fal", model: "fal-ai/flux/dev", parametersDigest: studioDigest({ still: shotId }), promptDigest: studioDigest({ prompt: shotId }), catalogRevision: loadProviderCatalog().revision },
    },
    { clock },
  );
}

/** Writes a take of one shot against the approval the live state holds, so its input digest includes the approved still. */
async function writeTake(db: StateDatabase, shotId: string, release: StudioGateRelease): Promise<void> {
  const artifactId = `take/${shotId}/1`;
  const digest = studioDigest({ f3Take: artifactId });
  await ownMedia(db, digest, "video/mp4");
  const state = (await readStudioProductionView(db, ADDRESS, release)).state;
  const inputs = studioArtifactInputDigest(state, artifactId);
  if (!inputs.ok) throw new Error(`${artifactId} has no input digest: ${inputs.reasons.join("; ")}`);
  const common = { ...ADDRESS, artifactId, type: "take" as const, baseRevision: null, content: null, digest, summary: `take of ${shotId}`, inputDigest: inputs.digest, lineage: { from: "no_recording_content" as const } };
  if (shotId === "SH01") {
    await writeStudioArtifact(db, { ...common, author: SYSTEM, origin: "transform", inputs: [] }, { clock });
    return;
  }
  await writeStudioArtifact(
    db,
    {
      ...common,
      author: SYSTEM,
      origin: "generation",
      operationId: `operation-${digest.slice(7)}`,
      generator: { provider: "kie", model: "kling-3.0/video", parametersDigest: studioDigest({ take: shotId }), promptDigest: studioDigest({ prompt: shotId }), catalogRevision: loadProviderCatalog().revision },
    },
    { clock },
  );
}

/** Drives every shot to an approved still, a current take that passed technical and review, and an accepted take. */
async function passShots(db: StateDatabase, release: StudioGateRelease, skipReviewOf?: string): Promise<void> {
  for (const shotId of F3_SHOT_IDS) await writeStill(db, shotId, release);
  for (const shotId of F3_SHOT_IDS) await pass(db, shotUnit(shotId), "still", "instrument", release);
  const round = await openStudioStillRound(db, ADDRESS, { ...opening(release), shotIds: F3_SHOT_IDS }, OPTIONS);
  await decide(db, round.version, APPROVER, { vector: F3_SHOT_IDS.map((shotId) => ({ shotId, decision: "approve" as const })) });
  for (const shotId of F3_SHOT_IDS) await writeTake(db, shotId, release);
  for (const shotId of F3_SHOT_IDS) {
    await pass(db, shotUnit(shotId), "technical", "instrument", release);
    if (shotId !== skipReviewOf) await pass(db, shotUnit(shotId), "review", "agent", release);
  }
}

/** Writes the timeline and the sound edit from the accepted takes, and derives the edit decision (S6). */
async function writeEditorial(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  const view = await readStudioProductionView(db, ADDRESS, release);
  const accepted: Record<string, ArtifactRef> = {};
  for (const shotId of F3_GENERATED_SHOT_IDS) {
    const entry = view.state.qualified?.get("accepted")?.get(shotUnit(shotId).id);
    if (entry === undefined || !("digest" in entry)) throw new Error(`${shotId} has no accepted take`);
    accepted[shotId] = { artifactId: entry.artifactId, revision: 1, digest: entry.digest };
  }
  const timeline = f3Timeline(accepted);
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: "timeline", type: "timeline", baseRevision: null, content: timeline, author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "F3 timeline" }, { clock });
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: "sound-edit", type: "sound-edit", baseRevision: null, content: f3SoundEdit(), author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "F3 sound edit" }, { clock });
  const derived = await rederiveStudioEditDecision(db, ADDRESS, OPTIONS);
  if (!derived.changed) throw new Error("the edit decision was not derived");
}

/** Records the cut proxy with the current edit binding, as required by the registered cut stage. */
async function writeCutProxy(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  const state = await loadStudioBindingState(db, ADDRESS, release);
  const edit = state.artifacts.get("edit-decision");
  if (!edit) throw new Error("the edit decision is missing");
  const binding = studioArtifactInputDigest(state, "cut-proxy");
  if (!binding.ok) throw new Error(binding.reasons.join("; "));
  const digest = studioDigest({ f3CutProxy: edit.digest });
  await ownMedia(db, digest, "video/mp4");
  await writeStudioArtifact(db, {
    ...ADDRESS, artifactId: "cut-proxy", type: "cut-proxy",
    baseRevision: state.artifacts.get("cut-proxy")?.revision ?? null, content: null, digest, author: SYSTEM, origin: "transform",
    lineage: { from: "sources", refs: [{ artifactId: edit.artifactId, revision: edit.revision, digest: edit.digest }] },
    inputs: [{ artifactId: edit.artifactId, revision: edit.revision, digest: edit.digest }], inputDigest: binding.digest, summary: "F3 cut proxy"
  }, { clock });
}

/** Drives the produce units to every gate passed: the shots, audio, the cut lock and assembly. */
async function passProduce(db: StateDatabase, release: StudioGateRelease): Promise<void> {
  await passShots(db, release);
  await pass(db, AUDIO_UNIT, "technical", "instrument", release);
  await pass(db, AUDIO_UNIT, "review", "agent", release);
  await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
  await writeEditorial(db, release);
  await writeCutProxy(db, release);
  const cut = await openStudioCutReview(db, ADDRESS, opening(release), OPTIONS);
  await decide(db, cut.version, APPROVER, { decision: { value: "approve" } });
  await pass(db, CUT_UNIT, "cut_lock", "instrument", release);
  await passAssembly(db, release);
}

/** Every intent gate of the intent unit, read from the view. */
async function intentGateStatuses(db: StateDatabase, release: StudioGateRelease): Promise<Record<string, string>> {
  const view = await readStudioWorkflow(db, ADDRESS, { release });
  const intent = view.graph!.stations.find((station) => station.id === "intent")!.units.find((unit) => unit.id === "intent")!;
  return Object.fromEntries(intent.gates.map((gate) => [gate.id, gate.status]));
}

describe("lock", () => {
  test("intent lock is refused until the five intent gates pass, naming each gate that has not", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);

    const refusal = await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(StudioControllerRefused);
    const reasons = (refusal as StudioControllerRefused).reasons;
    expect(reasons.length).toBe(5);
    expect(reasons.some((reason) => reason.startsWith("greenlight is "))).toBe(true);
    expect(reasons.some((reason) => reason.startsWith("screening is "))).toBe(true);
    expect(await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
  });

  test("one intent lock writes the pass loop and outputs, locks intent, and creates the produce units with cut after all of them", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    expect(Object.values(await intentGateStatuses(db, release)).every((status) => status === "passed")).toBe(true);
    const before = await productionOf(db);

    const locked = await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });

    expect(locked.production.revision).toBe(before.revision + 1);
    expect(locked.units).toEqual(["shot/SH01", "shot/SH02", "shot/SH03", "shot/SH04", "audio", "cut"]);
    const run = await loadStudioRun(db, ADDRESS, locked.head);
    const intentStation = run.run.stations.find((station) => station.slug === "intent")!;
    expect(intentStation.status).toBe("locked");
    expect(intentStation.lockedAt).not.toBeNull();
    const intentUnit = intentStation.units.find((unit) => unit.id === "intent")!;
    expect(intentUnit.beats.map((beat) => `${beat.kind}:${beat.worker}`)).toEqual(["make:intent_framer", "challenge:intent_challenger", "resolve:intent_resolver"]);
    const state = await loadStudioBindingState(db, ADDRESS, release);
    expect(intentUnit.outputs).toEqual([state.artifacts.get("production-plan")!.digest, state.artifacts.get("board")!.digest, state.artifacts.get("animatic")!.digest]);

    const produce = run.run.stations.find((station) => station.slug === "produce")!;
    expect(produce.status).toBe("active");
    expect(produce.units.map((unit) => [unit.id, unit.requiredGates])).toEqual([
      ["shot/SH01", ["still", "technical", "review"]],
      ["shot/SH02", ["still", "technical", "review"]],
      ["shot/SH03", ["still", "technical", "review"]],
      ["shot/SH04", ["still", "technical", "review"]],
      ["audio", ["technical", "review"]],
      ["cut", ["cut_lock", "assembly"]],
    ]);

    const view = await readStudioWorkflow(db, ADDRESS, { release });
    expect(view.graph!.stations.find((station) => station.id === "intent")!.status).toBe("passed");
    expect(view.graph!.stations.find((station) => station.id === "produce")!.units.map((unit) => unit.id)).toEqual(["shot/SH01", "shot/SH02", "shot/SH03", "shot/SH04", "audio", "cut"]);
    expect(view.graph!.stations.find((station) => station.id === "produce")!.units.every((unit) => unit.status === "pending")).toBe(true);
  });

  test("an intent lock is refused while an action is outstanding, and writes nothing", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await writeStill(db, "SH02", release);
    const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: shotUnit("SH02"), gate: "still", authority: "instrument" }, { ...OPTIONS, release });
    const lease = await new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock }).claim(PRODUCTION, enqueued.action.id, enqueued.production.revision, "runner", "claim-outstanding", LEASE_MS);
    expect(lease).not.toBeNull();
    const before = await productionOf(db);

    await expect(lockStudioIntent(db, ADDRESS, { ...OPTIONS, release })).rejects.toBeInstanceOf(StateConflict);
    expect((await productionOf(db)).revision).toBe(before.revision);
  });

  test("resolve resolves exactly the units whose gates pass, and a second resolve writes nothing", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await pass(db, AUDIO_UNIT, "technical", "instrument", release);
    await pass(db, AUDIO_UNIT, "review", "agent", release);

    const first = await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    expect(first.units).toEqual(["audio"]);
    const afterFirst = await productionOf(db);
    const view = await readStudioWorkflow(db, ADDRESS, { release });
    const produce = view.graph!.stations.find((station) => station.id === "produce")!;
    expect(produce.units.find((unit) => unit.id === "audio")!.status).toBe("passed");
    expect(produce.units.find((unit) => unit.id === "shot/SH01")!.status).toBe("pending");

    const second = await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    expect(second.units).toEqual([]);
    expect((await productionOf(db)).revision).toBe(afterFirst.revision);
  });

  test("a re-lock with the same plan keeps every produce unit's state", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await pass(db, AUDIO_UNIT, "technical", "instrument", release);
    await pass(db, AUDIO_UNIT, "review", "agent", release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    const produceUnits = async () => (await loadStudioRun(db, ADDRESS, (await readStudioHead(db, ADDRESS))!)).run.stations.find((station) => station.slug === "produce")!.units;
    const before = await produceUnits();

    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });

    const after = await produceUnits();
    expect(after).toEqual(before);
  });

  test("produce lock is refused naming each unit that has not passed", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });

    const refusal = await lockStudioProduce(db, ADDRESS, { ...OPTIONS, release }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(refusal).toBeInstanceOf(StudioControllerRefused);
    const reasons = (refusal as StudioControllerRefused).reasons;
    expect(reasons.some((reason) => reason.startsWith("shot/SH01 is "))).toBe(true);
    expect(reasons.some((reason) => reason.startsWith("cut is "))).toBe(true);
  });

  test("with every produce unit passed, produce locks, writes the cut manifest, creates deliver, and bumps the revision once", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passProduce(db, release);
    expect([...(await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release })).units].sort()).toEqual(["cut"]);
    const before = await productionOf(db);

    const locked = await lockStudioProduce(db, ADDRESS, { ...OPTIONS, release });

    expect(locked.production.revision).toBe(before.revision + 1);
    const run = await loadStudioRun(db, ADDRESS, locked.head);
    expect(run.run.stations.find((station) => station.slug === "produce")!.status).toBe("locked");
    const deliver = run.run.stations.find((station) => station.slug === "deliver")!;
    expect(deliver.status).toBe("active");
    expect(deliver.units.map((unit) => [unit.id, unit.requiredGates])).toEqual([["deliver", ["package"]]]);

    const entries = await loadHistory(db, studioProductionScope(ACCOUNT, PRODUCTION), locked.head);
    const lock = entries.filter((entry) => entry.kind === "studio.lock").at(-1)!;
    const payload = lock.payload as { station: string; manifest: { editDecisionDigest: string; cutLockDecisionIds: string[]; masterDigests: unknown[]; unitBindings: Record<string, unknown> } };
    expect(payload.station).toBe("produce");
    expect(payload.manifest.editDecisionDigest).toBe((await loadStudioBindingState(db, ADDRESS, release)).artifacts.get("edit-decision")!.digest);
    expect(payload.manifest.cutLockDecisionIds.length).toBe(1);
    expect(payload.manifest.masterDigests).toEqual([]);
    expect(Object.keys(payload.manifest.unitBindings).sort()).toEqual(["audio", "cut", "shot/SH01", "shot/SH02", "shot/SH03", "shot/SH04"]);
    expect(await db.get(hostedProductionPath(ACCOUNT, PRODUCTION))).toMatchObject({ revision: before.revision + 1 });
  });

  test("a re-lock after adding a shot creates its unit, and the audio unit keeps the state it resolved", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await pass(db, AUDIO_UNIT, "technical", "instrument", release);
    await pass(db, AUDIO_UNIT, "review", "agent", release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });

    // The plan's shots are its shot-contract artifacts, so a shot is added by writing one and recompiling.
    const source = (await loadStudioBindingState(db, ADDRESS, release)).artifacts.get("shot-contract/SH04")!;
    await writeStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH05", type: "shot-contract", baseRevision: null, content: { ...(source.content as Record<string, Json>), id: "SH05" }, author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "Adds SH05" }, { clock });
    const recompiled = await recompileStudioPlan(db, ADDRESS, { clock });
    expect(recompiled).toMatchObject({ changed: true, failures: [] });
    await replanStudioProduction(db, ADDRESS, { clock });
    // The added shot moves the plan, including the animatic's join-timing binding.
    await pass(db, INTENT_UNIT, "plan", "instrument", release);
    await pass(db, INTENT_UNIT, "plan", "agent", release);
    await pass(db, INTENT_UNIT, "board", "instrument", release);
    await pass(db, INTENT_UNIT, "animatic", "instrument", release);
    await pass(db, INTENT_UNIT, "greenlight", "instrument", release);
    await decide(db, (await openStudioIntentReview(db, ADDRESS, "board", opening(release), OPTIONS)).version, APPROVER, { decision: { value: "approve" } });
    await pass(db, INTENT_UNIT, "screening", "instrument", release);
    await decide(db, (await openStudioIntentReview(db, ADDRESS, "screening", opening(release), OPTIONS)).version, SCREENER, { decision: { value: "approve" } });

    const relocked = await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    expect(relocked.units).toEqual(["shot/SH01", "shot/SH02", "shot/SH03", "shot/SH04", "shot/SH05", "audio", "cut"]);
    const view = await readStudioWorkflow(db, ADDRESS, { release });
    const produce = view.graph!.stations.find((station) => station.id === "produce")!.units;
    expect(produce.find((unit) => unit.id === "audio")!.status).toBe("passed");
    expect(produce.find((unit) => unit.id === "shot/SH05")!.status).toBe("pending");
  });
});

/** Trims the first take of the timeline: a new timeline revision whose edit decision is no longer current until rederived. */
async function trimTake(db: StateDatabase): Promise<void> {
  const timeline = (await loadStudioBindingState(db, ADDRESS, null)).artifacts.get("timeline")!;
  const content = structuredClone(timeline.content as Record<string, Json>);
  const items = content["items"] as Array<Record<string, Json>>;
  items[1]!["outFrame"] = 40;
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: "timeline", type: "timeline", baseRevision: timeline.revision, content, author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "Trims the first take" }, { clock });
}

describe("lock: fences, the cut's prerequisites and the produce re-lock (S8 decisions 1, 3, 5, 7, 8)", () => {
  test("a still round opened between a produce lock's evaluation and its commit refuses the lock, and the production stays where it was", async () => {
    const inner = new MemoryStateDatabase();
    const release = await seedReviewable(inner);
    await passIntent(inner, release);
    await lockStudioIntent(inner, ADDRESS, { ...OPTIONS, release });
    await passProduce(inner, release);
    await resolveStudioUnits(inner, ADDRESS, { ...OPTIONS, release });
    const before = await productionOf(inner);
    const hooked = interposed(inner);
    hooked.arm(async () => {
      await openStudioStillRound(inner, ADDRESS, { ...opening(release), shotIds: ["SH02"] }, OPTIONS);
    });
    await expect(lockStudioProduce(hooked.db, ADDRESS, { ...OPTIONS, release })).rejects.toBeInstanceOf(StateConflict);
    expect((await productionOf(inner)).revision).toBe(before.revision);
  });

  test("an artifact written between a produce lock's evaluation and its commit refuses the lock", async () => {
    const inner = new MemoryStateDatabase();
    const release = await seedReviewable(inner);
    await passIntent(inner, release);
    await lockStudioIntent(inner, ADDRESS, { ...OPTIONS, release });
    await passProduce(inner, release);
    await resolveStudioUnits(inner, ADDRESS, { ...OPTIONS, release });
    const before = await productionOf(inner);
    const brief = (await loadStudioBindingState(inner, ADDRESS, release)).artifacts.get("brief")!;
    const hooked = interposed(inner);
    hooked.arm(async () => {
      await writeStudioArtifact(inner, { ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.revision, content: { ...(brief.content as Record<string, Json>), purpose: "Edited while the lock was evaluated." }, author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "Edits the brief mid-lock" }, { clock });
    });
    await expect(lockStudioProduce(hooked.db, ADDRESS, { ...OPTIONS, release })).rejects.toBeInstanceOf(StateConflict);
    expect((await productionOf(inner)).revision).toBe(before.revision);
  });

  test("cut_lock waits on the audio that has not passed, and the cut review is refused", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passShots(db, release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    await writeEditorial(db, release);

    const review = await openStudioCutReview(db, ADDRESS, opening(release), OPTIONS).then(() => null, (error: unknown) => error);
    expect(review).toBeInstanceOf(StudioControllerRefused);
    expect((review as StudioControllerRefused).reasons.join(" ")).toContain("upstream_not_passed: audio is pending");
    const enqueue = await enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument" }, { ...OPTIONS, release }).then(() => null, (error: unknown) => error);
    expect(enqueue).toBeInstanceOf(StudioControllerRefused);
    expect((enqueue as StudioControllerRefused).reasons).toContain("cut_lock on cut waits: upstream_not_passed: audio is pending");
    expect(await db.listActions(hostedAccountKey(ACCOUNT), PRODUCTION)).toEqual([]);
  });

  test("cut_lock waits on a shot that has not passed, and the cut review is refused naming that shot", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passShots(db, release, "SH03");
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    const review = await openStudioCutReview(db, ADDRESS, opening(release), OPTIONS).then(() => null, (error: unknown) => error);
    expect(review).toBeInstanceOf(StudioControllerRefused);
    expect((review as StudioControllerRefused).reasons.join(" ")).toContain("upstream_not_passed: shot/SH03 is ");
  });

  test("a changed cut manifest locks produce again, writing a second manifest and bumping the revision once; the same manifest is a duplicate", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passProduce(db, release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    const firstLock = await lockStudioProduce(db, ADDRESS, { ...OPTIONS, release });

    await trimTake(db);
    expect((await rederiveStudioEditDecision(db, ADDRESS, OPTIONS)).changed).toBe(true);
    await writeCutProxy(db, release);
    const cut = await openStudioCutReview(db, ADDRESS, opening(release), OPTIONS);
    await decide(db, cut.version, APPROVER, { decision: { value: "approve" } });
    await pass(db, CUT_UNIT, "cut_lock", "instrument", release);
    await passAssembly(db, release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    const before = await productionOf(db);

    const relocked = await lockStudioProduce(db, ADDRESS, { ...OPTIONS, release });
    expect(relocked.production.revision).toBe(before.revision + 1);
    const locks = (await loadHistory(db, studioProductionScope(ACCOUNT, PRODUCTION), relocked.head)).filter((entry) => entry.kind === "studio.lock" && (entry.payload as { station?: unknown }).station === "produce");
    expect(locks).toHaveLength(2);
    expect((locks[0]!.payload as { manifest: { editDecisionDigest: string } }).manifest.editDecisionDigest).not.toBe((locks[1]!.payload as { manifest: { editDecisionDigest: string } }).manifest.editDecisionDigest);
    // The deliver unit takes the manifest of the lock that is current: the second lock replaces the outputs the first gave it (S8 decision 5).
    const deliverOf = async (head: typeof relocked.head) => (await loadStudioRun(db, ADDRESS, head)).run.stations.find((station) => station.slug === "deliver")?.units[0]?.outputs;
    const relockedDeliver = await deliverOf(relocked.head);
    expect(relockedDeliver).toHaveLength(1);
    expect(relockedDeliver).not.toEqual(await deliverOf(firstLock.head));

    await expect(lockStudioProduce(db, ADDRESS, { ...OPTIONS, release })).rejects.toBeInstanceOf(StateConflict);
  });

  test("cut_lock is refused on a stale existing edit decision, naming that it is not current", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passProduce(db, release);
    await resolveStudioUnits(db, ADDRESS, { ...OPTIONS, release });
    await trimTake(db);
    const refused = await enqueueStudioGateAction(db, ADDRESS, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument" }, { ...OPTIONS, release }).then(() => null, (error: unknown) => error);
    expect(refused).toBeInstanceOf(StudioControllerRefused);
    expect((refused as StudioControllerRefused).reasons.some((reason) => reason.startsWith("the edit decision is not current"))).toBe(true);
  });

  test("a shot's still and take evidence stays current across a plan change that does not touch it", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passShots(db, release);

    const source = (await loadStudioBindingState(db, ADDRESS, release)).artifacts.get("shot-contract/SH04")!;
    await writeStudioArtifact(db, { ...ADDRESS, artifactId: "shot-contract/SH05", type: "shot-contract", baseRevision: null, content: { ...(source.content as Record<string, Json>), id: "SH05" }, author: OWNER, origin: "human_edit", lineage: { from: "human_input" }, summary: "Adds SH05" }, { clock });
    expect(await recompileStudioPlan(db, ADDRESS, { clock })).toMatchObject({ changed: true, failures: [] });
    await replanStudioProduction(db, ADDRESS, { clock });

    const view = await readStudioWorkflow(db, ADDRESS, { release });
    const sh02 = view.graph!.stations.find((station) => station.id === "produce")!.units.find((unit) => unit.id === "shot/SH02")!;
    expect(sh02.gates.find((gate) => gate.id === "still")!.status).toBe("passed");
    expect(sh02.gates.find((gate) => gate.id === "technical")!.status).toBe("passed");
  });

  test("a take accepted under its approval reads current in the workflow view, as the qualifiers do", async () => {
    const db = new MemoryStateDatabase();
    const release = await seedReviewable(db);
    await passIntent(db, release);
    await lockStudioIntent(db, ADDRESS, { ...OPTIONS, release });
    await passShots(db, release);
    const view = await readStudioWorkflow(db, ADDRESS, { release });
    expect(view.qualified.get("accepted")?.get("shot/SH02")).toMatchObject({ artifactId: "take/SH02/1" });
    expect(view.currency.find((entry) => entry.artifactId === "take/SH02/1")).toMatchObject({ current: true });
  });
});
