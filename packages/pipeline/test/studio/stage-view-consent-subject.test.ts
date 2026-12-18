import { createHash } from "node:crypto";
import { expect, spyOn, test } from "bun:test";
import candidateFixture from "../../../../contracts/studio/agent-candidate/valid-made.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentCandidateSchema, studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import type { ArtifactRef } from "../../../core/src/studio/common.ts";
import { studioEditorialRenderId } from "../../../core/src/studio/editorial-render.ts";
import type { ReviewMediaState, StudioReviewSource } from "../../../core/src/studio/review-media.ts";
import * as stageViews from "../../src/hosted/studio/stage-view.ts";
import { prepareStudioStageDocumentHold, readStudioStageCallView, readStudioStageView, type StudioCandidatePreview, type StudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { assembleAgentContext } from "../../src/hosted/studio/agent-context.ts";
import * as candidateService from "../../src/hosted/studio/agent-candidates.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkPath } from "../../src/hosted/studio/agent-records.ts";
import { readStudioArtifact, studioArtifactFence, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { STUDIO_RECORDING_HELD_LINE, studioRecordingHeldVersionLine } from "../../src/hosted/studio/audio/consent-fence.ts";
import { addStudioRecording } from "../../src/hosted/studio/audio/recordings.ts";
import { stage as recordingStage } from "../../src/hosted/studio/audio/stages/voice.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { studioDigest, studioHeadPath, studioProductionScope } from "../../src/hosted/studio/contract.ts";
import { loadStudioBindingState } from "../../src/hosted/studio/controller.ts";
import { loadStudioRun, readStudioHead } from "../../src/hosted/studio/controller-core.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { studioAudioFirstCut } from "../../src/hosted/studio/editorial/audio-cut.ts";
import { writeMediaFacts } from "../../src/hosted/studio/editorial/facts.ts";
import { editorialRenderPath } from "../../src/hosted/studio/editorial/render-read.ts";
import { editorialRenderIndexPath } from "../../src/hosted/studio/editorial/renders.ts";
import { studioPinStageNote, studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { studioAccessOf } from "../../src/hosted/studio/access.ts";
import { inviteToStudioProduction } from "../../src/hosted/studio/invitations.ts";
import { readScopedStudioStageView } from "../../src/hosted/studio/scope.ts";
import { writeIdentity } from "../../../../apps/studio/server/identity.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { studioPipelineFor } from "../../src/hosted/studio/pipelines.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { requestStudioReviewMedia, studioPlayerMade, type StudioReviewRuntime } from "../../src/hosted/studio/review-media.ts";
import { StudioWorkStopped } from "../../src/hosted/studio/resume-hold.ts";
import { recordStudioRights, studioRightsHistoryPath, studioRightsPath } from "../../src/hosted/studio/rights-ledger.ts";
import { loadStageBindingSource, stageBindingFrom, studioStageBindingOf, studioStageCallPath, studioStageCallsHeadPath } from "../../src/hosted/studio/stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { AUDIO_CLOCK, AUDIO_ID, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { hostedProductionPath, StateConflict, type Json } from "../../src/hosted/production-state.ts";

const candidateId = candidateFixture.candidateId;
const digest = studioDigest("the call view");
const line = STUDIO_RECORDING_HELD_LINE;

function projection(stage: "cut" | "mix" | "voice", candidate: StudioCandidatePreview | null = null): StudioStageView {
  return {
    viewer: { kind: "owner" }, productionId: "audio_production", productionTitle: "A recorded conversation",
    stage: { id: stage, label: stage, phase: { id: "produce", name: "Produce", number: "02" }, craft: null, purpose: "", question: null, kind: "authoring" },
    status: { stamp: "waiting_human", word: "Waiting for you", line: "A candidate is waiting for you.", links: [], engine: null },
    version: 1,
    call: { kind: "decide", question: null, starts: null, accept: { label: "Accept", enabled: true, why: null, whyLinks: [], passkey: false, hasPasskey: false }, sendBack: { enabled: true, passkey: false }, invite: null, links: [] },
    made: { kind: "document", madeBy: null, blocks: [{ type: "read", text: "Covered candidate" }] },
    candidate, madeWhen: null, inherited: [], share: null, change: null, notes: [], tools: [], agents: [],
    empty: { tools: "", agents: "" }, versions: [{ version: 1, date: new Date(AUDIO_CLOCK()).toISOString(), when: "16 November", summary: "old", by: "you", origin: "human_edit", proposalId: null }],
    inputs: [], feeds: [], spend: { spentMicros: 0, reservedMicros: 0, budgetMicros: null, leftMicros: null, line: "" },
    cost: [], costEmpty: null, costNote: null, files: [], detailsNote: [], next: null, delivery: null, viewDigest: digest,
  };
}

async function scenario() {
  const w = await audioRecordingFixture();
  const grant = await w.grant();
  const old = await addStudioRecording(w.rt, w.address, w.input);
  await ensureStudioTitle(w.db, w.address, "A recorded conversation");
  const brief = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
  if (!brief || !brief.content || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("missing brief");
  await writeStudioArtifact(w.db, {
    lineage: { from: "human_input" }, ...w.address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision,
    content: { ...brief.content, form: "podcast", story: "factual essay", container: "episode" },
    author: w.person, origin: "human_edit", summary: "Sound-only brief"
  }, { clock: AUDIO_CLOCK });
  const head = await readStudioHead(w.db, w.address);
  if (!head) throw new Error("missing studio head");
  const run = await loadStudioRun(w.db, w.address, head);
  const at = new Date(AUDIO_CLOCK()).toISOString();
  const pipeline = studioPipelineFor("audio");
  const stations = pipeline.stations.map((station, index) => ({
    slug: station.slug, status: index === 0 ? "locked" : "pending", lockedAt: index === 0 ? at : null, units: [],
  }));
  const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run",
    { ...run, run: { schemaVersion: 1, id: `run-${w.address.productionId}`, pipelineId: pipeline.id, status: "active", activeStationIndex: 1, stations, createdAt: at, updatedAt: at } } as unknown as Json);
  await w.db.transaction(async (tx) => tx.set(studioHeadPath(w.address.accountId, w.address.productionId), { ...head, runRef }));
  const oldTake: ArtifactRef = { artifactId: old.artifactId, revision: old.revision, digest: `sha256:${w.input.hex}` };
  const cut = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: oldTake, frames: 60 }], new Map(), 30);
  if (!cut) throw new Error("missing audio cut");
  for (const [id, content] of [["timeline", cut.timeline], ["sound-edit", cut.soundEdit]] as const) {
    await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [oldTake] }, ...w.address, artifactId: id, type: id, baseRevision: null, content: content as unknown as Json, author: w.person, origin: "human_edit", summary: "Old cut" }, { clock: AUDIO_CLOCK });
  }
  await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
  const edit = await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" });
  const sound = await readStudioArtifact(w.db, { ...w.address, artifactId: "sound-edit" });
  const timeline = await readStudioArtifact(w.db, { ...w.address, artifactId: "timeline" });
  if (!edit || !sound || !timeline) throw new Error("missing cut documents");
  const editRef: ArtifactRef = { artifactId: "edit-decision", revision: edit.revision.revision, digest: edit.revision.digest };
  const candidate = async (file: ArtifactRef) => {
    const next = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file, frames: 60 }], new Map(), 30);
    if (!next) throw new Error("missing candidate cut");
    await writeMediaFacts(w.db, w.address, [{
      digest: file.digest, mediaType: "audio/wav", frames: 96000, rate: 48000,
      durationSeconds: 2, width: null, height: null, audio: true
    }], [], "render_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      { probedAt: at, tool: { name: "fixture", version: "1" } });
    const scope = { medium: "audio", form: "podcast", story: "factual essay" } as const;
    const source = await loadStageBindingSource(w.db, w.address);
    const voice = effectiveStageDefinition(loadStudioStageRegistry(), "voice", scope).definition;
    const binding = await stageBindingFrom(w.db, w.address, source, voice, scope);
    const callId = "call_voice_fixture";
    const work = studioAgentWorkRecordSchema.parse({
      ...workFixture, productionId: w.address.productionId, stageId: "cut", role: "editor", kind: "make",
      startedBy: { ...workFixture.startedBy, stageId: "cut", id: w.address.productionId, person: w.person },
      bases: [
        { artifactId: "timeline", revision: timeline.revision.revision, digest: timeline.revision.digest },
        { artifactId: "sound-edit", revision: sound.revision.revision, digest: sound.revision.digest },
      ], createdAt: at, updatedAt: at,
    });
    await w.db.transaction(async (tx) => {
      tx.set(studioStageCallPath(w.address, "voice", callId), {
        schemaVersion: 1, id: callId, productionId: w.address.productionId,
        stageId: "voice", call: "accept", binding, version: null, noteIds: [], actor: w.person, createdAt: at
      });
      tx.set(studioStageCallsHeadPath(w.address, "voice"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: w.address.productionId, stageId: "voice", callIds: [callId] });
      tx.set(agentWorkPath(w.address, work.workId), work);
    });
    const assembled = await assembleAgentContext(w.rt, w.address, work);
    if (assembled.kind !== "ready") throw new Error(`candidate context held: ${assembled.detail}`);
    const documents = await Promise.all([
      { artifactId: "timeline", artifact: timeline, value: next.timeline },
      { artifactId: "sound-edit", artifact: sound, value: next.soundEdit },
    ].map(async ({ artifactId, artifact, value }) => ({
      artifactId, base: { revision: artifact.revision.revision, digest: artifact.revision.digest },
      content: await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-document", value as unknown as Json),
      value: value as unknown as Json,
    })));
    const instructionsDigest = studioDigest("fixture instructions");
    const record = studioAgentCandidateSchema.parse({
      ...candidateFixture, productionId: w.address.productionId, stageId: "cut", role: "editor",
      documents: documents.map(({ artifactId, base, content }) => ({ artifactId, base, content })), context: assembled.context, instructionsDigest
    });
    await w.db.transaction(async (tx) => {
      tx.set(agentWorkPath(w.address, work.workId), {
        ...work, executor: "assistant", state: "done", resultId: candidateId,
        context: assembled.context, contextDigest: assembled.context.digest, instructionsDigest
      });
      tx.set(agentCandidatePath(w.address, candidateId), record);
      tx.set(agentCandidateHeadPath(w.address, "cut"), { schemaVersion: 1, format: "studio-agent-candidate-head-v1", candidateId });
    });
    return {
      candidateId, viewDigest: studioDigest("candidate view"), targetDigest: studioDigest("candidate target"), notes: [], role: record.role,
      roleLabel: "Editor", executor: record.executor, createdAt: record.createdAt, answers: [], expectedEffects: record.expectedEffects,
      goesOutOfDate: [], checks: { state: "validated", line: "Validated." }, kind: "made",
      documents: documents.map(({ artifactId, base, content, value }) => ({ artifactId, base, digest: content.digest, content: value }))
    } satisfies StudioCandidatePreview;
  };
  const hold = async (view: StudioStageView, ref: ArtifactRef = editRef) => {
    const state = await loadStudioBindingState(w.db, w.address);
    return prepareStudioStageDocumentHold(w.rt, w.address, view, studioStageBindingOf([ref], []), state, await studioArtifactFence(w.db, w.address));
  };
  const replace = async (): Promise<ArtifactRef> => {
    await w.withdraw();
    await recordStudioRights(w.db, w.address.accountId, { kind: "project", projectId: "own" }, { ...grant, useId: "grant-person-a-again" });
    const bytes = Buffer.from("new recording after renewed consent");
    const hex = createHash("sha256").update(bytes).digest("hex");
    const added = await addStudioRecording(w.rt, w.address, { ...w.input, bytes, hex });
    return { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${hex}` };
  };
  return { ...w, oldTake, editRef, candidate, hold, replace };
}

test("a delegate's review changes when consent removes an older script but keeps the current one", async () => {
  const w = await scenario();
  try {
    const { rt, db, address, person } = w;
    const reader = { accountId: "script-delegate", email: "delegate@example.test" };
    await db.transaction(async (tx) => {
      tx.set(`studioAccounts/${address.accountId}`, { format: "studio-account-v1", email: "owner@example.test" });
      writeIdentity(tx, reader.email, reader.accountId, AUDIO_CLOCK());
    });
    await inviteToStudioProduction(rt, address, { owner: person, email: reader.email, role: "delegate", mintAccount: async () => reader.accountId });
    const access = await studioAccessOf(db, reader, address.productionId);
    const script = await readStudioArtifact(db, { ...address, artifactId: "script" });
    if (!script?.content) throw new Error("missing starter script");
    const base = { ...address, artifactId: "script", type: "script" as const, author: person, origin: "human_edit" as const, content: script.content };
    const old = await writeStudioArtifact(db, {
      ...base, baseRevision: script.pointer.revision, summary: "From the interview.",
      lineage: { from: "sources", refs: [w.oldTake] }, inputs: [w.oldTake]
    }, { clock: AUDIO_CLOCK });
    const latest = await writeStudioArtifact(db, {
      ...base, baseRevision: old.revision, summary: "Independent rewrite.",
      lineage: { from: "human_input" }
    }, { clock: AUDIO_CLOCK });
    const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
    const noGrants = async () => [];
    const read = () => readScopedStudioStageView(rt, access, "pages", options, noGrants);
    const before = await read();
    expect(before.versions.map((v) => v.version)).toContain(old.revision);
    // Withdraw between the owner's projection and the member's own consent check.
    const readOwner = stageViews.readStudioStageView;
    const change = spyOn(stageViews, "readStudioStageView").mockImplementationOnce(async (...args) => {
      const page = await readOwner(...args);
      await w.withdraw();
      return page;
    });
    const during = await read().finally(() => change.mockRestore());
    // Only history changed mid-read. The next owner projection also adds a transcript warning.
    const remaining = before.versions.filter((v) => v.version !== old.revision);
    expect(during).toEqual({ ...before, versions: remaining, viewDigest: during.viewDigest });
    expect(during.viewDigest).not.toBe(before.viewDigest);
    const after = await read();
    expect(after.version).toBe(latest.revision);
    expect(after.versions).toEqual(remaining);
    expect(after.viewDigest).not.toBe(during.viewDigest);
    await expect(studioPinStageNote(rt, address, {
      person: access.person, access, ownerAgentGrants: noGrants, stageId: "pages", body: "Old review.",
      viewDigest: before.viewDigest, expectedEpoch: null,
    }, options)).rejects.toMatchObject({ code: "view_changed" });
  } finally { await w.close(); }
}, 60_000);

test("First cut shows a covered replacement candidate, not the held version, and preserves its call digest", async () => {
  const w = await scenario();
  try {
    const standingCandidate = await w.candidate(w.oldTake);
    const standing = projection("cut", standingCandidate);
    expect((await w.hold(standing)).view).toEqual(standing);
    const nextTake = await w.replace();
    const next = projection("cut", await w.candidate(nextTake));
    const held = await w.hold(next);
    expect(held.view.candidate).toEqual(next.candidate);
    expect(held.view.call).toEqual(next.call);
    expect(held.view.viewDigest).toBe(next.viewDigest);
    expect(held.view.versions).toEqual([]);
    expect(JSON.stringify(held.view)).toContain(studioRecordingHeldVersionLine(1, "rights_withdrawn"));
    await w.db.transaction((tx) => held.assertCurrent(tx));
    const path = studioRightsPath(w.address.accountId, { kind: "project", projectId: "own" }, "grant-person-a-again");
    await w.db.transaction(async (tx) => {
      const grant = await tx.get<Record<string, Json>>(path);
      if (!grant) throw new Error("replacement grant missing");
      tx.create(studioRightsHistoryPath(w.address.accountId, { kind: "project", projectId: "own" }, "grant-person-a-again", 1), grant);
      tx.set(path, { ...grant, status: "withdrawn", withdrawnAt: new Date(AUDIO_CLOCK()).toISOString(), withdrawnBy: w.person });
    });
    await expect(w.db.transaction((tx) => held.assertCurrent(tx))).rejects.toMatchObject({ code: "view_changed" });
  } finally { await w.close(); }
}, 60_000);

test("the replacement candidate's stage view digest is accepted by the real call", async () => {
  const w = await scenario();
  try {
    const nextTake = await w.replace();
    await w.candidate(nextTake);
    const { media: _media, ...rt } = w.rt;
    const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
    const page = await readStudioStageView(rt, w.address, w.person, "cut", options);
    const call = await readStudioStageCallView(rt, w.address, w.person, "cut", options);
    expect(page.viewDigest).toBe(call.viewDigest);
    expect(page.candidate?.kind).toBe("made");
    expect(page.call.kind).toBe("decide");
    if (!page.candidate) throw new Error("replacement candidate was hidden");
    const result = await studioStageCall(rt, w.address, {
      person: w.person, stageId: "cut", call: "accept", viewDigest: page.viewDigest,
      candidate: { candidateId: page.candidate.candidateId, viewDigest: page.candidate.viewDigest },
      ...(call.startsDigest === undefined ? {} : { startsDigest: call.startsDigest }),
    }, options);
    expect(result.callId).toBeNull();
    const sound = await readStudioArtifact(w.db, { ...w.address, artifactId: "sound-edit" });
    expect(sound?.revision.inputs).toContainEqual(nextTake);
    expect(sound?.revision.inputs).not.toContainEqual(w.oldTake);
  } finally { await w.close(); }
}, 60_000);

test("the First cut player omits the withdrawn version and keeps the covered candidate copy", async () => {
  const w = await scenario();
  try {
    const rt: StudioReviewRuntime = { ...w.rt, media: w.media };
    const copy = async (version: number, file: ArtifactRef, sourceRef: ArtifactRef) => {
      const source: StudioReviewSource = {
        schemaVersion: 1, productionId: w.address.productionId, stageId: "cut", version, label: `Version ${version}`,
        title: "The cut", rate: 30, frames: 60, programs: [{ key: "DEFAULT_MEDIA", digest: file.digest, mediaType: "audio/wav" }],
        tracks: [{
          id: "A1", kind: "Audio", label: "Voice", items: [{
            id: AUDIO_ID, label: "Recording", description: null,
            start: 0, duration: 60, source: { ...sourceRef, start: 0, duration: 60 }
          }]
        }], markers: [], joins: null,
      };
      const requested = await requestStudioReviewMedia(rt, w.address, source, null);
      const proxy = await w.store.put({ ...w.address, unitId: "review-media/cut", operation: requested.id },
        Buffer.from(`review copy ${version}`), "audio/mp4");
      const state: ReviewMediaState = {
        schemaVersion: 1, state: "finished", attempt: 1, runner: null, leaseUntil: null,
        updatedAt: new Date(AUDIO_CLOCK()).toISOString(), failure: null,
        outputs: {
          rate: 30, frames: 60, timeline: { digest: proxy.digest, bytes: proxy.bytes },
          proxies: [{
            key: "DEFAULT_MEDIA", digest: proxy.digest, bytes: proxy.bytes, mediaType: "audio/mp4", frames: 60,
            width: null, height: null, audio: true, keyframeInterval: null, bFrames: 0, moovFirst: true
          }],
          windows: [], tool: { name: "ffmpeg", version: "fixture" }, preview: null, strip: null
        }
      };
      await w.db.transaction(async (tx) => tx.set(`${hostedProductionPath(w.address.accountId, w.address.productionId)}/reviewMedia/${requested.id}/state/current`, state));
    };
    await copy(1, w.oldTake, w.editRef);
    const nextTake = await w.replace();
    await copy(2, nextTake, nextTake);
    const candidate = await w.candidate(nextTake);
    const subject = { stageId: "cut" as const, version: null, candidateId };
    const planDigest = studioDigest("candidate render fixture");
    const renderId = studioEditorialRenderId("cut", planDigest, subject);
    const at = new Date(AUDIO_CLOCK()).toISOString();
    await w.db.transaction(async (tx) => {
      tx.set(editorialRenderPath(w.address, renderId), {
        format: "studio-editorial-render-v1", schemaVersion: 1, renderId,
        productionId: w.address.productionId, kind: "cut", profile: "cut-v1", planDigest, identityVersion: 2, subject,
        inputs: [nextTake], writes: null, state: "finished", attempt: 1, lease: null,
        outcome: {
          schemaVersion: 1, status: "ok", reason: null, detail: "", outputs: [{ name: "program", digest: nextTake.digest, bytes: 40, mediaType: "audio/wav" }],
          facts: null, measurements: [], probes: [], silences: [], tool: { name: "ffmpeg", version: "fixture" }, wallMs: 0
        }, timeline: null,
        failure: null, worker: { service: "studio-assembly", vcpu: 8, memoryGib: 16 }, workEpoch: null, createdAt: at, updatedAt: at
      });
      tx.set(editorialRenderIndexPath(w.address), {
        format: "studio-editorial-render-index-v1", schemaVersion: 1,
        bySubject: { [`cut/${candidateId}`]: renderId }, open: []
      });
    });
    const scope = await candidateService.studioCandidateLineage(w.rt, w.address, candidateId);
    expect(scope).not.toHaveProperty("held");
    const made = await studioPlayerMade(rt, w.address, {
      stageId: "cut", title: "The cut", focus: "sound", versions: [1, 2],
      madeBy: { maker: { kind: "unknown", label: "Maker not recorded" }, at: null }
    });
    expect(made.player.timelines.map((item) => item.version)).toEqual([2]);
    const page = (await w.hold({ ...projection("cut", candidate), made })).view;
    expect(page.made.kind).toBe("player");
    if (page.made.kind !== "player") throw new Error("candidate player was hidden");
    expect(page.made.player.timelines.map((item) => item.version)).toEqual([2]);
    expect(page.made.player.current).toBe(2);
    expect(page.call).toMatchObject({ kind: "decide", accept: { enabled: true }, sendBack: { enabled: true } });
    const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
    const actual = await readStudioStageView(rt, w.address, w.person, "cut", options);
    const call = await readStudioStageCallView(rt, w.address, w.person, "cut", options);
    expect(actual.viewDigest).toBe(call.viewDigest);
    expect(actual.made.kind).toBe("player");
    if (actual.made.kind !== "player" || !actual.candidate) throw new Error("the candidate player was not shown");
    expect(actual.made.player.timelines.map((item) => item.version)).toEqual([2]);
    expect(actual.call).toMatchObject({ kind: "decide", accept: { enabled: true }, sendBack: { enabled: true } });
    const accepted = await studioStageCall(rt, w.address, {
      person: w.person, stageId: "cut", call: "accept", viewDigest: actual.viewDigest,
      candidate: { candidateId: actual.candidate.candidateId, viewDigest: actual.candidate.viewDigest },
      ...(call.startsDigest === undefined ? {} : { startsDigest: call.startsDigest })
    }, options);
    expect(accepted.callId).toBeNull();
  } finally { await w.close(); }
}, 60_000);

test("a candidate using a withdrawn take is never shown, and recovery controls survive", async () => {
  const w = await scenario();
  try {
    const candidate = await w.candidate(w.oldTake);
    await w.withdraw();
    const view = projection("cut", candidate);
    const controls = { ...view, call: { kind: "waiting" as const, line: "price", question: null, target: null, invite: null, links: [], confirmMake: true, retry: true, renderRetry: true } };
    const held = (await w.hold(controls)).view;
    expect(held.candidate).toBeNull();
    expect(held.status.line).toBe(line);
    expect(held.call).toMatchObject({ kind: "waiting", line, confirmMake: true, retry: true, renderRetry: true });
    expect(held.viewDigest).toBe(controls.viewDigest);
    const { media: _media, ...rt } = w.rt;
    const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
    const page = await readStudioStageView(rt, w.address, w.person, "cut", options);
    expect(page.status.line).toBe(line);
    expect(page.candidate).toBeNull();
  } finally { await w.close(); }
}, 60_000);

test("Mix shows a candidate bound to the replacement edit, but not one bound to the held edit", async () => {
  const w = await scenario();
  // The decision slice owns replay and locked-edit binding; exercise this projection against that exported lineage contract.
  let scope: { refs: ArtifactRef[]; digests: string[] } = { refs: [w.editRef], digests: [] };
  const lineage = spyOn(candidateService, "studioCandidateLineage").mockImplementation(async () => scope);
  try {
    const mixContent = {
      schemaVersion: 2, standard: "ebu-r128", rule: "normalize",
      program: { targetLufs: -23, toleranceLu: 0.2, maxLoudnessRangeLu: null, maxTruePeakDbfs: -1 },
      stems: { voice: { gainDb: 0 }, score: { gainDb: 0 }, bed: { gainDb: 0 }, effect: { gainDb: 0 } }
    };
    const mix = await writeStudioArtifact(w.db, {
      lineage: { from: "sources", refs: [w.editRef] }, ...w.address, artifactId: "mix", type: "mix", baseRevision: null,
      content: mixContent, author: w.person, origin: "human_edit", summary: "Old mix", inputs: [w.editRef]
    }, { clock: AUDIO_CLOCK });
    const mixRef: ArtifactRef = { artifactId: "mix", revision: mix.revision, digest: mix.digest };
    const record = studioAgentCandidateSchema.parse({ ...candidateFixture, productionId: w.address.productionId, stageId: "mix", role: "editor" });
    const candidate: StudioCandidatePreview = {
      candidateId, viewDigest: studioDigest("mix candidate"), targetDigest: studioDigest("mix target"),
      notes: [], role: record.role, roleLabel: "Editor", executor: record.executor, createdAt: record.createdAt, answers: [], expectedEffects: [],
      goesOutOfDate: [], checks: { state: "validated", line: "Validated." }, kind: "made",
      documents: [{ artifactId: "mix", base: { revision: mix.revision, digest: mix.digest }, digest: studioDigest(mixContent), content: mixContent }]
    };
    const view = projection("mix", candidate);
    expect((await w.hold(view, mixRef)).view).toEqual(view);
    const nextTake = await w.replace();
    const next = studioAudioFirstCut([{ recordingId: AUDIO_ID, order: 1, file: nextTake, frames: 60 }], new Map(), 30);
    if (!next) throw new Error("missing replacement cut");
    for (const [id, content] of [["timeline", next.timeline], ["sound-edit", next.soundEdit]] as const) {
      await writeStudioArtifact(w.db, {
        lineage: { from: "sources", refs: [nextTake] }, ...w.address, artifactId: id, type: id, baseRevision: 1, content: content as unknown as Json,
        author: w.person, origin: "human_edit", summary: "Replacement cut"
      }, { clock: AUDIO_CLOCK });
    }
    await rederiveStudioEditDecision(w.db, w.address, { clock: AUDIO_CLOCK });
    const edit = await readStudioArtifact(w.db, { ...w.address, artifactId: "edit-decision" });
    if (!edit) throw new Error("replacement edit missing");
    scope = { refs: [{ artifactId: "edit-decision", revision: edit.revision.revision, digest: edit.revision.digest }], digests: [] };
    const held = await w.hold(view, mixRef);
    expect(held.view.candidate).toEqual(candidate);
    expect(held.view.call).toEqual(view.call);
    expect(held.view.viewDigest).toBe(view.viewDigest);
    expect(held.view.versions).toEqual([]);
    expect(held.view.status.line).toContain(studioRecordingHeldVersionLine(1, "rights_withdrawn"));
    expect(lineage).toHaveBeenCalledWith(w.rt, w.address, candidateId);
    scope = { refs: [w.editRef], digests: [] };
    expect((await w.hold(view, mixRef)).view.candidate).toBeNull();
    lineage.mockImplementationOnce(async () => { throw new StateConflict("candidate replay unavailable"); });
    const unavailable = (await w.hold(view, mixRef)).view;
    expect(unavailable.candidate).toBeNull();
    expect(unavailable.status.line).toBe(line);
    lineage.mockImplementationOnce(async () => { throw new StudioWorkStopped({ state: "paused", epoch: null }); });
    await expect(w.hold(view, mixRef)).rejects.toBeInstanceOf(StudioWorkStopped);
  } finally { lineage.mockRestore(); await w.close(); }
}, 60_000);

test("Recording retains only its upload blocks and names the withdrawn speaker for the owner", async () => {
  const w = await scenario();
  try {
    const state = await loadStudioBindingState(w.db, w.address);
    const context = { rt: w.rt, address: w.address, person: w.person, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, definition: loadStudioStageRegistry().byId.voice, artifacts: [], primary: null, effective: null, binding: state, placement: null, madeBy: null };
    const standingMade = await recordingStage.made(context);
    await w.withdraw();
    const heldMade = await recordingStage.made(context);
    expect(standingMade.kind).toBe("player");
    expect(heldMade.kind).toBe("document");
    if (heldMade.kind !== "document") throw new Error("no Recording upload blocks");
    expect(heldMade.blocks.find((block) => block.type === "uploads")).toMatchObject({ items: [{ line: "Ana Ruiz's consent was withdrawn on 16 November. Add their consent again, then add the new recording here.", action: "replace" }] });
    const set = await readStudioArtifact(w.db, { ...w.address, artifactId: "recording-set" });
    if (!set) throw new Error("missing recording set");
    const input = { ...projection("voice"), made: heldMade };
    const held = (await w.hold(input, { artifactId: "recording-set", revision: set.revision.revision, digest: set.revision.digest })).view;
    expect(held.made).toMatchObject({ kind: "document", blocks: [{ type: "read", text: line }, { type: "uploads" }] });
    expect(JSON.stringify(held.made)).not.toContain("Who is heard");
    const member = (await w.hold({ ...input, viewer: { kind: "member", role: "delegate" } }, { artifactId: "recording-set", revision: set.revision.revision, digest: set.revision.digest })).view;
    expect(JSON.stringify(member)).not.toContain("Ana Ruiz");
    const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
    const page = await readStudioStageView(w.rt, w.address, w.person, "voice", options);
    const call = await readStudioStageCallView(w.rt, w.address, w.person, "voice", options);
    expect(page.viewDigest).toBe(call.viewDigest);
    expect(page.made).toMatchObject({ kind: "document", blocks: [{ type: "read", text: line }, { type: "uploads" }] });
    expect(JSON.stringify(page.made)).toContain("Ana Ruiz's consent was withdrawn on 16 November.");
  } finally { await w.close(); }
}, 60_000);

test("picture stages retain their existing projection", async () => {
  const w = await audioRecordingFixture({ picture: true });
  try {
    const view = { ...projection("cut"), versions: [] };
    const state = await loadStudioBindingState(w.db, w.address);
    const held = await prepareStudioStageDocumentHold(w.rt, w.address, view, studioStageBindingOf([], []), state, "");
    expect(held.view).toEqual(view);
  } finally { await w.close(); }
}, 60_000);
