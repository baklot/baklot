import { describe, expect, test } from "bun:test";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, ProductionRepository, type Json, type Production } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { INTENT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, readStudioProductionView, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import {
 answerStageNote,
 assertStageNotesCanAccept,
 noteStates,
 openNoteBodies,
 pinStageNote,
 readStageBinding,
 readStageCalls,
 readStageCallsHead,
 readStageNotes,
 readStageNotesHead,
 readStageNoteSends,
 recordStageCall,
 stageCallFence,
 stageCallState,
 stageViewDigest,
 studioStageCallPath,
 studioStageCallsHeadPath,
 studioStageNoteAnswerPath,
 studioStageNotePath,
 studioStageNotesHeadPath,
 studioStageNoteWithdrawalPath,
 withdrawStageNote,
 type StudioStageCallView,
} from "../../src/hosted/studio/stage-calls.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";
import { ADDRESS, OWNER, STRANGER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

async function briefView(db: MemoryStateDatabase): Promise<StudioStageCallView> {
 const stage = loadStudioStageRegistry().byId.brief;
 const { binding, source } = await readStageBinding(db, ADDRESS, stage);
 const callsHead = await readStageCallsHead(db, ADDRESS, stage.id);
 const notesHead = await readStageNotesHead(db, ADDRESS, stage.id);
 const calls = await readStageCalls(db, ADDRESS, stage.id, callsHead);
 const records = await readStageNotes(db, ADDRESS, stage.id, notesHead);
 const notes = noteStates(records, await readStageNoteSends(db, ADDRESS, stage.id, calls));
 const current = stageCallState(calls, binding.digest);
 const status = current === null ? { stamp: "waiting_human", word: "Waiting for you" } : current.call === "accept" ? { stamp: "passed", word: "Accepted" } : { stamp: "held", word: "Sent back" };
 return {
  stageId: stage.id,
  decisionStage: false,
  waiting: current === null,
  version: binding.artifacts.find((item) => item.artifactId === "brief")?.revision ?? null,
  binding,
  viewDigest: stageViewDigest({ binding, status, notes, current }),
  fence: stageCallFence(binding, callsHead, notesHead, source),
 };
}

function validDocument(content: Json | null): Record<string, Json> {
 if (content === null || typeof content !== "object" || Array.isArray(content)) throw new Error("brief content missing");
 return content;
}
describe("ordinary stage calls and immutable notes", () => {
 test("an open note holds acceptance until its author withdraws it, and no gate or review decision changes", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null);
  const reviewBefore = await loadStudioReviewState(db, ADDRESS);
  const engineBefore = await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE);
  const first = await briefView(db);
  const { noteId } = await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: first.viewDigest, view: first, body: "Clarify the audience." });
  const stored = await db.get(studioStageNotePath(ADDRESS, "brief", noteId));
  const noted = await briefView(db);
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: noted.viewDigest, view: noted })).rejects.toMatchObject({ code: "notes_open" });
  await expect(withdrawStageNote(rt, ADDRESS, { person: STRANGER, stageId: "brief", noteId })).rejects.toMatchObject({ code: "not_author" });
  await withdrawStageNote(rt, ADDRESS, { person: OWNER, stageId: "brief", noteId });
  expect(await db.get(studioStageNotePath(ADDRESS, "brief", noteId))).toEqual(stored);
  const withdrawn = await briefView(db);
  const { callId } = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: withdrawn.viewDigest, view: withdrawn });
  expect(await db.get(studioStageCallPath(ADDRESS, "brief", callId))).toMatchObject({ call: "accept", noteIds: [] });
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(reviewBefore);
  const engineAfter = await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE);
  expect(engineAfter.human).toEqual(engineBefore.human);
  expect(engineAfter.evaluation?.graph).toEqual(engineBefore.evaluation?.graph);
 });

 test("unanswered notes on an earlier version still hold acceptance", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const initial = await briefView(db);
  await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: initial.viewDigest, view: initial, body: "Do not lose this change." });
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A new version" }, author: OWNER, origin: "human_edit", summary: "Revise the brief" }, { clock });
  const updated = await briefView(db);
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: updated.viewDigest, view: updated })).rejects.toMatchObject({ code: "notes_open" });
 });

 test("a new bound revision makes the earlier acceptance noncurrent", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null);
  const initial = await briefView(db);
  await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: initial.viewDigest, view: initial });
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A revised brief" }, author: OWNER, origin: "human_edit", summary: "Revise the brief" }, { clock });
  const current = await briefView(db);
  const calls = await readStageCalls(db, ADDRESS, "brief");
  expect(calls).toHaveLength(1);
  expect(stageCallState(calls, initial.binding.digest)?.call).toBe("accept");
  expect(current.binding.digest).not.toBe(initial.binding.digest);
  expect(stageCallState(calls, current.binding.digest)).toBeNull();
 });

 test("send back requires a note and names open notes without editing them", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null);
  const initial = await briefView(db);
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: initial.viewDigest, view: initial })).rejects.toMatchObject({ code: "note_required" });
  const { noteId } = await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: initial.viewDigest, view: initial, body: "Narrow the subject." });
  const path = studioStageNotePath(ADDRESS, "brief", noteId);
  const before = await db.get(path); const view = await briefView(db);
  const result = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view });
  expect(await db.get(studioStageCallPath(ADDRESS, "brief", result.callId))).toMatchObject({ call: "send_back", noteIds: [noteId] });
  expect(await db.get(path)).toEqual(before);
  const states = noteStates(await readStageNotes(db, ADDRESS, "brief"), await readStageNoteSends(db, ADDRESS, "brief"));
  expect(states[0]?.state).toBe("sent");
  expect(() => assertStageNotesCanAccept(states)).toThrow();
  await answerStageNote(rt, ADDRESS, { stageId: "brief", noteId, author: OWNER, body: "The subject is narrower in version two.", version: 2 });
  const answered = noteStates(await readStageNotes(db, ADDRESS, "brief"), await readStageNoteSends(db, ADDRESS, "brief"));
  expect(answered[0]?.state).toBe("answered");
  expect(() => assertStageNotesCanAccept(answered)).not.toThrow();
 });

 test("two calls against one view cannot both commit", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null);
  const view = await briefView(db);
  const results = await Promise.allSettled([
   recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view }),
   recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view }),
  ]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((result) => result.status === "rejected");
  expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({ code: "view_changed" });
  expect((await readStageCalls(db, ADDRESS, "brief"))).toHaveLength(1);
 });

 test("a newly pinned note invalidates a concurrent acceptance view", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const view = await briefView(db);
  await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Clarify the scope." });
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "view_changed" });
  expect(await readStageCalls(db, ADDRESS, "brief")).toHaveLength(0);
 });

 test("a blank note is refused without creating an index or a record", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const view = await briefView(db);
  await expect(pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "" })).rejects.toMatchObject({ code: "invalid_body" });
  expect(await readStageNotesHead(db, ADDRESS, "brief")).toBeNull();
 });

 test("an artifact changed after the view was read refuses the write", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const view = await briefView(db);
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A changed view" }, author: OWNER, origin: "human_edit", summary: "Change the brief" }, { clock });
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "view_changed" });
  expect(await readStageCalls(db, ADDRESS, "brief")).toHaveLength(0);
 });

 test("an evidence-only stage binds live gate evidence and changes when new evidence arrives", async () => {
  const db = await startedProduction();
  const release = gateReleaseFor(ADDRESS.productionId);
  await startStudioIntent(db, ADDRESS, { clock });
  const recordEvidence = async (gate: "plan" | "board", authority: "instrument" | "agent") => {
   const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate, authority }, { release, clock, maxClockSkewMs: 1000 });
   const repo = new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 });
   const lease = await repo.claim(ADDRESS.productionId, enqueued.action.id, enqueued.production.revision, "runner", `claim-${enqueued.action.id}`, 60_000);
   if (lease === null) throw new Error("gate action could not be claimed");
   const evidenceId = `ev-${enqueued.action.id}`;
   const detail = authority === "agent"
    ? { actor: { kind: "agent" as const, clientId: "fixture-agent", onBehalfOf: ADDRESS.accountId } }
    : { checks: [{ instrument: gate === "board" ? "board-index" : "plan-preflight", check: "run", result: "pass" as const, reasons: [] }] };
   await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: enqueued.production.revision, outcome: { result: "pass", evidenceId, instrumentAvailable: true, detail: "fixture", ...detail } }, { clock, maxClockSkewMs: 1000 });
   return evidenceId;
  };
  await recordEvidence("plan", "instrument");
  const registry = loadStudioStageRegistry();
  const beforeRead = await readStageBinding(db, ADDRESS, registry.byId["script-review"], release);
  const agentEvidenceId = await recordEvidence("plan", "agent");
  const afterRead = await readStageBinding(db, ADDRESS, registry.byId["script-review"], release);
  expect(afterRead.binding.evidence.some((item) => item.id.startsWith(`${agentEvidenceId}/agent/`))).toBe(true);
  expect(afterRead.binding.digest).not.toBe(beforeRead.binding.digest);
  const references = await readStageBinding(db, ADDRESS, registry.byId.references, release);
  expect(references.binding.evidence.some((item) => item.id.startsWith(`${agentEvidenceId}/`))).toBe(false);
  const stage = registry.byId.storyboard;
  const before = await readStageBinding(db, ADDRESS, stage, release);
  const evidenceId = await recordEvidence("board", "instrument");
  const after = await readStageBinding(db, ADDRESS, stage, release);
  expect(before.binding.artifacts).toEqual([]);
  expect(after.binding.evidence.some((item) => item.id.startsWith(`${evidenceId}/board-index/`))).toBe(true);
  expect(after.binding.digest).not.toBe(before.binding.digest);
  expect(after.source.controller).not.toBe(before.source.controller);
 });

 test("a claimed named agent outcome cannot be taken by another stage's selector", async () => {
  const db = await startedProduction(); const release = gateReleaseFor(ADDRESS.productionId);
  await startStudioIntent(db, ADDRESS, { clock });
  const gate = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "agent" }, { release, clock, maxClockSkewMs: 1000 });
  const repo = new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 });
  const lease = await repo.claim(ADDRESS.productionId, gate.action.id, gate.production.revision, "runner", "claim-source", 60_000);
  if (lease === null) throw new Error("gate action could not be claimed");
  const evidenceId = `ev-${gate.action.id}`;
  await finishStudioGateAction(db, ADDRESS, { lease, expectedRevision: gate.production.revision, outcome: { result: "pass", evidenceId, instrumentAvailable: true, detail: "fixture", actor: { kind: "agent", clientId: "source-agent", onBehalfOf: ADDRESS.accountId }, checks: [{ instrument: "source-capture-citation-assessment", check: "sources", result: "pass", reasons: [] }] } }, { clock, maxClockSkewMs: 1000 });
  const registry = loadStudioStageRegistry();
  const references = await readStageBinding(db, ADDRESS, registry.byId.references, release);
  const script = await readStageBinding(db, ADDRESS, registry.byId["script-review"], release);
  expect(references.binding.evidence.some((item) => item.id.startsWith(`${evidenceId}/source-capture-citation-assessment/`))).toBe(true);
  expect(script.binding.evidence.some((item) => item.id.startsWith(`${evidenceId}/`))).toBe(false);
 });

 test("decision stages cannot receive an ordinary call", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const initial = await briefView(db);
  const view = { ...initial, stageId: "storyboard" as const, decisionStage: true };
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "passkey_required" });
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view: { ...view, decisionStage: false } })).rejects.toThrow("stage decision status disagrees with the registry");
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: initial.viewDigest, view: { ...initial, decisionStage: true } })).rejects.toThrow("stage decision status disagrees with the registry");
  expect(await readStageCalls(db, ADDRESS, "storyboard")).toHaveLength(0);
 });

 test("decision sends are read from actual reject records, not stage calls", async () => {
  const db = await startedProduction();
  const production = await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
  if (production === null) throw new Error("starter production missing");
  const digest = studioDigest("reviewed material");
  const binding = { artifactDigest: digest, inputDigest: digest, rubricDigest: digest, configDigest: digest, controlDigest: digest, implementationDigest: digest };
  const version = await openStudioReviewVersion(db, ADDRESS, { stage: "board", subject: { kind: "production" }, binding, eligibleReviewersByRole: { owner: [OWNER] }, viewingDigests: [], workingDocumentsShown: [], openedAtProductionRevision: production.revision }, { clock });
  const challenge = await prepareStudioDecision(db, ADDRESS, { actor: OWNER, version: version.version, decision: { value: "reject", reason: "Change the board." } }, { clock });
  const decisions = await recordStudioDecision(db, ADDRESS, { actor: OWNER, challengeId: challenge.challengeId, response: {} }, { clock, verifier: { verify: async () => ({ credentialId: "test-credential" }) } });
  expect(await readStageNoteSends(db, ADDRESS, "storyboard")).toEqual([{ kind: "decision", decisionId: decisions[0]!.id, at: decisions[0]!.createdAt }]);
  expect(await readStageCalls(db, ADDRESS, "storyboard")).toEqual([]);
 });

 test("decision rejects mark prior notes sent, while later notes stay open", () => {
  const note = { schemaVersion: 1 as const, id: "note_first", productionId: ADDRESS.productionId, stageId: "brief" as const, madeOn: { version: 1, bindingDigest: `sha256:${"a".repeat(64)}` }, anchor: null, author: OWNER, body: "Change this.", createdAt: "2026-11-15T12:00:00.000Z" };
  const records = [{ note, answer: null, withdrawal: null }, { note: { ...note, id: "note_later", body: "Also change this.", createdAt: "2026-11-15T12:02:00.000Z" }, answer: null, withdrawal: null }];
  const states = noteStates(records, [{ kind: "decision", decisionId: "decision-example", at: "2026-11-15T12:01:00.000Z" }]);
  expect(states.map((item) => item.state)).toEqual(["sent", "open"]);
  expect(openNoteBodies(states)).toEqual(["Also change this."]);
 });

 test("every record and head path is a Firestore document path", () => {
  const paths = [studioStageCallsHeadPath(ADDRESS, "brief"), studioStageCallPath(ADDRESS, "brief", "call_example"), studioStageNotesHeadPath(ADDRESS, "brief"), studioStageNotePath(ADDRESS, "brief", "note_example"), studioStageNoteAnswerPath(ADDRESS, "brief", "note_example"), studioStageNoteWithdrawalPath(ADDRESS, "brief", "note_example")];
  for (const path of paths) expect(path.split("/").length % 2).toBe(0);
 });
});
