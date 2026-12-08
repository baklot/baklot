import { describe, expect, test } from "bun:test";
import { stageRoutes } from "../../../../apps/studio/server/routes/stages.ts";
import { signIn, withServer } from "../../../../apps/studio/test/agent-support.ts";
import { loopbackRequest, testDeps } from "../../../../apps/studio/test/support.ts";
import { hostedProductionPath, type Json, type Production } from "../../src/hosted/production-state.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { assertStudioConsentFence, prepareStudioDecisionConsent, STUDIO_RECORDING_HELD_LINE } from "../../src/hosted/studio/audio/consent-fence.ts";
import { studioArtifactRevisionPath, studioDigest, studioHeadPath } from "../../src/hosted/studio/contract.ts";
import { readStudioLayerArtifact, studioLayerArtifactRevisionPath, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageNotesHead, recordStageCall, stageCallFence, stageViewDigest, studioStageAudioSourcesDigest, studioStageBindingOf, studioStageDecisionSubject, type StudioStageCallView } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { AUDIO_CLOCK, AUDIO_NOW, audioRecordingFixture } from "./fixtures/audio-recording.ts";
import { inheritedRecordingPlan } from "./fixtures/audio-plan-lineage.ts";
import type { AudioWorld } from "./fixtures/audio-world.ts";

const projectLayer = { kind: "project" as const, projectId: "own" };
const at = new Date(AUDIO_NOW).toISOString();
const otherCast = { schemaVersion: 1, members: [{ role: "known_person", id: "other", name: "Other Guest", personId: "other-person", rightsRequired: { likeness: false, voice: true } }] };

/** The People stage's call view as the stage page reads it: an ordinary Accept, with no review copy. */
async function peopleView(w: AudioWorld): Promise<StudioStageCallView> {
 const { binding, source } = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId.people);
 const [calls, notes] = await Promise.all([readStageCallsHead(w.db, w.address, "people"), readStageNotesHead(w.db, w.address, "people")]);
 return {
  stageId: "people", decisionStage: false, waiting: true, version: null, binding,
  viewDigest: studioDigest({ stageId: "people", binding }), fence: stageCallFence(binding, calls, notes, source),
 };
}

describe("an ordinary People acceptance on a merged stage", () => {
 test("is accepted before any recording exists", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   // A project cast member the production inherits: the effective cast merges it with the production's own cast.
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "A project cast member.",
   }], { clock: AUDIO_CLOCK });
   // The fixture's run has no units, so a production view cannot be evaluated with its head in place. As audio-decision-consent does, drop the head after setup.
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   await recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view });
   expect((await readStageCalls(w.db, w.address, "people")).map((call) => call.call)).toEqual(["accept"]);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.sources?.map((source) => source.layer.kind)).toEqual(["project", "production"]);
  } finally { await w.close(); }
 });

 test("the People stage accepts the merged cast through POST calls", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   const brief = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
   if (!brief || !brief.content || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("brief missing");
   await writeStudioArtifact(w.db, {
    lineage: { from: "human_input" }, ...w.address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision,
    content: { ...brief.content, form: "podcast", story: "factual essay", container: "episode" }, author: w.person, origin: "human_edit", summary: "Audio brief",
   }, { clock: AUDIO_CLOCK });
   await ensureStudioTitle(w.db, w.address, "Recorded conversation");
   const path = hostedProductionPath(w.address.accountId, w.address.productionId);
   const production = await w.db.get<Production>(path);
   if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("production missing");
   await w.db.transaction(async (tx) => {
    tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
    tx.set(path, { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
   });
   const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
   const session = await signIn(deps, w.address.accountId);
   await withServer(deps, [stageRoutes(w.rt)], async (port) => {
    const base = `/api/studio/productions/${w.address.productionId}/stages/people`;
    const shown = await loopbackRequest(port, { method: "GET", path: base, headers: { cookie: session.cookie } });
    expect(shown.status).toBe(200);
    const page = JSON.parse(shown.body) as { viewDigest: string };
    const body = Buffer.from(JSON.stringify({ viewDigest: page.viewDigest, call: "accept" }));
    const result = await loopbackRequest(port, {
     method: "POST", path: `${base}/calls`, headers: {
      cookie: session.cookie, origin: deps.config.publicOrigin, "x-csrf-token": session.csrf,
      "content-type": "application/json", "content-length": String(body.length),
     }, body
    });
    expect({ status: result.status, body: result.body }).toMatchObject({ status: 200 });
    expect((await readStageCalls(w.db, w.address, "people")).map((call) => call.call)).toEqual(["accept"]);
   });
  } finally { await w.close(); }
 });

 test("POST rejects an old People view after the project cast changes and returns", async () => {
  const w = await audioRecordingFixture({ locked: false });
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   const brief = await readStudioArtifact(w.db, { ...w.address, artifactId: "brief" });
   if (!brief || !brief.content || typeof brief.content !== "object" || Array.isArray(brief.content)) throw new Error("brief missing");
   await writeStudioArtifact(w.db, {
    lineage: { from: "human_input" }, ...w.address, artifactId: "brief", type: "brief", baseRevision: brief.revision.revision,
    content: { ...brief.content, form: "podcast", story: "factual essay", container: "episode" }, author: w.person, origin: "human_edit", summary: "Audio brief",
   }, { clock: AUDIO_CLOCK });
   await ensureStudioTitle(w.db, w.address, "Recorded conversation");
   const path = hostedProductionPath(w.address.accountId, w.address.productionId);
   const production = await w.db.get<Production>(path);
   if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("production missing");
   await w.db.transaction(async (tx) => {
    tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
    tx.set(path, { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
   });
   const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
   const session = await signIn(deps, w.address.accountId);
   await withServer(deps, [stageRoutes(w.rt)], async (port) => {
    const base = `/api/studio/productions/${w.address.productionId}/stages/people`;
    const shown = await loopbackRequest(port, { method: "GET", path: base, headers: { cookie: session.cookie } });
    expect(shown.status).toBe(200);
    const page = JSON.parse(shown.body) as { viewDigest: string };
    const before = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId.people);
    for (const [baseRevision, content] of [[1, { ...otherCast, members: [{ ...otherCast.members[0]!, name: "Temporary" }] }], [2, otherCast]] as const) {
     const previous = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast", baseRevision);
     if (!previous) throw new Error("project cast revision missing");
     await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
      lineage: { from: "sources", refs: [{ artifactId: "cast", revision: baseRevision, digest: previous.revision.digest }] },
      layer: projectLayer, artifactId: "cast", type: "cast", baseRevision, content: content as Json,
      author: w.person, origin: "human_edit", summary: "Revise project cast",
     }], { clock: AUDIO_CLOCK });
    }
    const after = await readStageBinding(w.db, w.address, loadStudioStageRegistry().byId.people);
    expect(after.binding).toEqual(before.binding);
    const beforeJournal = await readStudioActJournal(w.db, w.address);
    const beforeHead = await w.db.get(studioHeadPath(w.address.accountId, w.address.productionId));
    expect(beforeJournal).toBeNull();
    expect(beforeHead).toBeNull();
    const post = async (viewDigest: string) => {
     const body = Buffer.from(JSON.stringify({ viewDigest, call: "accept" }));
     return loopbackRequest(port, {
      method: "POST", path: `${base}/calls`, headers: {
       cookie: session.cookie, origin: deps.config.publicOrigin, "x-csrf-token": session.csrf,
       "content-type": "application/json", "content-length": String(body.length),
      }, body,
     });
    };
    const stale = await post(page.viewDigest);
    expect({ status: stale.status, ...JSON.parse(stale.body) }).toMatchObject({ status: 409, error: "view_changed" });
    expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
    expect(await readStageCallsHead(w.db, w.address, "people")).toBeNull();
    expect(await readStudioActJournal(w.db, w.address)).toEqual(beforeJournal);
    expect(await w.db.get(studioHeadPath(w.address.accountId, w.address.productionId))).toEqual(beforeHead);
    const reloaded = await loopbackRequest(port, { method: "GET", path: base, headers: { cookie: session.cookie } });
    expect(reloaded.status).toBe(200);
    const fresh = JSON.parse(reloaded.body) as { viewDigest: string };
    expect(fresh.viewDigest).not.toBe(page.viewDigest);
    const project = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
    const source = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
    if (!project || !source) throw new Error("copy subjects missing");
    const copy = { productionId: w.address.productionId, artifactId: "cast", revision: source.revision.revision, digest: source.revision.digest };
    await w.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", project.revision.revision), {
     ...project.revision, origin: "change_request", proposalId: "share-test",
     inputs: [...(project.revision.inputs ?? []), { artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
    }));
    const changedCopy = await post(fresh.viewDigest);
    expect({ status: changedCopy.status, ...JSON.parse(changedCopy.body) }).toMatchObject({ status: 409, error: "view_changed" });
    expect(await readStageCallsHead(w.db, w.address, "people")).toBeNull();
    expect(await readStudioActJournal(w.db, w.address)).toEqual(beforeJournal);
    expect(await w.db.get(studioHeadPath(w.address.accountId, w.address.productionId))).toBeNull();
    const copyReloaded = await loopbackRequest(port, { method: "GET", path: base, headers: { cookie: session.cookie } });
    expect(copyReloaded.status).toBe(200);
    const current = JSON.parse(copyReloaded.body) as { viewDigest: string };
    expect(current.viewDigest).not.toBe(fresh.viewDigest);
    expect((await post(current.viewDigest)).status).toBe(200);
    expect((await readStageCalls(w.db, w.address, "people")).map((call) => call.call)).toEqual(["accept"]);
   });
  } finally { await w.close(); }
 });

 test("picture People keeps the original view digest", async () => {
  const w = await audioRecordingFixture({ locked: false, picture: true });
  try {
   await ensureStudioTitle(w.db, w.address, "A picture production");
   const path = hostedProductionPath(w.address.accountId, w.address.productionId);
   const production = await w.db.get<Production>(path);
   if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("production missing");
   await w.db.transaction(async (tx) => {
    tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
    tx.set(path, { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
   });
   const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
   const page = await readStudioStageView(w.rt, w.address, w.person, "people", options);
   const view = await readStudioStageCallView(w.rt, w.address, w.person, "people", options);
   expect(view.viewDigest).toBe(stageViewDigest({
    binding: view.binding, status: page.status, notes: [], current: null,
    decisionViewDigest: view.decisionViewDigest ?? null, starts: view.startsDigest ?? null,
   }));
   expect(page.viewDigest).toBe(view.viewDigest);
  } finally { await w.close(); }
 });

 test("stays held when a layer source cites a withdrawn take", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await inheritedRecordingPlan(w);
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   await w.withdraw("ana-ruiz");
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   const fence = await prepareStudioDecisionConsent(w.rt, w.address, subject);
   await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at, fence))).rejects.toMatchObject({
    name: "StudioConsentHeld", reason: "rights_withdrawn",
   });
   await expect(recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({
    code: "not_ready", line: STUDIO_RECORDING_HELD_LINE,
   });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });

 test("the subject keeps the layer revisions used to build the call view", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: 1,
    content: { ...otherCast, members: [{ ...otherCast.members[0]!, name: "Another name" }] },
    author: w.person, origin: "human_edit", summary: "Later project edit",
   }], { clock: AUDIO_CLOCK });
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.sources?.find((source) => source.layer.kind === "project")?.revision).toBe(1);
  } finally { await w.close(); }
 });

 test("an incomplete copied source holds the People call", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   const shared = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
   if (!shared) throw new Error("project cast missing");
   const copy = { productionId: w.address.productionId, artifactId: "cast", revision: 999, digest: studioDigest("missing copy") };
   await w.db.transaction(async (tx) => tx.set(studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 1), {
    ...shared.revision, origin: "change_request", proposalId: "share-test",
    inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy,
   }));
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.sources?.find((source) => source.layer.kind === "project")?.complete).toBe(false);
   await expect(recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view }))
    .rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });

 test("a changed copy chain cannot replace the chain captured for the decision", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   const original = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast" });
   if (!original || original.revision.parentRevision === null) throw new Error("production cast history missing");
   const previous = await readStudioArtifact(w.db, { ...w.address, artifactId: "cast", revision: original.revision.parentRevision });
   if (!previous) throw new Error("prior production cast missing");
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   const shared = await readStudioLayerArtifact(w.db, w.address.accountId, projectLayer, "cast");
   if (!shared) throw new Error("project cast missing");
   const source = (revision: number, digest: string) => ({ productionId: w.address.productionId, artifactId: "cast", revision, digest });
   const copy = source(original.revision.revision, original.revision.digest);
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 1);
   const record = { ...shared.revision, origin: "change_request", proposalId: "share-test", inputs: [{ artifactId: copy.artifactId, revision: copy.revision, digest: copy.digest }], copiedFrom: copy };
   await w.db.transaction(async (tx) => {
    tx.set(path, record);
    tx.delete(studioHeadPath(w.address.accountId, w.address.productionId));
   });
   const view = await peopleView(w);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.sources?.find((item) => item.layer.kind === "project")?.copies).toEqual([copy]);
   const fence = await prepareStudioDecisionConsent(w.rt, w.address, subject);
   const replacement = source(previous.revision.revision, previous.revision.digest);
   await w.db.transaction(async (tx) => tx.set(path, { ...record, inputs: [{ artifactId: replacement.artifactId, revision: replacement.revision, digest: replacement.digest }], copiedFrom: replacement }));
   await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at, fence)))
    .rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_missing" });
  } finally { await w.close(); }
 });

 test("a project source with a tampered stored digest holds", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await writeStudioLayerArtifacts(w.db, w.address.accountId, [{
    lineage: { from: "human_input" }, layer: projectLayer, artifactId: "cast", type: "cast", baseRevision: null, content: otherCast,
    author: w.person, origin: "human_edit", summary: "Project cast",
   }], { clock: AUDIO_CLOCK });
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const view = await peopleView(w);
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   const fence = await prepareStudioDecisionConsent(w.rt, w.address, subject);
   const path = studioLayerArtifactRevisionPath(w.address.accountId, projectLayer, "cast", 1);
   const shared = await w.db.get<Record<string, unknown>>(path);
   if (!shared) throw new Error("project cast missing");
   await w.db.transaction(async (tx) => tx.set(path, { ...shared, digest: studioDigest("tampered project digest") }));
   await expect(w.db.transaction((tx) => assertStudioConsentFence(tx, w.address, at, fence)))
    .rejects.toMatchObject({ name: "StudioConsentHeld", reason: "rights_missing" });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });

 test("a primary without source rows is checked against its stored production digest", async () => {
  const w: AudioWorld = await audioRecordingFixture();
  try {
   await w.db.transaction(async (tx) => tx.delete(studioHeadPath(w.address.accountId, w.address.productionId)));
   const original = await peopleView(w);
   const primary = { artifactId: "recording-set", revision: 1, digest: studioDigest("wrong production digest") };
   const path = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, primary.artifactId, primary.revision);
   await w.db.transaction(async (tx) => tx.set(path, {
    ...primary, digest: studioDigest("actual production digest"), type: "recording-set", parentRevision: null, baseDigest: null,
    schemaVersion: null, createdAt: at, author: w.person, origin: "human_edit", summary: "Unindexed recording set", inputs: [],
   }));
   const binding = studioStageBindingOf([primary], []);
   expect(await studioStageAudioSourcesDigest(w.rt, w.address, binding, primary.artifactId)).toBeNull();
   const [calls, notes] = await Promise.all([readStageCallsHead(w.db, w.address, "voice"), readStageNotesHead(w.db, w.address, "voice")]);
   const view = { ...original, stageId: "voice" as const, binding, viewDigest: studioDigest({ stageId: "voice", binding }), fence: stageCallFence(binding, calls, notes, original.fence.source) };
   const subject = await studioStageDecisionSubject(w.rt, w.address, view);
   expect(subject.refs).toEqual([primary]);
   expect(await w.db.get(path)).not.toBeNull();
   await expect(recordStageCall(w.rt, w.address, { person: w.person, call: "accept", clientViewDigest: view.viewDigest, view }))
    .rejects.toMatchObject({ code: "not_ready", line: STUDIO_RECORDING_HELD_LINE });
   expect(await readStageCalls(w.db, w.address, "people")).toEqual([]);
  } finally { await w.close(); }
 });
});
