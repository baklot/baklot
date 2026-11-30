import { expect, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema, type StudioAgentCandidate } from "../../../core/src/studio/agent-work.ts";
import { validateRecordingPlan } from "../../../core/src/studio/documents/recording-plan.ts";
import { seedAudioDocuments } from "../../../../apps/studio/proof/fixtures/l-ij-audio.ts";
import { hostedProductionPath, ProductionRepository, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { readStudioAgentCandidate } from "../../src/hosted/studio/agent-candidates.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioArtifact, writeStudioArtifact, type StudioArtifactRead } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { studioConsentCovered } from "../../src/hosted/studio/audio/consent-fence.ts";
import { readStudioCommission, studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { studioCommissionPolicy } from "../../src/hosted/studio/commission.ts";
import { INTENT_UNIT, studioDigest, studioHeadPath, studioPolicyPath, studioProductionScope, studioReviewConsumedPath, type StudioAssertionVerifier, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { studioPrepareStageDecision, studioRecordStageDecision } from "../../src/hosted/studio/front-door.ts";
import { STUDIO_COMMISSION_FORMAT, STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { PreparedStudioDecision } from "../../src/hosted/studio/review.ts";
import { loadStageBindingSource, stageBindingFrom, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { AUDIO_CLOCK, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { passkeyResponse, testPasskeyVerifier } from "./fixtures/greenlight-passkey.ts";
import { f1Release } from "./fixtures/synthetic-production.ts";

const scope = { medium: "audio", form: "podcast", story: "documentary/interview" } as const;
const release = f1Release();

interface World {
  readonly db: MemoryStateDatabase;
  readonly address: StudioAddress;
  readonly person: { readonly kind: "person"; readonly accountId: string };
  readonly rt: StudioRuntime;
  readonly base: StudioArtifactRead;
  readonly candidate: StudioAgentCandidate;
  readonly prepared: PreparedStudioDecision & { readonly candidate: { readonly candidateId: string; readonly viewDigest: string } };
  withdraw(subject?: string): Promise<void>;
  close(): Promise<void>;
}

async function candidateWorld(): Promise<World> {
  // Start with an uploaded take, then reopen planning to propose a plan informed by that recording.
  const w = await audioRecordingFixture({ recordingId: "R01" });
  try {
    await seedAudioDocuments(w.db, w.address);
    await w.grant("ana-ruiz");
    const added = await addStudioRecording(w.rt, w.address, w.input);
    const take = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
    const initial = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
    if (!initial?.content) throw new Error("recording plan missing");
    await writeStudioArtifact(w.db, {
      ...w.address, artifactId: "recording-plan", type: "recording-plan", baseRevision: initial.revision.revision,
      content: initial.content, author: w.person, origin: "human_edit", summary: "Plan informed by the recording",
      inputs: [take], lineage: { from: "sources", refs: [take] },
    }, { clock: AUDIO_CLOCK });
    const production = await w.db.get<Production>(hostedProductionPath(w.address.accountId, w.address.productionId));
    const commission = await readStudioCommission(w.db, w.address);
    if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state) || !commission) throw new Error("production missing");
    const productionState = production.state;
    await w.db.transaction(async (tx) => {
      tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
      tx.set(hostedProductionPath(w.address.accountId, w.address.productionId), { ...production, state: { ...productionState, engine: null } });
      tx.set(studioCommissionPath(w.address), { format: STUDIO_COMMISSION_FORMAT, commission: { ...commission, story: "documentary/interview" } });
      tx.set(studioTitlePath(w.address.accountId, w.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "A Closer Listen" });
    });
    const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
    if (!compiled.pointer || compiled.failures.length) throw new Error(JSON.stringify(compiled.failures));
    await startStudioIntent(w.db, w.address, { clock: AUDIO_CLOCK });
    const policy = studioCommissionPolicy(w.address.productionId, w.person, new Date(AUDIO_CLOCK()).toISOString(), { medium: "audio", release, confirmed: {} });
    await w.db.transaction(async (tx) => tx.set(studioPolicyPath(w.address.accountId, w.address.productionId, 1), policy));
    const { media: _media, ...withoutMedia } = w.rt;
    const rt: StudioRuntime = { ...withoutMedia, release };
    for (const stageId of ["pages", "people", "dialogue-voice"] as const) {
      const stage = effectiveStageDefinition(loadStudioStageRegistry(), stageId, scope).definition;
      const source = await loadStageBindingSource(w.db, w.address, release);
      const binding = await stageBindingFrom(w.db, w.address, source, stage, scope);
      const callId = `call_${stageId}`;
      await w.db.transaction(async (tx) => {
        tx.set(studioStageCallsHeadPath(w.address, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId, stageId, callIds: [callId] });
        tx.set(studioStageCallPath(w.address, stageId, callId), { schemaVersion: 1, id: callId, productionId: w.address.productionId, stageId, call: "accept", binding, version: null, noteIds: [], actor: w.person, createdAt: new Date(AUDIO_CLOCK()).toISOString() });
      });
    }
    // Supply the plan gate evidence as the existing recording-plan candidate fixture does.
    for (const authority of ["instrument", "agent"] as const) {
      const options = { clock: AUDIO_CLOCK, leaseMs: 60_000, maxClockSkewMs: 1_000, release };
      const enqueued = await enqueueStudioGateAction(w.db, w.address, { unit: INTENT_UNIT, gate: "plan", authority }, options);
      const lease = await new ProductionRepository(w.db, w.address.accountId, { maxClockSkewMs: 1_000, clock: AUDIO_CLOCK })
        .claim(w.address.productionId, enqueued.action.id, enqueued.production.revision, "candidate-fixture", `claim-${enqueued.action.id}`, 60_000);
      if (!lease) throw new Error("plan gate could not be claimed");
      await finishStudioGateAction(w.db, w.address, {
        lease, expectedRevision: enqueued.production.revision,
        outcome: { result: "pass", evidenceId: enqueued.action.id, instrumentAvailable: true, detail: "Fixture gate outcome." }
      }, options);
    }
    const base = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
    if (!base) throw new Error("recording plan missing");
    const plan = validateRecordingPlan(base.content);
    if (!plan.valid) throw new Error("invalid recording plan");
    const content = { ...plan.value, recordings: plan.value.recordings.map((item, index) => index === 0 ? { ...item, where: "A changed recording location" } : item) };
    const contentRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-document", content as unknown as Json);
    const baseRef = { artifactId: "recording-plan", revision: base.revision.revision, digest: base.revision.digest };
    const work = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: w.address.productionId, stageId: "shot-plan", role: "producer", kind: "make",
      startedBy: { kind: "commission", stageId: "shot-plan", id: w.address.productionId, at: new Date(AUDIO_CLOCK()).toISOString(), person: w.person },
      bases: [baseRef], createdAt: new Date(AUDIO_CLOCK()).toISOString(), updatedAt: new Date(AUDIO_CLOCK()).toISOString(),
    });
    await w.db.transaction(async (tx) => tx.set(agentWorkPath(w.address, work.workId), work));
    const assembled = await assembleAgentContext(rt, w.address, work);
    if (assembled.kind !== "ready") throw new Error(`recording plan context unavailable: ${assembled.detail}`);
    expect(assembled.consent.scope.refs).toContainEqual(baseRef);
    const instructionsDigest = studioDigest("sound candidate instructions");
    const candidate = studioAgentCandidateSchema.parse({
      ...candidateFixture, productionId: w.address.productionId, stageId: "shot-plan", role: "producer", workId: work.workId,
      documents: [{ artifactId: "recording-plan", base: { revision: baseRef.revision, digest: baseRef.digest }, content: contentRef }],
      context: assembled.context, instructionsDigest, answerDigest: studioDigest("sound candidate answer"), createdAt: new Date(AUDIO_CLOCK()).toISOString(),
    });
    await w.db.transaction(async (tx) => {
      tx.set(agentWorkPath(w.address, work.workId), { ...work, executor: "assistant", state: "done", resultId: candidate.candidateId, context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest });
      tx.set(agentCandidatePath(w.address, candidate.candidateId), candidate);
      tx.set(agentCandidateHeadPath(w.address, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
    });
    const options = { hasPasskey: true, timeZone: "UTC", reads: { release, agentGrants: [] } };
    const shown = await readStudioStageView(rt, w.address, w.person, "shot-plan", options);
    if (!shown.candidate) throw new Error("recording-plan candidate was not shown");
    const prepared = await studioPrepareStageDecision(rt, w.address, {
      person: w.person, stageId: "shot-plan", call: "accept", viewDigest: shown.viewDigest,
      candidate: { candidateId: shown.candidate.candidateId, viewDigest: shown.candidate.viewDigest },
    }, options);
    if (!prepared.candidate) throw new Error("prepared decision lost its candidate");
    expect(prepared.challenge.stage).toBe("plan");
    return { ...w, rt, base, candidate, prepared: { ...prepared, candidate: prepared.candidate } };
  } catch (error) { await w.close(); throw error; }
}

function snapshot(w: World): string {
  const documents = Reflect.get(w.db, "documents") as Map<string, unknown>;
  return JSON.stringify([...documents.entries()].sort(([a], [b]) => a.localeCompare(b)));
}

function interposeWithdrawal(w: World) {
  let withdrawn = false;
  let before = "";
  const writes: string[] = [];
  const verifier: StudioAssertionVerifier = {
    async verify(input) {
      const result = await testPasskeyVerifier.verify(input);
      await w.withdraw("ana-ruiz");
      before = snapshot(w);
      withdrawn = true;
      return result;
    },
  };
  const db: StateDatabase = {
    get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
    transaction<T>(body: (tx: StateTransaction) => Promise<T>) {
      return w.db.transaction((tx) => body({
        get: tx.get.bind(tx),
        create: (path, value) => { if (withdrawn) writes.push(path); tx.create(path, value); },
        set: (path, value) => { if (withdrawn) writes.push(path); tx.set(path, value); },
        delete: (path) => { if (withdrawn) writes.push(path); tx.delete(path); },
      }));
    },
  };
  return { db, verifier, writes, didWithdraw: () => withdrawn, before: () => before };
}

function accept(w: World, rt: StudioRuntime, verifier: StudioAssertionVerifier) {
  return studioRecordStageDecision(rt, w.address, {
    person: w.person, stageId: "shot-plan", challengeId: w.prepared.challengeId,
    response: passkeyResponse(w.prepared), candidate: w.prepared.candidate,
  }, { verifier });
}

test("a recording-plan candidate passkey acceptance refuses a withdrawal between its reads and commit", async () => {
  const w = await candidateWorld();
  try {
    const race = interposeWithdrawal(w);
    await expect(accept(w, { ...w.rt, db: race.db }, race.verifier)).rejects.toMatchObject({ code: "not_ready" });
    expect(race.didWithdraw()).toBe(true);
    expect(race.writes).toEqual([]);
    expect(snapshot(w)).toBe(race.before());
    expect((await readStudioAgentCandidate(w.db, w.address, w.candidate.candidateId))?.state).toBe("current");
    expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" }))?.pointer).toEqual(w.base.pointer);
    expect(await w.db.get(studioReviewConsumedPath(w.address.accountId, w.address.productionId, w.prepared.challengeId))).toBeNull();
  } finally { await w.close(); }
}, 120_000);

test("a recording-plan candidate passkey acceptance commits while consent stands", async () => {
  const w = await candidateWorld();
  try {
    const decision = await accept(w, w.rt, testPasskeyVerifier);
    expect(decision.decisionIds).toHaveLength(1);
    expect((await readStudioAgentCandidate(w.db, w.address, w.candidate.candidateId))?.state).toBe("accepted");
    expect((await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" }))?.pointer.revision).toBe(w.base.pointer.revision + 1);
    expect(await w.db.get(studioReviewConsumedPath(w.address.accountId, w.address.productionId, w.prepared.challengeId))).not.toBeNull();
  } finally { await w.close(); }
}, 120_000);

test("a recording-plan candidate remains held if its source recording is withdrawn after acceptance", async () => {
  const w = await candidateWorld();
  try {
    await accept(w, w.rt, testPasskeyVerifier);
    const accepted = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-plan" });
    if (!accepted) throw new Error("accepted recording plan missing");
    await w.withdraw("ana-ruiz");
    expect(await studioConsentCovered(w.rt, w.address, {
      refs: [{
        artifactId: accepted.revision.artifactId,
        revision: accepted.revision.revision,
        digest: accepted.revision.digest,
      }], digests: []
    })).toBe(false);
  } finally { await w.close(); }
}, 120_000);

test("a recording-derived plan's ordinary greenlight refuses a withdrawal before its passkey commit", async () => {
  const w = await candidateWorld();
  try {
    await w.db.transaction(async (tx) => {
      tx.set(agentCandidatePath(w.address, w.candidate.candidateId), { ...w.candidate, state: "superseded" });
      tx.set(agentCandidateHeadPath(w.address, "shot-plan"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: null });
    });
    const options = { hasPasskey: true, timeZone: "UTC", reads: { release, agentGrants: [] } };
    const shown = await readStudioStageView(w.rt, w.address, w.person, "shot-plan", options);
    const prepared = await studioPrepareStageDecision(w.rt, w.address, {
      person: w.person, stageId: "shot-plan", call: "accept", viewDigest: shown.viewDigest,
    }, options);
    const race = interposeWithdrawal(w);
    await expect(studioRecordStageDecision({ ...w.rt, db: race.db }, w.address, {
      person: w.person, stageId: "shot-plan", challengeId: prepared.challengeId, response: passkeyResponse(prepared),
    }, { verifier: race.verifier })).rejects.toThrow();
    expect(race.didWithdraw()).toBe(true);
    expect(race.writes).toEqual([]);
    expect(snapshot(w)).toBe(race.before());
    expect(await w.db.get(studioReviewConsumedPath(w.address.accountId, w.address.productionId, prepared.challengeId))).toBeNull();
  } finally { await w.close(); }
}, 120_000);
