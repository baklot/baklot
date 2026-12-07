import { describe, expect, test } from "bun:test";
import type { Json } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { pinStageNote, readStageCalls, readStageNotes, recordStageCall, stageCallState } from "../../src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, OWNER, STRANGER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { editorialFixture } from "./fixtures/editorial-engine.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { studioStageCall } from "../../src/hosted/studio/front-door.ts";
import { readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../../src/hosted/studio/call-budget.ts";

const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };

async function acceptedSound() {
  const db = await startedProduction();
  const rt = runtimeOver(db, null);
  await db.transaction(async (tx) => tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Test production" }));
  const { timeline, sound } = editorialFixture();
  for (const [artifactId, content] of [["timeline", timeline], ["sound-edit", sound]] as const) {
    await writeStudioArtifact(db, { ...ADDRESS, artifactId, type: artifactId, baseRevision: null, content: content as unknown as Json, author: OWNER, origin: "human_edit", summary: "Editorial fixture", lineage: { from: "human_input" } }, { clock });
  }
  await rederiveStudioEditDecision(db, ADDRESS, { clock });
  const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
  expect(view.waiting).toBe(true);
  await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view, expectedEpoch: null });
  return { db, rt };
}

describe("accepted Sound edit revision", () => {
  test("the accepted Sound edit page offers a send back without concealing the acceptance", async () => {
    const { rt } = await acceptedSound();
    const page = await readStudioStageView(rt, ADDRESS, OWNER, "sound-edit", options);
    expect(page.status.word).toBe("Accepted");
    expect(page.call).toMatchObject({ kind: "made", outcome: "accepted", sendBack: { enabled: true } });
  });

  test("a person can pin and send back the current accepted sound, without accepting it twice", async () => {
    const { db, rt } = await acceptedSound();
    let view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view, expectedEpoch: null })).rejects.toMatchObject({ code: "not_waiting" });
    await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view, expectedEpoch: null })).rejects.toMatchObject({ code: "note_required" });
    await expect(pinStageNote(rt, ADDRESS, { person: STRANGER, clientViewDigest: view.viewDigest, view, body: "Change the sound.", expectedEpoch: null })).rejects.toMatchObject({ code: "not_found" });
    const note = await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Change the sound.", expectedEpoch: null });
    await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view, expectedEpoch: null })).rejects.toMatchObject({ code: "view_changed" });
    view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    const sent = await recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view, expectedEpoch: null });
    const calls = await readStageCalls(db, ADDRESS, "sound-edit");
    expect(calls).toHaveLength(2);
    expect(stageCallState(calls, view.binding.digest)).toMatchObject({ id: sent.callId, call: "send_back", actor: OWNER, noteIds: [note.noteId] });
    expect((await readStageNotes(db, ADDRESS, "sound-edit"))[0]?.answer).toBeNull();
    const after = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    await expect(pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: after.viewDigest, view: after, body: "Another note.", expectedEpoch: null })).rejects.toMatchObject({ code: "not_waiting" });
  });

  test("an accepted sound cannot be reopened while the production is held", async () => {
    const { db, rt } = await acceptedSound();
    const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId: "01234567-89ab-4cde-8fab-0123456789ab",
      archivedAt: new Date(clock()).toISOString(), archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held",
    }));
    await expect(pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Change the sound.", expectedEpoch: null })).rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect(await readStageNotes(db, ADDRESS, "sound-edit")).toHaveLength(0);
  });

  test("a hold after a sound note fences the send back", async () => {
    const { db, rt } = await acceptedSound();
    const before = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: before.viewDigest, view: before, body: "Change the sound.", expectedEpoch: null });
    const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), {
      format: "studio-resume-hold-v1", holdId: "01234567-89ab-4cde-8fab-0123456789ab",
      archivedAt: new Date(clock()).toISOString(), archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held",
    }));
    await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view, expectedEpoch: null })).rejects.toMatchObject({ name: "StudioWorkStopped" });
    expect(await readStageCalls(db, ADDRESS, "sound-edit")).toHaveLength(1);
  });

  test("an accepted Brief cannot be sent back", async () => {
    const db = await startedProduction(); const rt = runtimeOver(db, null);
    await db.transaction(async (tx) => tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Test production" }));
    let view = await readStudioStageCallView(rt, ADDRESS, OWNER, "brief", options);
    await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view, expectedEpoch: null });
    view = await readStudioStageCallView(rt, ADDRESS, OWNER, "brief", options);
    await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view, expectedEpoch: null })).rejects.toMatchObject({ code: "not_waiting" });
  });

  test("accepted stages other than Sound edit continue to refuse new notes and send backs", async () => {
    const db = await startedProduction(); const rt = runtimeOver(db, null);
    await db.transaction(async (tx) => tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Test production" }));
    let view = await readStudioStageCallView(rt, ADDRESS, OWNER, "brief", options);
    await recordStageCall(rt, ADDRESS, { person: OWNER, call: "accept", clientViewDigest: view.viewDigest, view, expectedEpoch: null });
    view = await readStudioStageCallView(rt, ADDRESS, OWNER, "brief", options);
    await expect(pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Change the brief.", expectedEpoch: null })).rejects.toMatchObject({ code: "not_waiting" });
    await expect(recordStageCall(rt, ADDRESS, { person: OWNER, call: "send_back", clientViewDigest: view.viewDigest, view, expectedEpoch: null })).rejects.toMatchObject({ code: "not_waiting" });
    expect(await readStageCalls(db, ADDRESS, "brief")).toHaveLength(1);
  });

  test("an accepted sound view cannot be reused after its bound artifact moves", async () => {
    const { db, rt } = await acceptedSound();
    const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
    const sound = (await readStudioArtifact(db, { ...ADDRESS, artifactId: "sound-edit" }))!;
    await writeStudioArtifact(db, { ...ADDRESS, artifactId: "sound-edit", type: "sound-edit", baseRevision: sound.pointer.revision, content: sound.content, author: OWNER, origin: "human_edit", summary: "New sound revision", lineage: { from: "human_input" } }, { clock });
    await expect(pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: view.viewDigest, view, body: "Change the sound.", expectedEpoch: null })).rejects.toMatchObject({ code: "view_changed" });
  });
});

test("reopening accepted Sound edit shows a price and refuses an unconfirmed hosted revision", async () => {
  const { db, rt } = await acceptedSound();
  await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  const before = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
  await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: before.viewDigest, view: before, body: "Change the sound.", expectedEpoch: null });
  const page = await readStudioStageView(rt, ADDRESS, OWNER, "sound-edit", options);
  expect(page.call).toMatchObject({ kind: "made", starts: { sendBack: { line: expect.stringContaining("Sending it back") } } });
  const current = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
  const open = await readAgentWorkIndex(db, ADDRESS);
  await expect(studioStageCall(rt, ADDRESS, { person: OWNER, stageId: "sound-edit", call: "send_back", viewDigest: current.viewDigest }, options))
    .rejects.toMatchObject({ code: "price_unconfirmed" });
  expect(await readStageCalls(db, ADDRESS, "sound-edit")).toHaveLength(1);
  expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(open);
});

test("reopening accepted Sound edit records the shown connected-assistant ceiling with the call", async () => {
  const { db, rt } = await acceptedSound();
  const before = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
  await pinStageNote(rt, ADDRESS, { person: OWNER, clientViewDigest: before.viewDigest, view: before, body: "Change the sound.", expectedEpoch: null });
  const view = await readStudioStageCallView(rt, ADDRESS, OWNER, "sound-edit", options);
  expect(view.startsCeilings?.sendBack).toBe(0);
  expect(view.startsDigest).toBeDefined();
  const sent = await studioStageCall(rt, ADDRESS, { person: OWNER, stageId: "sound-edit", call: "send_back", viewDigest: view.viewDigest, startsDigest: view.startsDigest! }, options);
  expect(sent.callId).not.toBeNull();
  expect(await readStudioCallBudget(db, ADDRESS, studioCallBudgetId("stage_call", sent.callId!))).toMatchObject({ ceilingMicros: 0, committedMicros: 0 });
});
