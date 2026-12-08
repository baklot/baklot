import { describe, expect, test } from "bun:test";
import taskFixture from "../../../../contracts/studio/agent-task/valid-pages.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentTaskSchema, type StudioAgentTask } from "../../../core/src/studio/agent-task.ts";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { CreativeStation } from "../../../core/src/studio/common.ts";
import { validateBrief } from "../../../core/src/studio/documents/brief.ts";
import { validateConstraints } from "../../../core/src/studio/documents/constraints.ts";
import { runProductionWork } from "../../../../apps/studio/server/work-main.ts";
import { studioModelPortOf } from "../../../../apps/studio/server/model-port.ts";
import { ProductionRepository, type StateDatabase } from "../../src/hosted/production-state.ts";
import { createHostedAgentExecutor } from "../../src/hosted/studio/agent-hosted.ts";
import * as agentContext from "../../src/hosted/studio/agent-context.ts";
import * as agentWork from "../../src/hosted/studio/agent-work.ts";
import { requestAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { INTENT_UNIT, studioDigest, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { enqueueStudioGateAction, finishStudioGateAction, recompileStudioPlan, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { noteStates, readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, recordStageCall, stageCallFence, stageCallState, stageViewDigest, type StudioStageCallView } from "../../src/hosted/studio/stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, studioStageNotApplicable, type StudioStageScope } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, CLOCK_MS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

// The new acceptance helpers are reached through namespace imports, so this file still loads before they exist and
// each control fails at its own assertion.
//
// The read under test is a revision read of dialogue-voice's voice-direction artifact. Its required inputs are pages
// and people. Neither needs a run to queue: dialogue-voice has no required instrument evidence, and the starter has
// no voice-direction artifact, so the controls write one as a person's first revision.
const VOICE_ID = "voice-direction";
const PICTURE: StudioStageScope = { medium: "picture", form: "film", story: "scripted fiction", seriesId: null };
const AUDIO: StudioStageScope = { ...PICTURE, medium: "audio" };
const pages = studioAgentTaskSchema.parse(taskFixture);
const dialogueVoice = studioAgentTaskSchema.parse({ ...pages, stage: "dialogue-voice", make: null, revise: null, reads: [{ ...pages.reads[0], role: "voice-director" }] });
const dialogueVoiceTasks = (stage: CreativeStation) => [dialogueVoice].find((task) => task.stage === stage) ?? null;
const realTasks = loadStudioAgentTasks();

/** The stage call view a person accepts from, computed the same way the stage view computes it. */
async function stageCallView(db: StateDatabase, stageId: CreativeStation): Promise<StudioStageCallView> {
  const stage = loadStudioStageRegistry().byId[stageId];
  const { binding, source } = await readStageBinding(db, ADDRESS, stage);
  const callsHead = await readStageCallsHead(db, ADDRESS, stageId);
  const notesHead = await readStageNotesHead(db, ADDRESS, stageId);
  const calls = await readStageCalls(db, ADDRESS, stageId, callsHead);
  const notes = noteStates(await readStageNotes(db, ADDRESS, stageId, notesHead), await readStageNoteSends(db, ADDRESS, stageId, calls));
  const current = stageCallState(calls, binding.digest);
  const status = current === null ? { stamp: "waiting_human", word: "Waiting for you" } : current.call === "accept" ? { stamp: "passed", word: "Accepted" } : { stamp: "held", word: "Sent back" };
  return { stageId, decisionStage: false, waiting: current === null, version: binding.artifacts[0]?.revision ?? null, binding, viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }), fence: stageCallFence(binding, callsHead, notesHead, source) } as StudioStageCallView;
}

async function accept(rt: StudioRuntime, db: StateDatabase, stageId: CreativeStation): Promise<void> {
  const view = await stageCallView(db, stageId);
  await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view });
}

/** Writes the first voice-direction revision as a person's work, so a revision read of it is queued. */
async function writeVoiceDirection(db: StateDatabase): Promise<number> {
  await writeStudioArtifact(db, { lineage: { from: "human_input" },
    ...ADDRESS, artifactId: VOICE_ID, type: "voice-direction", baseRevision: null,
    content: { schemaVersion: 1, lines: [{ lineId: "l1", speakerId: "narrator", delivery: "Calm." }] },
    author: OWNER, origin: "human_edit", summary: "Set the delivery notes",
  }, { clock });
  const written = await readStudioArtifact(db, { ...ADDRESS, artifactId: VOICE_ID });
  if (!written) throw new Error("voice-direction missing after write");
  return written.pointer.revision;
}

/** Moves the binding that pages accepts against: a new script revision changes its artifact digest. */
async function moveScriptBinding(db: StateDatabase): Promise<void> {
  const script = await readStudioArtifact(db, { ...ADDRESS, artifactId: "script" });
  if (!script) throw new Error("starter script missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "script", type: "script", baseRevision: script.pointer.revision, content: script.content, author: OWNER, origin: "human_edit", summary: "Revise the script" }, { clock });
}

/** Queues the dialogue-voice revision read that waits on pages and people. */
async function queueVoiceRead(db: StateDatabase, rt: StudioRuntime): Promise<string> {
  const revision = await writeVoiceDirection(db);
  const queued = await agentWork.advanceAgentWork(rt, ADDRESS, { kind: "version", stageId: "dialogue-voice", artifactId: VOICE_ID, revision }, dialogueVoiceTasks);
  expect(queued.workIds).toHaveLength(1);
  const workId = queued.workIds[0]!;
  expect(await readAgentWork(db, ADDRESS, workId)).toMatchObject({ kind: "read", state: "queued", stageId: "dialogue-voice" });
  return workId;
}

/** One claim, made the way a runner makes it: take a runner lease, attempt the claim, release the lease. */
async function claimOnce(rt: StudioRuntime, workId: string, taskFor: (stage: CreativeStation) => StudioAgentTask | null) {
  const runner = await agentWork.claimAgentRunner(rt, ADDRESS);
  if (runner === null) throw new Error("studio runner unavailable");
  try {
    return await agentWork.claimAgentWork(rt, ADDRESS, { workId, owner: "studio-work", runner, taskFor });
  } finally {
    await agentWork.releaseAgentRunner(rt, ADDRESS, runner);
  }
}

/** The launch path: request a dispatch and count the launches it starts. Each launch authorizes its permit. */
async function dispatchOnce(rt: StudioRuntime): Promise<number> {
  let launches = 0;
  const dispatching: StudioRuntime = { ...rt, workDispatcher: { async dispatch(_address, permit) { launches += 1; await permit.authorize(); } } };
  await requestAgentWorkDispatch(dispatching, ADDRESS);
  return launches;
}

/** The provider transport. Every attempt to reach it is counted, and it refuses, so no provider answer is produced. */
function providerTransport() {
  let calls = 0;
  const port = studioModelPortOf(async () => {
    calls += 1;
    throw new Error("the provider transport was reached");
  });
  return {
    calls: () => calls,
    executor: createHostedAgentExecutor({ port, keys: async () => "fake-key", readInput: async () => { throw new Error("unexpected media read"); } }),
  };
}

/** The production work loop: it claims queued work and runs whatever it claims through the executor. */
async function runWork(rt: StudioRuntime, executor: NonNullable<StudioRuntime["agentExecutor"]>, taskFor: (stage: CreativeStation) => StudioAgentTask | null): Promise<number> {
  let completions = 0;
  await runProductionWork({ ...rt, agentExecutor: executor }, ADDRESS, {
    taskFor,
    complete: async () => { completions += 1; },
    scheduleRenewal: () => () => undefined,
  });
  return completions;
}

/** A gate read on script-review, queued against a live plan gate, with pages and claims unaccepted. */
async function gateReadFixture(): Promise<{ readonly db: StateDatabase; readonly rt: StudioRuntime; readonly workId: string }> {
  const db = await startedProduction();
  const brief = validateBrief((await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" }))?.content);
  const constraints = validateConstraints((await readStudioArtifact(db, { ...ADDRESS, artifactId: "constraints" }))?.content);
  if (!brief.valid || !constraints.valid || brief.value.container === "series") throw new Error("invalid gate fixture");
  const commission = { schemaVersion: 1, productionId: ADDRESS.productionId, title: brief.value.title, form: brief.value.form, medium: constraints.value.timebase.kind, story: brief.value.story, container: brief.value.container, ask: brief.value.purpose, createdAt: new Date(CLOCK_MS).toISOString(), createdBy: OWNER };
  await db.transaction(async (tx) => {
    tx.set(studioCommissionPath(ADDRESS), { format: STUDIO_COMMISSION_FORMAT, commission });
    tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: commission.title });
  });
  await recompileStudioPlan(db, ADDRESS, { clock });
  await startStudioIntent(db, ADDRESS, { clock });
  const options = { clock, maxClockSkewMs: 1_000 };
  const instrument = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { ...options, release: STUDIO_GATE_RELEASE() });
  const repository = new ProductionRepository(db, ADDRESS.accountId, options);
  const instrumentLease = await repository.claim(ADDRESS.productionId, instrument.action.id, instrument.production.revision, "test", "instrument", 60_000);
  if (!instrumentLease) throw new Error("instrument claim failed");
  await finishStudioGateAction(db, ADDRESS, { lease: instrumentLease, expectedRevision: instrument.production.revision, outcome: { result: "pass", evidenceId: "instrument", instrumentAvailable: true, detail: "Fixture" } }, options);
  const gate = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { ...options, release: STUDIO_GATE_RELEASE() });
  const work = studioAgentWorkRecordSchema.parse({
    ...workFixture, productionId: ADDRESS.productionId, stageId: "script-review", role: "story-editor", kind: "read",
    startedBy: { kind: "commission", stageId: "script-review", id: ADDRESS.productionId, at: new Date(CLOCK_MS).toISOString(), person: OWNER },
    subject: { kind: "gate", actionId: gate.action.id }, bases: [], from: null,
    inputBindingDigest: studioDigest({ actionId: gate.action.id, binding: gate.binding }),
  });
  await db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, state: work.state, executor: work.executor }] });
    tx.set(agentWorkOpenPath(ADDRESS.accountId), { ...emptyAgentWorkOpen(), items: [{ productionId: ADDRESS.productionId, workId: work.workId }] });
  });
  const rt = runtimeOver(db, null);
  await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  return { db, rt, workId: work.workId };
}

describe("agent reads wait for their required inputs", () => {
  test("a queued dialogue-voice read is not claimable, launched or sent to the provider until pages and people are accepted", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    const workId = await queueVoiceRead(db, rt);
    const provider = providerTransport();

    expect(await dispatchOnce(rt)).toBe(0);
    expect(await claimOnce(rt, workId, dialogueVoiceTasks)).toBeNull();
    expect(await runWork(rt, provider.executor, dialogueVoiceTasks)).toBe(0);
    expect(provider.calls()).toBe(0);
    expect((await readAgentWork(db, ADDRESS, workId))?.state).toBe("queued");

    await accept(rt, db, "people");
    expect(await claimOnce(rt, workId, dialogueVoiceTasks)).toBeNull();

    await accept(rt, db, "pages");
    expect(await dispatchOnce(rt)).toBe(1);
    const claim = await claimOnce(rt, workId, dialogueVoiceTasks);
    expect(claim?.lease).toBeTruthy();
    expect((await readAgentWork(db, ADDRESS, workId))?.state).toBe("running");
  });

  test("a read queued while its input was accepted is refused when that acceptance lapses before the claim", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    await accept(rt, db, "people");
    await accept(rt, db, "pages");
    const workId = await queueVoiceRead(db, rt);
    expect((await readStageCalls(db, ADDRESS, "pages")).at(-1)?.call).toBe("accept");

    await moveScriptBinding(db);
    const provider = providerTransport();
    expect(await claimOnce(rt, workId, dialogueVoiceTasks)).toBeNull();
    expect(await runWork(rt, provider.executor, dialogueVoiceTasks)).toBe(0);
    expect(provider.calls()).toBe(0);
    expect((await readAgentWork(db, ADDRESS, workId))?.state).toBe("queued");
  });

  test("a gate-subject read keeps its gate exemption and claims while pages is unaccepted", async () => {
    const h = await gateReadFixture();
    expect(await readStageCalls(h.db, ADDRESS, "pages")).toEqual([]);
    const claim = await claimOnce(h.rt, h.workId, (stage) => realTasks[stage] ?? null);
    expect(claim?.lease).toBeTruthy();
    expect((await readAgentWork(h.db, ADDRESS, h.workId))?.state).toBe("running");
  });

  test("wildcard inputs wait for nothing, not-applicable inputs leave the required set, and the starter's inputs are unchanged", () => {
    const registry = loadStudioStageRegistry();
    const required = (stageId: CreativeStation, scope: StudioStageScope) => agentContext.studioAgentRequiredInputs(effectiveStageDefinition(registry, stageId, scope).definition);

    expect(required("archive", PICTURE)).toEqual([]);
    expect(required("dialogue-voice", PICTURE)).toEqual(["pages", "people"]);
    expect(required("shot-plan", PICTURE)).toEqual(["pages", "direction-book"]);
    expect(studioStageNotApplicable(registry, "direction-book", AUDIO)).not.toBeNull();
    expect(required("shot-plan", AUDIO)).not.toContain("direction-book");
    for (const stage of registry.inPhaseOrder) {
      for (const id of required(stage.id, AUDIO)) expect(studioStageNotApplicable(registry, id, AUDIO)).toBeNull();
    }
    expect(registry.byId["dialogue-voice"].inputs).toEqual(["pages", "people"]);
    expect(registry.byId["shot-plan"].inputs).toEqual(["pages", "direction-book"]);
    expect(registry.byId["script-review"].inputs).toEqual(["pages", "claims"]);
  });

  test("an environment prepared before acceptance moved refuses the launch check inside the transaction", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    await accept(rt, db, "people");
    await accept(rt, db, "pages");
    await queueVoiceRead(db, rt);

    const env = await agentWork.prepareAgentInputEnvironment(rt, ADDRESS);
    expect(env).not.toBeNull();
    const eligible = (prepared: typeof env) => db.transaction(async (tx) => agentWork.hasClaimableStudioWorkInTransaction(
      tx, ADDRESS, await readAgentWorkIndex(tx, ADDRESS), dialogueVoiceTasks, CLOCK_MS, rt.maxClockSkewMs, prepared,
    ));
    expect(await eligible(env)).toBe(true);

    await moveScriptBinding(db);
    expect(await eligible(env)).toBe(false);
    expect(await eligible(await agentWork.prepareAgentInputEnvironment(rt, ADDRESS))).toBe(false);
  });

  test("a renewal keeps a claimed read's lease after its input bindings move: the inputs were gated when the read was claimed (#304 review)", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    const workId = await queueVoiceRead(db, rt);
    await accept(rt, db, "pages");
    await accept(rt, db, "people");
    const runner = await agentWork.claimAgentRunner(rt, ADDRESS);
    if (runner === null) throw new Error("studio runner unavailable");
    const claimed = await agentWork.claimAgentWork(rt, ADDRESS, { workId, owner: "studio-work", runner, taskFor: dialogueVoiceTasks });
    if (!claimed?.lease) throw new Error("the read was not claimed");
    // The script moves under the accepted pages call while the read runs. A renewal is not a new claim and must keep the lease.
    await moveScriptBinding(db);
    const renewed = await agentWork.claimAgentWork(rt, ADDRESS, { workId, owner: "studio-work", runner, taskFor: dialogueVoiceTasks });
    expect(renewed?.state).toBe("running");
    expect(renewed?.lease?.claimId).toBe(claimed.lease.claimId);
    await agentWork.releaseAgentRunner(rt, ADDRESS, runner);
  });
});
