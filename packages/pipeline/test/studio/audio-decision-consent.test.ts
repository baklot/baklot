import { expect, test } from "bun:test";
import { studioRecordingsThrough } from "../../src/hosted/studio/audio/recording-gate.ts";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { prepareStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { recordAcceptedEditorialCalls } from "../../src/hosted/studio/editorial/candidate-acceptance.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import { acceptStudioAgentCandidate, readStudioAgentCandidateView } from "../../src/hosted/studio/agent-candidates.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { writeMediaFacts } from "../../src/hosted/studio/editorial/facts.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { loadStageBindingSource, stageBindingFrom, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { effectiveStageDefinition } from "../../src/hosted/studio/stage-registry.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import type { StudioAddress } from "../../src/hosted/studio/controller-core.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { readStageAgentState } from "../../src/hosted/studio/agent-records.ts";
import { studioDigest, studioHeadPath, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { pinStageNote, readStageBinding, readStageCalls, readStageCallsHead, readStageNotesHead, recordStageCall, stageCallFence, studioStageDecisionSubject, type StageId, type StudioStageCallView } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { committedFixture } from "./fixtures/produce-flow.ts";

const stages = [
  ["voice", "recording-set"], ["cut", "edit-decision"], ["continuity", "edit-decision"],
  ["sound-edit", "edit-decision"], ["mix", "mix"], ["titles-captions", "titles"], ["qc", "program-mix"],
] as const;

async function world() {
  const w = await audioRecordingFixture();
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  const take: ArtifactRef = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
  const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: take, frames: 60 }], new Map(), 30);
  if (!cut) throw new Error("missing cut");
  for (const [artifactId, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
    await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [take] }, ...w.address, artifactId, type: artifactId, baseRevision: null,
      content: content as unknown as Json, author: w.person, origin: "human_edit", summary: "Audio cut"
    }, { clock: AUDIO_CLOCK });
  }
  await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
  const edit = await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" });
  if (!edit) throw new Error("missing edit");
  const editRef = { artifactId: "edit-decision", revision: edit.revision.revision, digest: edit.revision.digest };
  for (const artifactId of ["mix", "titles"] as const) {
    await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [editRef] }, ...w.address, artifactId, type: artifactId, baseRevision: null,
      content: committedFixture(artifactId), author: w.person, origin: "human_edit", summary: artifactId, inputs: [editRef]
    }, { clock: AUDIO_CLOCK });
  }
  const media = await w.store.put({ ...w.address, unitId: "mix", operation: "decision-program" }, Buffer.from("audio decision program"), "audio/wav");
  await writeStudioArtifact(w.db, {
    lineage: { from: "sources", refs: [editRef] }, ...w.address, artifactId: "program-mix", type: "program-mix", baseRevision: null,
    content: null, digest: media.digest, author: { kind: "system", component: "test" },
    origin: "transform", summary: "Final program", inputs: [editRef], inputDigest: editRef.digest
  }, { clock: AUDIO_CLOCK });
  const savedHead = await readStudioHead(w.db, w.address);
  if (!savedHead) throw new Error("missing head");
  const savedRun = await loadStudioRun(w.db, w.address, savedHead);
  await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
  return { ...w, savedHead, savedRun };
}

async function callView(w: { readonly db: StateDatabase; readonly address: StudioAddress }, stageId: StageId): Promise<StudioStageCallView> {
  const { binding, source } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId[stageId]);
  const [calls, notes] = await Promise.all([readStageCallsHead(w.db, w.address, stageId), readStageNotesHead(w.db, w.address, stageId)]);
  return {
    stageId, decisionStage: false, waiting: true, version: 1, binding,
    viewDigest: studioDigest({ stageId, binding }), fence: stageCallFence(binding, calls, notes, source)
  };
}

function beforeCall(rt: StudioRuntime, before: () => Promise<void>) {
  let armed = true;
  const writes: string[] = [];
  const db: StateDatabase = {
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
      if (armed && body.name === "recordStageCallMutation") { armed = false; await before(); }
      return rt.db.transaction((tx) => body({
        get: tx.get.bind(tx),
        create: (path, value) => { writes.push(path); tx.create(path, value); },
        set: (path, value) => { writes.push(path); tx.set(path, value); },
        delete: (path) => { writes.push(path); tx.delete(path); },
      }));
    },
  };
  studioRecordingsThrough(db, rt.db);
  return { rt: { ...rt, db }, writes, armed: () => armed };
}

for (const [stageId, primary] of stages) {
  test(`${stageId} acceptance refuses a withdrawal committed immediately before its transaction`, async () => {
    const w = await world();
    try {
      const view = await callView(w, stageId);
      const subject = await studioStageDecisionSubject(w.rt, w.address, view);
      expect(subject.refs.map((ref) => ref.artifactId)).toEqual([primary]);
      const [head, candidate, journal] = await Promise.all([
        readStageCallsHead(w.db, w.address, stageId), readStageAgentState(w.db, w.address, stageId), readStudioActJournal(w.db, w.address),
      ]);
      const race = beforeCall(w.rt, () => w.withdraw());
      await expect(recordStageCall(race.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view, ceilingMicros: 500 })).rejects.toMatchObject({
        code: "not_ready", message: STUDIO_RECORDING_HELD_LINE, line: STUDIO_RECORDING_HELD_LINE,
      });
      expect(race.armed()).toBe(false);
      expect(race.writes).toEqual([]);
      expect(await readStageCallsHead(w.db, w.address, stageId)).toEqual(head);
      expect(await readStageAgentState(w.db, w.address, stageId)).toEqual(candidate);
      expect(await readStudioActJournal(w.db, w.address)).toEqual(journal);
      expect(await readStageCalls(w.db, w.address, stageId)).toEqual([]);
    } finally { await w.close(); }
  });
}

test("an unrelated artifact revision during acceptance is view_changed, not a consent refusal", async () => {
  const w = await world();
  try {
    const view = await callView(w, "voice");
    const before = await readStudioArtifact(w.db, { ...w.address, artifactId: "constraints" });
    if (!before) throw new Error("missing constraints");
    const race = beforeCall(w.rt, async () => {
      await writeStudioArtifact(w.db, {
        lineage: { from: "human_input" }, ...w.address, artifactId: "constraints", type: "constraints", baseRevision: before.revision.revision,
        content: before.content, author: w.person, origin: "human_edit", summary: "Changed unrelated revision"
      }, { clock: AUDIO_CLOCK });
    });
    await expect(recordStageCall(race.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "view_changed" });
    expect(race.armed()).toBe(false);
    expect(race.writes).toEqual([]);
    expect(await readStageCalls(w.db, w.address, "voice")).toEqual([]);
  } finally { await w.close(); }
});

test("a covered Recording acceptance is recorded", async () => {
  const w = await world();
  try {
    const view = await callView(w, "voice");
    const result = await recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view });
    expect((await readStageCalls(w.db, w.address, "voice")).map((call) => call.id)).toEqual([result.callId]);
  } finally { await w.close(); }
});

test("a held Recording can be sent back with a note", async () => {
  const w = await world();
  try {
    const view = await callView(w, "voice");
    await pinStageNote(w.rt, w.address, { person: w.person, clientViewDigest: view.viewDigest, view, body: "Replace this recording.", expectedEpoch: null });
    const noted = await callView(w, "voice");
    await w.withdraw();
    const result = await recordStageCall(w.rt, w.address, { person: w.person, call: "send_back", clientViewDigest: noted.viewDigest, view: noted });
    expect((await readStageCalls(w.db, w.address, "voice")).find((call) => call.id === result.callId)?.call).toBe("send_back");
  } finally { await w.close(); }
});

test("the editorial driver cannot record a call when consent is withdrawn at commit", async () => {
  const w = await world();
  try {
    const candidateId = candidateFixture.candidateId;
    const take = { artifactId: `recording/${AUDIO_ID}/1`, revision: 1, digest: `sha256:${w.input.hex}` };
    const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: take, frames: 90 }], new Map(), 30);
    if (!cut) throw new Error("missing proposed cut");
    const docs: { artifactId: "timeline" | "sound-edit"; base: { revision: number; digest: string }; content: Awaited<ReturnType<typeof publishJsonValue>> }[] = [];
    for (const [artifactId, value] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
      const previous = await readStudioArtifact(w.db, { ...w.address, artifactId });
      if (!previous) throw new Error(`missing ${artifactId}`);
      const content = value as unknown as Json;
      const ref = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-document", content);
      docs.push({ artifactId, base: { revision: previous.revision.revision, digest: previous.revision.digest }, content: ref });
      await writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [take] }, ...w.address, artifactId, type: artifactId, baseRevision: previous.revision.revision,
        content, author: w.person, origin: "agent_proposal", proposalId: candidateId, summary: "Accepted audio cut"
      }, { clock: AUDIO_CLOCK });
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    const work = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: w.address.productionId, stageId: "cut", role: "editor",
      state: "done", resultId: candidateId, startedBy: { ...workFixture.startedBy, person: w.person }
    });
    const candidate = studioAgentCandidateSchema.parse({
      ...candidateFixture, productionId: w.address.productionId, stageId: "cut", role: "editor",
      workId: work.workId, documents: docs, state: "accepted"
    });
    await w.db.transaction(async (tx) => {
      const journal = await prepareStudioActJournal(tx, w.address, AUDIO_CLOCK(), null);
      tx.set(agentWorkPath(w.address, work.workId), work);
      tx.set(agentCandidatePath(w.address, candidateId), candidate);
      tx.set(agentCandidateHeadPath(w.address, "cut"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId });
      journal.append({ kind: "version", stageId: "cut", artifactId: "timeline", revision: docs[0]!.base.revision + 1 });
      journal.write();
    });
    const beforeJournal = await readStudioActJournal(w.db, w.address);
    const beforeCandidate = await readStageAgentState(w.db, w.address, "cut");
    expect(beforeCandidate.candidate).toMatchObject({ candidateId, state: "accepted" });
    expect(Object.values(beforeJournal?.entries ?? {}).some((entry) => entry.act.kind === "version" && entry.act.stageId === "cut")).toBe(true);
    const edit = await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" });
    for (const doc of docs) {
      expect(edit?.revision.inputs).toContainEqual({ artifactId: doc.artifactId, revision: doc.base.revision + 1, digest: doc.content.digest });
    }
    let armed = true;
    const db: StateDatabase = {
      get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
      transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
        if (armed && body.toString().includes("withStudioConsentClearance")) { armed = false; await w.withdraw(); }
        return w.db.transaction(body);
      },
    };
    studioRecordingsThrough(db, w.db);
    await expect(recordAcceptedEditorialCalls({ ...w.rt, db }, w.address, null)).rejects.toMatchObject({
      code: "not_ready", line: STUDIO_RECORDING_HELD_LINE,
    });
    expect(armed).toBe(false);
    expect(await readStageCalls(w.db, w.address, "cut")).toEqual([]);
    expect(await readStageAgentState(w.db, w.address, "cut")).toEqual(beforeCandidate);
    expect(await readStudioActJournal(w.db, w.address)).toEqual(beforeJournal);
  } finally { await w.close(); }
});

for (const stage of ["cut", "sound-edit"] as const) {
  test(`${stage} candidate promotion refuses a withdrawal before its commit`, async () => {
    const w = await world();
    try {
      await ensureStudioTitle(w.db, w.address, "A recorded conversation");
      const brief = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
      if (!brief?.content || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("missing brief");
      await writeStudioArtifact(w.db, {
        lineage: { from: "human_input" }, ...w.address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision,
        content: { ...brief.content, form: "podcast", story: "factual essay", container: "episode" }, author: w.person,
        origin: "human_edit", summary: "Sound-only brief"
      }, { clock: AUDIO_CLOCK });
      const at = new Date(AUDIO_CLOCK()).toISOString();
      const pipeline = studioPipelineFor("audio");
      const stations = pipeline.stations.map((station, index) => ({
        slug: station.slug, status: index === 0 ? "locked" : "pending", lockedAt: index === 0 ? at : null, units: [],
      }));
      const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run",
        {
          ...w.savedRun, run: {
            schemaVersion: 1, id: `run-${w.address.productionId}`, pipelineId: pipeline.id, status: "active",
            activeStationIndex: 1, stations, createdAt: at, updatedAt: at
          }
        } as unknown as Json);
      await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...w.savedHead, runRef }));
      const take = { artifactId: `recording/${AUDIO_ID}/1`, revision: 1, digest: `sha256:${w.input.hex}` };
      await writeMediaFacts(w.db, w.address, [{
        digest: take.digest, mediaType: "audio/wav", frames: 96000, rate: 48000,
        durationSeconds: 2, width: null, height: null, audio: true
      }], [], "render_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        { probedAt: at, tool: { name: "fixture", version: "1" } });
      const scope = { medium: "audio", form: "podcast", story: "factual essay" } as const;
      for (const stageId of stage === "cut" ? ["voice"] as const : ["voice", "cut", "continuity"] as const) {
        const source = await loadStageBindingSource(w.db, w.address);
        const definition = effectiveStageDefinition(loadStudioStageRegistry(), stageId, scope).definition;
        const binding = await stageBindingFrom(w.db, w.address, source, definition, scope);
        const callId = `call_${stageId.replaceAll("-", "_")}_fixture`;
        await w.db.transaction(async (tx) => {
          tx.set(studioStageCallPath(w.address, stageId, callId), {
            schemaVersion: 1, id: callId, productionId: w.address.productionId,
            stageId, call: "accept", binding, version: 1, noteIds: [], actor: w.person, createdAt: at
          });
          tx.set(studioStageCallsHeadPath(w.address, stageId), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId, stageId, callIds: [callId] });
        });
      }
      const ids = stage === "cut" ? ["timeline", "sound-edit"] as const : ["sound-edit"] as const;
      const documents = await Promise.all(ids.map(async (artifactId) => {
        const artifact = await readStudioArtifact(w.db, { ...w.address, artifactId });
        if (!artifact?.content) throw new Error(`missing ${artifactId}`);
        return {
          artifactId, base: { revision: artifact.revision.revision, digest: artifact.revision.digest },
          content: await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-document", artifact.content)
        };
      }));
      const role = stage === "cut" ? "editor" : "sound-reviewer";
      const work = studioAgentWorkRecordSchema.parse({
        ...workFixture, productionId: w.address.productionId, stageId: stage, role,
        kind: stage === "cut" ? "make" : "revise", startedBy: { ...workFixture.startedBy, stageId: stage, id: w.address.productionId, person: w.person },
        bases: stage === "cut" ? [] : documents.map(({ artifactId, base }) => ({ artifactId, revision: base.revision, digest: base.digest })),
        createdAt: at, updatedAt: at
      });
      await w.db.transaction(async (tx) => tx.set(agentWorkPath(w.address, work.workId), work));
      const assembled = await assembleAgentContext(w.rt, w.address, work);
      if (assembled.kind !== "ready") throw new Error(`candidate context held: ${assembled.detail}`);
      const instructionsDigest = studioDigest("candidate instructions");
      const candidate = studioAgentCandidateSchema.parse({
        ...candidateFixture, productionId: w.address.productionId, stageId: stage, role,
        documents, context: assembled.context, instructionsDigest
      });
      await w.db.transaction(async (tx) => {
        tx.set(agentWorkPath(w.address, work.workId), {
          ...work, executor: "assistant", state: "done", resultId: candidate.candidateId,
          context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest
        });
        tx.set(agentCandidatePath(w.address, candidate.candidateId), candidate);
        tx.set(agentCandidateHeadPath(w.address, stage), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId: candidate.candidateId });
      });
      const shown = await readStudioAgentCandidateView(w.rt, w.address, { person: w.person, candidateId: candidate.candidateId });
      const prior = await Promise.all(ids.map((id) => readStudioArtifact(w.db, { ...w.address, artifactId: id })));
      const priorJournal = await readStudioActJournal(w.db, w.address);
      const priorCalls = await readStageCallsHead(w.db, w.address, stage);
      const callId = `call_${studioDigest({ stageId: stage, candidateId: candidate.candidateId }).slice(7, 39)}`;
      const budgetId = studioCallBudgetId("stage_call", callId);
      const priorBudget = await readStudioCallBudget(w.db, w.address, budgetId);
      let armed = true;
      const db: StateDatabase = {
        get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
        transaction: async <T>(body: (tx: StateTransaction) => Promise<T>) => {
          if (armed && body.toString().includes("assertCandidateFence") && body.toString().includes("withStudioConsentClearance")) {
            armed = false; await w.withdraw();
          }
          return w.db.transaction(body);
        },
      };
      studioRecordingsThrough(db, w.db);
      await expect(acceptStudioAgentCandidate({ ...w.rt, db }, w.address, {
        person: w.person, candidateId: candidate.candidateId,
        viewDigest: shown.viewDigest, ceilingMicros: 500
      })).rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
      expect(armed).toBe(false);
      expect(await readStageCallsHead(w.db, w.address, stage)).toEqual(priorCalls);
      expect(await readStageAgentState(w.db, w.address, stage)).toMatchObject({ candidate: { state: "current" } });
      expect(await readStudioActJournal(w.db, w.address)).toEqual(priorJournal);
      expect(await readStudioCallBudget(w.db, w.address, budgetId)).toEqual(priorBudget);
      expect(await Promise.all(ids.map((id) => readStudioArtifact(w.db, { ...w.address, artifactId: id })))).toEqual(prior);
    } finally { await w.close(); }
  });
}
