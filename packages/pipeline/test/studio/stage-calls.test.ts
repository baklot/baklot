import { describe, expect, test } from "bun:test";
import type { StageCall } from "../../../core/src/studio/stage-call.ts";
import { hostedActionId } from "../../src/hosted/controller.ts";
import type { WorkflowEvidence } from "../../src/hosted/workflow-graph.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";
import { readStudioStudyRequest } from "../../src/hosted/studio/study-request.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { publishJsonValue } from "../../src/hosted/state-values.ts";
import { loadStudioArtifacts, readStudioArtifact, studioArtifactFence, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { INTENT_UNIT, studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioProductionScope, type StudioArtifactIndex, type StudioInstrumentCheck } from "../../src/hosted/studio/contract.ts";
import { enqueueStudioGateAction, finishStudioGateAction, readStudioProductionView, startStudioIntent } from "../../src/hosted/studio/controller.ts";
import { effectiveStudioArtifacts, loadStudioLayers } from "../../src/hosted/studio/effective.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT, STUDIO_STAGE_NOTE_HEAD_FORMAT } from "../../src/hosted/studio/kind.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { prepareStudioActJournal, readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_INSTRUMENTS, type StudioInstrumentEntry } from "../../src/hosted/studio/instruments/index.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { loadStudioReviewState, openStudioReviewVersion, prepareStudioDecision, recordStudioDecision } from "../../src/hosted/studio/review.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioProjects, studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import {
 answerStageNote,
 assertStageNotesCanAccept,
 assertStageBindingSourceCurrent,
 loadStageBindingSource,
 noteStates,
 openNoteBodies,
 pendingPlayerCheckLine,
 pinStageNote,
 readStageBinding,
 readStageCalls,
 readStageCallsHead,
 readStageNotes,
 readStageNotesHead,
 readStageNoteSends,
 recordStageCall,
 stageBindingFrom,
 studioStageBindingForView,
 studioStageBindingOf,
 stageCallFence,
 stageCallState,
 stageViewDigest,
 studioCallExecutorPath,
 studioStageCallPath,
 studioStageCallsHeadPath,
 studioStageNoteAnswerPath,
 studioStageNotePath,
 studioStageNotesHeadPath,
 studioStageNoteWithdrawalPath,
 withdrawStageNote,
 type StudioStageCallView,
 type StudioStageCallsHead,
 type StudioStageNotesHead,
} from "../../src/hosted/studio/stage-calls.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";
import { ADDRESS, OWNER, STRANGER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

async function briefView(db: MemoryStateDatabase, release = STUDIO_GATE_RELEASE()): Promise<StudioStageCallView> {
 const stage = loadStudioStageRegistry().byId.brief;
 const { binding, source } = await readStageBinding(db, ADDRESS, stage, release);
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
  viewDigest: stageViewDigest({ binding, status, notes, current, decisionViewDigest: null }),
  fence: stageCallFence(binding, callsHead, notesHead, source),
 };
}

function validDocument(content: Json | null): Record<string, Json> {
 if (content === null || typeof content !== "object" || Array.isArray(content)) throw new Error("brief content missing");
 return content;
}

function recordingWrites(db: StateDatabase): { readonly db: StateDatabase; readonly writes: { readonly op: "create" | "set" | "delete"; readonly path: string }[] } {
 const writes: { op: "create" | "set" | "delete"; path: string }[] = [];
 const recorded: StateDatabase = {
  get: <T>(path: string) => db.get<T>(path),
  listActions: (accountId, productionId) => db.listActions(accountId, productionId),
  transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
   return db.transaction((tx) => body({
    get: <V>(path: string) => tx.get<V>(path),
    create: <V>(path: string, value: V) => { writes.push({ op: "create", path }); tx.create(path, value); },
    set: <V>(path: string, value: V) => { writes.push({ op: "set", path }); tx.set(path, value); },
    delete: (path: string) => { writes.push({ op: "delete", path }); tx.delete(path); },
   }));
  },
 };
 return { db: recorded, writes };
}
describe("ordinary stage calls and immutable notes", () => {
 test("the exact pending media wake holds only Accept, without writing a call or consuming the wake", async () => {
  const db = await startedProduction();
  await db.transaction(async (tx) => {
   const journal = await prepareStudioActJournal(tx, ADDRESS, clock());
   journal.append({ kind: "media_ready", stageId: "brief", version: 1 });
   journal.write();
  });
  const player = { stageId: "brief", current: 1 } as const;
  const before = await readStudioActJournal(db, ADDRESS);
  const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
  const original = registry["basic-plan-schema"]!;
  expect(await pendingPlayerCheckLine(db, ADDRESS, "brief", player)).toBeUndefined();
  try {
   registry["basic-plan-schema"] = { ...original, stages: { valid: ["brief"] } };
   expect(await pendingPlayerCheckLine(db, ADDRESS, "brief", { ...player, current: 2 })).toBeUndefined();
   expect(await pendingPlayerCheckLine(db, ADDRESS, "brief", { ...player, stageId: "animatic" })).toBeUndefined();
   const line = await pendingPlayerCheckLine(db, ADDRESS, "brief", player);
   if (!line) throw new Error("the current version has a check waiting");
   const view = { ...await briefView(db), acceptNotReadyLine: line };
   const rt = runtimeOver(db, null);
   await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view }))
    .rejects.toMatchObject({ code: "not_ready" });
   expect(await readStageCalls(db, ADDRESS, "brief")).toEqual([]);
   expect(await readStudioActJournal(db, ADDRESS)).toEqual(before);
   await pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: view.viewDigest, view, body: "Change the opening." });
   const noted = { ...await briefView(db), acceptNotReadyLine: line };
   await recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: noted.viewDigest, view: noted });
   expect((await readStageCalls(db, ADDRESS, "brief")).map((call) => call.call)).toEqual(["send_back"]);
  } finally {
   registry["basic-plan-schema"] = original;
  }
 });

 test("a crash after a stage call commits retains its exact continuation", async () => {
  const db = await startedProduction(); const view = await briefView(db);
  const crashed: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    let committedCall = false;
    const result = await db.transaction((tx) => body({
     get: tx.get.bind(tx),
     create: (path, value) => {
      if (path.startsWith(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/stageCalls/`)) committedCall = true;
      tx.create(path, value);
     },
     set: tx.set.bind(tx), delete: tx.delete.bind(tx),
    }));
    if (committedCall) throw new Error("crash after acceptance");
    return result;
   },
  };
  await expect(recordStageCall(runtimeOver(crashed, null), ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view }))
   .rejects.toThrow("crash after acceptance");
  const calls = await readStageCalls(db, ADDRESS, "brief");
  expect(calls).toHaveLength(1);
  const journal = await readStudioActJournal(db, ADDRESS);
  expect(Object.values(journal?.entries ?? {}).map((entry) => entry.act)).toContainEqual({ kind: "stage_call", stageId: "brief", callId: calls[0]!.id });
 });

 test("a pause between the active preflight and stage-call commit writes neither call nor continuation", async () => {
  const db = await startedProduction(); const view = await briefView(db);
  const before = await readStudioActJournal(db, ADDRESS);
  let inserted = false;
  const raced: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    if (!inserted) {
     inserted = true;
     await db.transaction(async (tx) => tx.create(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId: "01234567-89ab-4cde-8fab-0123456789ab",
      archivedAt: new Date(clock()).toISOString(), archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held",
     }));
    }
    return db.transaction(body);
   },
  };
  await expect(recordStageCall(runtimeOver(raced, null), ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view }))
   .rejects.toMatchObject({ name: "StudioWorkStopped" });
  expect(inserted).toBe(true);
  expect(await readStageCalls(db, ADDRESS, "brief")).toEqual([]);
  expect(await readStudioActJournal(db, ADDRESS)).toEqual(before);
 });
 test("an archive committed after the page was read fences calls, notes, withdrawal and answers", async () => {
  const db = await startedProduction();
  const first = await briefView(db);
  const { noteId } = await pinStageNote(runtimeOver(db, null), ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: first.viewDigest, view: first, body: "Clarify the audience." });
  const view = await briefView(db);
  await db.transaction(async (tx) => {
   tx.set(studioArchivedPath(ADDRESS.accountId), {
    format: STUDIO_ARCHIVED_FORMAT, productions: [{
     productionId: ADDRESS.productionId, archivedAt: "2026-11-18T00:00:00.000Z", archivedBy: OWNER,
    }]
   });
  });
  const observed = recordingWrites(db);
  const rt = runtimeOver(observed.db, null);
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "not_found" });
  await expect(pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: view.viewDigest, view, body: "Another note." })).rejects.toMatchObject({ code: "not_found" });
  await expect(withdrawStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, stageId: "brief", noteId })).rejects.toMatchObject({ code: "not_found" });
  await expect(answerStageNote(rt, ADDRESS, { expectedEpoch: null, stageId: "brief", noteId, author: OWNER, body: "An answer.", version: null })).rejects.toMatchObject({ code: "not_found" });
  expect(observed.writes).toEqual([]);
 });
 test("another account cannot accept or send back or create a call record", async () => {
  for (const call of ["accept", "send_back"] as const) {
   const db = await startedProduction();
   let view = await briefView(db);
   if (call === "send_back") {
    await pinStageNote(runtimeOver(db, null), ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: view.viewDigest, view, body: "Clarify the audience." });
    view = await briefView(db);
   }
   const observed = recordingWrites(db);
   await expect(recordStageCall(runtimeOver(observed.db, null), ADDRESS, { person: STRANGER, call, clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "not_found" });
   expect(await db.get(studioStageCallsHeadPath(ADDRESS, "brief"))).toBeNull();
   expect(await readStageCalls(db, ADDRESS, "brief")).toEqual([]);
   expect(observed.writes).toEqual([]);
  }
 });

 test("another account cannot pin a note or create any note record", async () => {
  const db = await startedProduction(); const view = await briefView(db);
  const observed = recordingWrites(db);
  await expect(pinStageNote(runtimeOver(observed.db, null), ADDRESS, { expectedEpoch: null, person: STRANGER, clientViewDigest: view.viewDigest, view, body: "Clarify the audience." })).rejects.toMatchObject({ code: "not_found" });
  expect(await db.get(studioStageNotesHeadPath(ADDRESS, "brief"))).toBeNull();
  expect(await readStageNotes(db, ADDRESS, "brief")).toEqual([]);
  expect(observed.writes).toEqual([]);
 });

 test("an agent answer cannot create an acceptance or send-back record", async () => {
  for (const call of ["accept", "send_back"] as const) {
   const db = await startedProduction(); const view = await briefView(db);
   const { noteId } = await pinStageNote(runtimeOver(db, null), ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: view.viewDigest, view, body: "Clarify the audience." });
   const notePath = studioStageNotePath(ADDRESS, "brief", noteId);
   const originalNote = await db.get(notePath);
   const reviews = await loadStudioReviewState(db, ADDRESS);
   const observed = recordingWrites(db);
   const author = { kind: "agent" as const, clientId: "story-editor", onBehalfOf: ADDRESS.accountId };
   const input = { expectedEpoch: null, stageId: "brief" as const, noteId, author, body: "The audience is clearer.", version: null, call };
   await answerStageNote(runtimeOver(observed.db, null), ADDRESS, input);
   const answerPath = studioStageNoteAnswerPath(ADDRESS, "brief", noteId);
   expect(observed.writes).toEqual([
    { op: "create", path: answerPath },
    { op: "set", path: studioStageNotesHeadPath(ADDRESS, "brief") },
   ]);
   expect(await db.get(answerPath)).toEqual({ author, body: input.body, version: null, createdAt: new Date(clock()).toISOString() });
   expect(await db.get(notePath)).toEqual(originalNote);
   expect(await db.get(studioStageCallsHeadPath(ADDRESS, "brief"))).toBeNull();
   expect(await readStageCalls(db, ADDRESS, "brief")).toEqual([]);
   expect(await loadStudioReviewState(db, ADDRESS)).toEqual(reviews);
  }
 });
 test("note mutations refuse an omitted epoch even before the first hold", async () => {
  const db = await startedProduction();
  const first = await briefView(db);
  const { noteId } = await pinStageNote(runtimeOver(db, null), ADDRESS, { person: OWNER, clientViewDigest: first.viewDigest, view: first, body: "Clarify.", expectedEpoch: null });
  const view = await briefView(db);
  const observed = recordingWrites(db);
  const rt = runtimeOver(observed.db, null);
  const missing = undefined as never;
  await expect(pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Another note.", expectedEpoch: missing }))
   .rejects.toMatchObject({ name: "StateValueIntegrityError" });
  await expect(withdrawStageNote(rt, ADDRESS, { person: OWNER, stageId: "brief", noteId, expectedEpoch: missing }))
   .rejects.toMatchObject({ name: "StateValueIntegrityError" });
  await expect(answerStageNote(rt, ADDRESS, { stageId: "brief", noteId, author: OWNER, body: "Clarified.", version: null, expectedEpoch: missing }))
   .rejects.toMatchObject({ name: "StateValueIntegrityError" });
  expect(observed.writes).toEqual([]);
 });

 test("artifact fence reads overlap and preserve the digest", async () => {
  const db = await startedProduction();
  const expected = await studioArtifactFence(db, ADDRESS);
  let active = 0; let peak = 0;
  const reader = {
   async get<T>(path: string): Promise<T | null> {
    active += 1; peak = Math.max(peak, active);
    try { await Promise.resolve(); return await db.get<T>(path); } finally { active -= 1; }
   },
  };
  expect(await studioArtifactFence(reader, ADDRESS)).toBe(expected);
  expect(peak).toBeGreaterThan(1);
 });

 test("concurrent artifact reads report the first integrity error in schema order", async () => {
  const db = await startedProduction();
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  const constraintsPath = studioArtifactIndexPath(ADDRESS.accountId, ADDRESS.productionId, "constraints");
  const constraints = await db.get<StudioArtifactIndex>(constraintsPath);
  if (brief === null || constraints === null) throw new Error("starter artifact missing");
  await db.transaction(async (tx) => {
   tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, "brief"), { ...brief.pointer, digest: studioDigest("wrong brief") });
   tx.set(constraintsPath, { ...constraints, format: "invalid-index" });
  });
  await expect(loadStudioArtifacts(db, ADDRESS)).rejects.toThrow("artifact index is out of step with its pointer");
 });

 test("concurrent stage record reads preserve the first missing-record error", async () => {
  const reader = {
   async get<T>(path: string): Promise<T | null> {
    if (path.includes("second")) throw new Error("later record read failed");
    return null;
   },
  };
  const calls = { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "brief", callIds: ["call_first", "call_second"] } satisfies StudioStageCallsHead;
  const notes = { format: STUDIO_STAGE_NOTE_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "brief", notes: [{ id: "note_first", answer: true, withdrawal: true }, { id: "note_second", answer: false, withdrawal: false }] } satisfies StudioStageNotesHead;
  await expect(readStageCalls(reader, ADDRESS, "brief", calls)).rejects.toThrow("stage call call_first is missing or invalid");
  await expect(readStageNotes(reader, ADDRESS, "brief", notes)).rejects.toThrow("stage note note_first is missing or invalid");
 });


 test("an open note holds acceptance until its author withdraws it, and no gate or review decision changes", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null);
  const reviewBefore = await loadStudioReviewState(db, ADDRESS);
  const engineBefore = await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE());
  const first = await briefView(db);
  const { noteId } = await pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: first.viewDigest, view: first, body: "Clarify the audience." });
  const stored = await db.get(studioStageNotePath(ADDRESS, "brief", noteId));
  const noted = await briefView(db);
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: noted.viewDigest, view: noted })).rejects.toMatchObject({ code: "notes_open" });
  await expect(withdrawStageNote(rt, ADDRESS, { expectedEpoch: null, person: STRANGER, stageId: "brief", noteId })).rejects.toMatchObject({ code: "not_author" });
  await withdrawStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, stageId: "brief", noteId });
  expect(await db.get(studioStageNotePath(ADDRESS, "brief", noteId))).toEqual(stored);
  const withdrawn = await briefView(db);
  const { callId } = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: withdrawn.viewDigest, view: withdrawn });
  expect(await db.get(studioStageCallPath(ADDRESS, "brief", callId))).toMatchObject({ call: "accept", noteIds: [] });
  expect(await loadStudioReviewState(db, ADDRESS)).toEqual(reviewBefore);
  const engineAfter = await readStudioProductionView(db, ADDRESS, STUDIO_GATE_RELEASE());
  expect(engineAfter.human).toEqual(engineBefore.human);
  expect(engineAfter.evaluation?.graph).toEqual(engineBefore.evaluation?.graph);
 });

 test("unanswered notes on an earlier version still hold acceptance", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const initial = await briefView(db);
  await pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: initial.viewDigest, view: initial, body: "Do not lose this change." });
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A new version" }, author: OWNER, origin: "human_edit", summary: "Revise the brief" }, { clock });
  const updated = await briefView(db);
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: updated.viewDigest, view: updated })).rejects.toMatchObject({ code: "notes_open" });
 });

 test("a new bound revision makes the earlier acceptance noncurrent", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null);
  const initial = await briefView(db);
  await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: initial.viewDigest, view: initial });
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A revised brief" }, author: OWNER, origin: "human_edit", summary: "Revise the brief" }, { clock });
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
  const { noteId } = await pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: initial.viewDigest, view: initial, body: "Narrow the subject." });
  const path = studioStageNotePath(ADDRESS, "brief", noteId);
  const before = await db.get(path); const view = await briefView(db);
  const result = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view });
  expect(await db.get(studioStageCallPath(ADDRESS, "brief", result.callId))).toMatchObject({ call: "send_back", noteIds: [noteId] });
  expect(await db.get(path)).toEqual(before);
  const states = noteStates(await readStageNotes(db, ADDRESS, "brief"), await readStageNoteSends(db, ADDRESS, "brief"));
  expect(states[0]?.state).toBe("sent");
  expect(() => assertStageNotesCanAccept(states)).toThrow();
  await answerStageNote(rt, ADDRESS, { expectedEpoch: null, stageId: "brief", noteId, author: OWNER, body: "The subject is narrower in version two.", version: 2 });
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
  await pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: view.viewDigest, view, body: "Clarify the scope." });
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "view_changed" });
  expect(await readStageCalls(db, ADDRESS, "brief")).toHaveLength(0);
 });

 test("a blank note is refused without creating an index or a record", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const view = await briefView(db);
  await expect(pinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, clientViewDigest: view.viewDigest, view, body: "" })).rejects.toMatchObject({ code: "invalid_body" });
  expect(await readStageNotesHead(db, ADDRESS, "brief")).toBeNull();
 });

 test("an artifact changed after the view was read refuses the write", async () => {
  const db = await startedProduction(); const rt = runtimeOver(db, null); const view = await briefView(db);
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A changed view" }, author: OWNER, origin: "human_edit", summary: "Change the brief" }, { clock });
  await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view })).rejects.toMatchObject({ code: "view_changed" });
  expect(await readStageCalls(db, ADDRESS, "brief")).toHaveLength(0);
 });

 test("a shared source is rejected after an artifact revision moves", async () => {
  const db = await startedProduction();
  const loaded = await loadStageBindingSource(db, ADDRESS);
  const brief = await readStudioArtifact(db, { ...ADDRESS, artifactId: "brief" });
  if (brief === null) throw new Error("starter brief missing");
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...ADDRESS, artifactId: "brief", type: "brief", baseRevision: brief.pointer.revision, content: { ...validDocument(brief.content), title: "A newer source" }, author: OWNER, origin: "human_edit", summary: "Revise the brief" }, { clock });
  await expect(assertStageBindingSourceCurrent(db, ADDRESS, loaded)).rejects.toMatchObject({ code: "view_changed" });
 });

 test("a mismatched release refuses an artifact-stage binding", async () => {
  const db = await startedProduction();
  const release = { ...STUDIO_GATE_RELEASE(), graphSha256: studioDigest("another graph") };
  await expect(readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.brief, release)).rejects.toThrow("release names graph");
 });

 test("a production without series-state still has an empty stage binding", async () => {
  const db = new MemoryStateDatabase();
  const policy = studioStarterPolicy(ADDRESS.productionId, OWNER, new Date(clock()).toISOString());
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 5_000_000, policy }, { clock });
  const result = await readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.brief);
  expect(result.binding.artifacts).toEqual([]);
  expect(result.binding.evidence).toEqual([]);
  expect(result.source.series).toBeNull();
 });

 test("an invalid stored series-state still refuses a stage binding", async () => {
  // A placed production takes its series from its placement. Once the placement is removed, the binding reads the stored series-state.
  const db = await startedProduction();
  await db.transaction(async (tx) => {
   const projects = await readStudioProjects(tx, ADDRESS.accountId);
   tx.set(studioProjectsPath(ADDRESS.accountId), { ...projects, placements: projects.placements.filter((entry) => entry.productionId !== ADDRESS.productionId) });
  });
  const series = await readStudioArtifact(db, { ...ADDRESS, artifactId: "series-state" });
  if (series === null) throw new Error("starter series-state missing");
  const invalid = await publishJsonValue(db, studioProductionScope(ADDRESS.accountId, ADDRESS.productionId), "studio-document", { schemaVersion: 1, scope: "episode", seriesId: 42 });
  const indexPath = studioArtifactIndexPath(ADDRESS.accountId, ADDRESS.productionId, "series-state");
  await db.transaction(async (tx) => {
   const index = await tx.get<StudioArtifactIndex>(indexPath);
   if (index === null) throw new Error("starter series-state index missing");
   tx.set(studioArtifactPointerPath(ADDRESS.accountId, ADDRESS.productionId, "series-state"), { ...series.pointer, digest: invalid.digest });
   tx.set(studioArtifactRevisionPath(ADDRESS.accountId, ADDRESS.productionId, "series-state", series.pointer.revision), { ...series.revision, digest: invalid.digest });
   tx.set(indexPath, { ...index, entries: { ...index.entries, "series-state": { revision: series.pointer.revision, digest: invalid.digest } } });
  });
  await expect(readStageBinding(db, ADDRESS, loadStudioStageRegistry().byId.brief)).rejects.toThrow("invalid production series-state");
 });

 test("a fresh check on unchanged material restores the same call without another approval or continuation", async () => {
  const db = await startedProduction();
  await startStudioIntent(db, ADDRESS, { clock });
  const instrument = "basic-plan-schema";
  const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
  const original = registry[instrument]!;
  const release = gateReleaseFor(ADDRESS.productionId);
  const pins = release.instruments[instrument]!;
  const rt = { ...runtimeOver(db, null), release };
  const repository = new ProductionRepository(db, ADDRESS.accountId, { clock, maxClockSkewMs: 1000 });
  const measure = {
   input: ["production-plan"], sha256: studioDigest("same plan"), command: ["check", "plan"], values: { elapsed: 1 },
   ran: "2026-11-12T09:00:00.000Z", tool: "check", toolVersion: "1", read: null,
  };
  const row: StudioInstrumentCheck = { instrument, check: "valid", result: "pass", reasons: [], measured: measure };
  const run = async (checks: StudioInstrumentCheck[]) => {
   const enqueued = await enqueueStudioGateAction(db, ADDRESS, { unit: INTENT_UNIT, gate: "plan", authority: "instrument" }, { release, clock, maxClockSkewMs: 1000 });
   const lease = await repository.claim(ADDRESS.productionId, enqueued.action.id, enqueued.production.revision, "runner", `claim-${enqueued.action.id}`, 60_000);
   if (lease === null) throw new Error("plan action could not be claimed");
   const evidenceId = `ev-${enqueued.action.id}`;
   const result = checks.some((check) => check.result === "fail") ? "fail" : "pass";
   await finishStudioGateAction(db, ADDRESS, {
    lease, expectedRevision: enqueued.production.revision,
    outcome: { result, evidenceId, instrumentAvailable: true, detail: "Plan checked", checks }
   }, { clock, maxClockSkewMs: 1000 });
   return evidenceId;
  };
  const current = async () => stageCallState(await readStageCalls(db, ADDRESS, "brief"), (await briefView(db, release)).binding.digest);
  try {
   registry[instrument] = { ...original, stages: { valid: ["brief"] } };
   const firstId = await run([row]);
   const first = await briefView(db, release);
   expect(first.binding.evidence).toHaveLength(1);

   // Existing calls remain readable, but their per-run evidence cannot authorize a new binding.
   const legacy: StageCall = {
    schemaVersion: 1, id: "call_legacy", stageId: "brief", productionId: ADDRESS.productionId, actor: OWNER,
    createdAt: new Date(clock()).toISOString(), call: "accept", noteIds: [], version: first.version,
    binding: studioStageBindingOf(first.binding.artifacts, [{
     id: `${firstId}/${instrument}/valid/${studioDigest({ check: row })}`, inputDigest: first.binding.evidence[0]!.inputDigest,
    }])
   };
   await db.transaction(async (tx) => {
    tx.create(studioStageCallPath(ADDRESS, "brief", legacy.id), legacy);
    tx.create(studioStageCallsHeadPath(ADDRESS, "brief"), { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: ADDRESS.productionId, stageId: "brief", callIds: [legacy.id] });
   });
   expect(await current()).toBeNull();
   const view = await briefView(db, release);
   const { callId } = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view });
   const journal = await readStudioActJournal(db, ADDRESS);
   expect((await current())?.id).toBe(callId);
   pins.implementationDigest = studioDigest("second implementation");
   expect(await current()).toBeNull();
   const rerun = { ...row, measured: { ...measure, ran: "2026-11-13T00:00:00.000Z", toolVersion: "2", command: ["recheck"], values: { elapsed: 3 } } };
   expect(await run([rerun])).not.toBe(firstId);
   expect((await current())?.id).toBe(callId);
   expect(await readStudioActJournal(db, ADDRESS)).toEqual(journal);
   expect(await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("stage_call", callId))).toBeNull();
   expect(await readStudioStudyRequest(db, ADDRESS, "storyboard")).toBeNull();
   expect(await readStudioStudyRequest(db, ADDRESS, "proof-of-concept")).toBeNull();
   registry[instrument] = original;
   expect(await current()).toBeNull();
   registry[instrument] = { ...original, stages: { valid: ["brief"] } };
   expect((await current())?.id).toBe(callId);

   const anotherSubject = { ...row, measured: { ...measure, sha256: studioDigest("another subject") } };
   const changed: StudioInstrumentCheck[][] = [
    [{ ...row, result: "fail" }], [{ ...row, reasons: ["changed"] }], [{ ...row, decides: false }],
    [{ ...row, measured: { ...measure, input: ["other plan"] } }], [anotherSubject], [row, row, anotherSubject],
   ];
   for (const [index, checks] of changed.entries()) {
    pins.controls.document = studioDigest({ controls: index });
    await run(checks);
    expect(await current()).toBeNull();
   }
   const repeated = await briefView(db, release);
   expect(repeated.binding.evidence).toHaveLength(3);
   pins.controls.document = studioDigest("different order");
   await run([anotherSubject, rerun, row]);
   const reordered = await briefView(db, release);
   expect(reordered.binding.digest).toBe(repeated.binding.digest);
   const other = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: reordered.viewDigest, view: reordered });
   expect((await current())?.id).toBe(other.callId);
   pins.controls.document = studioDigest("original material");
   await run([row]);
   expect((await current())?.id).toBe(callId);
   const calls = await readStageCalls(db, ADDRESS, "brief");
   expect(calls.map((call) => call.id)).toEqual([legacy.id, callId, other.callId]);
   expect(calls[0]).toEqual(legacy);
  } finally {
   registry[instrument] = original;
  }
 }, 75_000);

 test("legacy and current free checks agree, even when both historical binding formats survive", async () => {
  const db = await startedProduction();
  await startStudioIntent(db, ADDRESS, { clock });
  const release = gateReleaseFor(ADDRESS.productionId);
  const view = await readStudioProductionView(db, ADDRESS, release);
  const unit = view.evaluation!.units.find((entry) => entry.unit.id === INTENT_UNIT.id)!;
  const instrument = "basic-plan-schema";
  const registry = STUDIO_INSTRUMENTS() as Record<string, StudioInstrumentEntry>;
  const original = registry[instrument]!;
  const check = { instrument, check: "valid", result: "pass", reasons: [] };
  const stage = loadStudioStageRegistry().byId.brief;
  const project = (evidence: WorkflowEvidence[]) =>
   studioStageBindingForView(db, ADDRESS, { ...view, run: { ...view.run!, evidence } }, stage);
  const records = [unit.bindings.plan!, unit.authorityBindings.plan!.instrument!, unit.instrumentBindings.plan!.free!]
   .map((binding, index): WorkflowEvidence => ({
    station: "intent", unitId: INTENT_UNIT.id, gate: "plan", authority: "instrument", result: "pass", instrumentAvailable: true,
    evidenceId: hostedActionId(ADDRESS.productionId, "gate/intent/plan/instrument", studioDigest(binding)),
    binding, ...(index === 2 ? { cost: "free" } : {}),
   }));
  await db.transaction(async (tx) => {
   for (const item of records) {
    tx.create(hostedActionPath(ADDRESS.accountId, item.evidenceId), {
     id: item.evidenceId, productionId: ADDRESS.productionId, status: "succeeded",
     result: { evidenceId: item.evidenceId, result: item.result, instrumentAvailable: true, checks: [check] },
    });
   }
  });
  try {
   registry[instrument] = { ...original, stages: { valid: ["brief"] } };
   const [aggregate, authority, grouped] = records;
   const pair = await project([aggregate!, authority!]);
   expect(pair?.evidence).toHaveLength(2);
   expect(await project([authority!, aggregate!])).toEqual(pair);
   const single = await project([grouped!]);
   expect(single?.evidence).toHaveLength(1);
   expect(await project([aggregate!])).toEqual(single);
   expect(await project([authority!])).toEqual(single);
   expect(pair?.digest).not.toBe(single?.digest);
  } finally {
   registry[instrument] = original;
  }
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
  let agentActionReads = 0;
  let briefIndexReads = 0;
  const briefIndexPath = studioArtifactIndexPath(ADDRESS.accountId, ADDRESS.productionId, "brief");
  const agentActionPath = hostedActionPath(ADDRESS.accountId, agentEvidenceId.slice(3));
  const counted: StateDatabase = {
   get<T>(path: string): Promise<T | null> {
    if (path === agentActionPath) agentActionReads += 1;
    if (path === briefIndexPath) briefIndexReads += 1;
    return db.get<T>(path);
   },
   transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return db.transaction(body);
   },
   listActions: (accountId, productionId) => db.listActions(accountId, productionId),
  };
  const loaded = await loadStageBindingSource(counted, ADDRESS, release);
  expect(briefIndexReads).toBe(3);
  const own = await loadStudioArtifacts(db, ADDRESS);
  const effective = effectiveStudioArtifacts(own, await loadStudioLayers(db, ADDRESS)).artifacts;
  expect(loaded.snapshots).toEqual(effective);
  expect(effective.find((item) => item.artifactId === "canon")?.digest).not.toBe(own.find((item) => item.artifactId === "canon")?.digest);
  const briefBinding = await stageBindingFrom(counted, ADDRESS, loaded, registry.byId.brief);
  const scriptBinding = await stageBindingFrom(counted, ADDRESS, loaded, registry.byId["script-review"]);
  const boardBinding = await stageBindingFrom(counted, ADDRESS, loaded, stage);
  expect(await stageBindingFrom(counted, ADDRESS, loaded, registry.byId["script-review"])).toEqual(scriptBinding);
  expect(briefBinding).toEqual((await readStageBinding(db, ADDRESS, registry.byId.brief, release)).binding);
  expect(scriptBinding).toEqual((await readStageBinding(db, ADDRESS, registry.byId["script-review"], release)).binding);
  expect(boardBinding).toEqual((await readStageBinding(db, ADDRESS, stage, release)).binding);
  expect(scriptBinding.evidence.some((item) => item.id.startsWith(`${agentEvidenceId}/agent/`))).toBe(true);
  expect(boardBinding.evidence.some((item) => item.id.startsWith(`${evidenceId}/board-index/`))).toBe(true);
  expect(agentActionReads).toBe(1);
  expect(loaded.productionView()).toBe(loaded.productionView());
  await assertStageBindingSourceCurrent(counted, ADDRESS, loaded);
  await expect(stageBindingFrom(counted, { ...ADDRESS, accountId: "another-account" }, loaded, stage)).rejects.toThrow("another database or production");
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

 test("a passkey rejection sends only notes for its own candidate or ordinary stage", () => {
  const digest = studioDigest("candidate content");
  const note = { schemaVersion: 1 as const, id: "note_stage", productionId: ADDRESS.productionId, stageId: "brief" as const, madeOn: { version: 1, bindingDigest: digest }, anchor: null, author: OWNER, body: "Change this.", createdAt: "2026-11-15T12:00:00.000Z" };
  const candidateId = `cand_${"1".repeat(32)}`;
  const records = [
   { note, answer: null, withdrawal: null },
   { note: { ...note, id: "note_candidate", madeOn: { version: null, bindingDigest: digest }, target: { kind: "candidate" as const, candidateId, digest } }, answer: null, withdrawal: null },
   { note: { ...note, id: "note_other", madeOn: { version: null, bindingDigest: digest }, target: { kind: "candidate" as const, candidateId: `cand_${"2".repeat(32)}`, digest } }, answer: null, withdrawal: null },
  ];
  const at = "2026-11-15T12:01:00.000Z";
  expect(noteStates(records, [{ kind: "decision", decisionId: "ordinary", at }]).map((item) => item.state)).toEqual(["sent", "open", "open"]);
  expect(noteStates(records, [{ kind: "decision", decisionId: "candidate", candidateId, at }]).map((item) => item.state)).toEqual(["open", "sent", "open"]);
 });

 test("every record and head path is a Firestore document path", () => {
  const paths = [studioStageCallsHeadPath(ADDRESS, "brief"), studioStageCallPath(ADDRESS, "brief", "call_example"), studioCallExecutorPath(ADDRESS, "call_example"), studioStageNotesHeadPath(ADDRESS, "brief"), studioStageNotePath(ADDRESS, "brief", "note_example"), studioStageNoteAnswerPath(ADDRESS, "brief", "note_example"), studioStageNoteWithdrawalPath(ADDRESS, "brief", "note_example")];
  for (const path of paths) expect(path.split("/").length % 2).toBe(0);
 });
});
