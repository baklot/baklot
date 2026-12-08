import { expect, test } from "bun:test";
import { studioRecordingsThrough } from "../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioArtifactRevisionPath, studioDigest, studioHeadPath, studioProductionScope, type StudioControllerHead } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioRun } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { publishJsonValue } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { recompileStudioPlan, startStudioIntent } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { studioRightsPath } from "../../../packages/pipeline/src/hosted/studio/rights-ledger.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { addStudioRecording } from "../../../packages/pipeline/src/hosted/studio/audio/recordings.ts";
import { STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { inviteToStudioProduction } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { studioStageNotePath, studioStageNotesHeadPath } from "../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { audioRecordingFixture, AUDIO_CLOCK } from "../../../packages/pipeline/test/studio/fixtures/audio-recording.ts";
import { studioReviewRoutes } from "../server/routes/review.ts";
import { signIn, withServer } from "./agent-support.ts";
import { loopbackRequest, testDeps } from "./support.ts";

const NOTE = "Private note copied from recording";
const SUMMARY = "Private recording-derived revision summary";

test.each([
 ["notes-calls", "owner", NOTE], ["notes-calls", "delegate", NOTE],
 ["history", "owner", SUMMARY], ["history", "delegate", SUMMARY],
] as const)("%s refuses a withdrawn recording after the %s stage read", async (page, viewer, secret) => {
 const w = await audioRecordingFixture({ locked: false });
 try {
  const headPath = studioHeadPath(w.address.accountId, w.address.productionId);
  const production = await w.db.get<Production>(hostedProductionPath(w.address.accountId, w.address.productionId));
  if (!production || !production.state || typeof production.state !== "object" || Array.isArray(production.state)) throw new Error("audio production missing");
  await w.db.transaction(async (tx) => {
   tx.set(studioTitlePath(w.address.accountId, w.address.productionId), { format: STUDIO_TITLE_FORMAT, title: "A recorded conversation" });
   tx.delete(headPath);
   tx.set(hostedProductionPath(w.address.accountId, w.address.productionId), { ...production, state: { ...production.state as Record<string, Json>, engine: null } });
  });
  const compiled = await recompileStudioPlan(w.db, w.address, { clock: AUDIO_CLOCK });
  if (!compiled.pointer || compiled.failures.length) throw new Error(JSON.stringify(compiled.failures));
  await startStudioIntent(w.db, w.address, { clock: AUDIO_CLOCK });
  const started = await w.db.get<StudioControllerHead>(headPath);
  if (!started) throw new Error("audio head missing");
  const run = await loadStudioRun(w.db, w.address, started);
  const locked = { ...run, run: { ...run.run, stations: run.run.stations.map((station) => station.slug === "intent" ? { ...station, status: "locked" } : station) } };
  const runRef = await publishJsonValue(w.db, studioProductionScope(w.address.accountId, w.address.productionId), "studio-run", locked as unknown as Json);
  await w.db.transaction(async (tx) => tx.set(headPath, { ...started, runRef }));
  await w.grant();
  const added = await addStudioRecording(w.rt, w.address, w.input);
  const recording = { artifactId: added.artifactId, revision: added.revision, digest: `sha256:${w.input.hex}` };
  const transcript = { schemaVersion: 1 as const, recordingId: "interview", recording, words: [{ text: "Private words", startMs: 0, endMs: 20 }], text: "Private words" };
  const written = await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [recording] }, ...w.address, artifactId: "transcript/interview/1", type: "transcript", baseRevision: null, content: transcript, author: { kind: "system", component: "studio.transcribe" }, origin: "transform", summary: "Transcribed.", inputs: [recording], inputDigest: recording.digest }, { clock: AUDIO_CLOCK });
  const script = await readStudioArtifact(w.db, { ...w.address, artifactId: "script" });
  if (script === null || script.content === null || typeof script.content !== "object" || Array.isArray(script.content) || !Array.isArray(script.content["scenes"])) throw new Error("script missing");
  const content = { ...script.content, scenes: script.content["scenes"].map((scene) => {
   if (scene === null || typeof scene !== "object" || Array.isArray(scene)) throw new Error("scene missing");
   return { ...scene, heading: "Private recording-derived heading" };
  }) };
  const scriptRevision = await writeStudioArtifact(w.db, { lineage: { from: "sources", refs: [{ artifactId: written.artifactId, revision: written.revision, digest: written.digest }] }, ...w.address, artifactId: "script", type: "script", baseRevision: script.pointer.revision, content, author: w.person, origin: "human_edit", summary: SUMMARY, inputs: [{ artifactId: written.artifactId, revision: written.revision, digest: written.digest }], inputDigest: written.digest }, { clock: AUDIO_CLOCK });
  const options = { hasPasskey: false, timeZone: "UTC", reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] } };
  const call = await readStudioStageCallView(w.rt, w.address, w.person, "shot-plan", options);
  await w.db.transaction(async (tx) => {
   tx.create(studioStageNotePath(w.address, "shot-plan", "note_recording"), {
    schemaVersion: 1, id: "note_recording", productionId: w.address.productionId, stageId: "shot-plan",
    madeOn: { version: call.version, bindingDigest: call.binding.digest }, author: w.person,
    anchor: { kind: "line", artifactId: "script", revision: scriptRevision.revision, path: "/scenes/0/heading", range: { from: 0, to: 7 } },
    body: NOTE, createdAt: new Date(AUDIO_CLOCK()).toISOString(),
   });
   tx.set(studioStageNotesHeadPath(w.address, "shot-plan"), {
    format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: w.address.productionId, stageId: "shot-plan",
    notes: [{ id: "note_recording", answer: false, withdrawal: false }],
   });
  });
  const deps = testDeps({ db: w.db, clock: { now: AUDIO_CLOCK } });
  const owner = await signIn(deps, w.address.accountId);
  const delegate = await signIn(deps, "audio_delegate");
  await inviteToStudioProduction(w.rt, w.address, { owner: w.person, email: "audio_delegate@example.test", role: "delegate", mintAccount: async () => "audio_delegate" });
  const cookie = viewer === "owner" ? owner.cookie : delegate.cookie;
  const get = (port: number) => loopbackRequest(port, { method: "GET", path: `/api/studio/productions/${w.address.productionId}/${page}`, headers: { cookie } });
  const before = await withServer(deps, [studioReviewRoutes(w.rt)], get);
  expect(before.status).toBe(200);
  expect(before.body).toContain(secret);

  const grantPath = studioRightsPath(w.address.accountId, { kind: "project", projectId: "own" }, "grant-person-a");
  const scriptPath = studioArtifactRevisionPath(w.address.accountId, w.address.productionId, "script", scriptRevision.revision);
  let withdrawn = false, protectedHistoryPrepared = false;
  const db: StateDatabase = {
   get: w.db.get.bind(w.db), listActions: w.db.listActions.bind(w.db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let grant = false, scriptRead = false, account = false;
    const result = await w.db.transaction((tx) => body({
     async get<V>(path: string): Promise<V | null> {
      if (path === grantPath) grant = true;
      if (path === scriptPath) scriptRead = true;
      if (path === `studioAccounts/${w.address.accountId}`) account = true;
      return tx.get<V>(path);
     },
     create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
    }));
    const heldResult = typeof result === "object" && result !== null && "bound" in result && result.bound === true && "history" in result;
    const protectedHistory = heldResult && Array.isArray(result.history)
     && result.history.length >= scriptRevision.revision && result.history[scriptRevision.revision - 1] === true;
    if (grant && scriptRead && protectedHistory) protectedHistoryPrepared = true;
    const targetRead = page === "notes-calls" || (viewer === "owner" ? protectedHistory : protectedHistoryPrepared);
    if (!withdrawn && targetRead && grant && scriptRead && (viewer === "owner" ? heldResult : result === undefined && account)) {
     withdrawn = true;
     await w.withdraw();
    }
    return result;
   },
  };
  studioRecordingsThrough(db, w.db);
  const raced = await withServer(deps, [studioReviewRoutes({ ...w.rt, db })], get);
  expect(withdrawn).toBe(true);
  expect(raced.body).not.toContain(secret);
  expect(raced.body).not.toContain("Private recording-derived heading");
  expect(raced.status).toBe(409);
  expect(JSON.parse(raced.body)).toEqual({ error: "view_changed" });
 } finally { await w.close(); }
});
