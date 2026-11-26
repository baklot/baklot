import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json } from "../../src/hosted/production-state.ts";
import { agentExecutorPath } from "../../src/hosted/studio/agent-records.ts";
import type { StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { readStudioAssetState, StudioSharedRefused } from "../../src/hosted/studio/shared-change.ts";
import { advanceStudioSharedWork, askStudioSharedChange, createStudioSharedAsset, readStudioSharedWork, recordStudioSharedAgentOutput, sendBackStudioSharedWork, StudioSharedWorkRefused } from "../../src/hosted/studio/shared-work.ts";

const accountId = "shared-work-owner";
const person: StudioPerson = { kind: "person", accountId };
const own = { kind: "project", projectId: "own" } as const;
const asset = { projectId: "own", type: "cast", key: "harbor-narrator" } as const;
const clock = () => Date.UTC(2026, 10, 16, 12);
const cast = (voiceId: string): Json => ({ schemaVersion: 1, members: [{ role: "narrator", id: "harbor-narrator", name: "Harbor narrator", provider: "elevenLabs", voiceId, settings: {} }] });
const allow = async (): Promise<void> => undefined;

/** The runtime the shared work reads: its state and its clock. Nothing here reaches a provider. */
function runtimeOf(db: MemoryStateDatabase): StudioRuntime {
  const runtime = { db, clock, maxClockSkewMs: 0 };
  return runtime as unknown as StudioRuntime;
}

async function accepted(): Promise<{ readonly db: MemoryStateDatabase; readonly rt: StudioRuntime }> {
  const db = new MemoryStateDatabase();
  await writeStudioLayerArtifacts(db, accountId, [{ layer: own, artifactId: "cast", type: "cast", baseRevision: null, content: cast("v1"), author: person, origin: "human_edit", summary: "Version 1" }], { clock });
  return { db, rt: runtimeOf(db) };
}

async function selectStudio(db: MemoryStateDatabase): Promise<void> {
  await db.transaction(async (tx) => { tx.set(agentExecutorPath(accountId), { schemaVersion: 1, revision: 1, executor: "studio", setAt: new Date(clock()).toISOString(), setBy: person }); });
}

test("Ask for a change queues exactly one revise on the accepted version, and the same act finds it", async () => {
  const { db, rt } = await accepted();
  const state = await readStudioAssetState(db, accountId, asset);
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Make the voice warmer." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  const work = asked.work.work;
  expect(work).toMatchObject({ kind: "revise", role: "casting", startedBy: { kind: "asset_note", id: asked.noteId }, noteIds: [asked.noteId], state: "queued" });
  expect(work.base?.revision).toBe(1);
  const again = await advanceStudioSharedWork(rt, accountId, { kind: "asset_note", asset, id: asked.noteId });
  expect(again).toEqual({ kind: "exists", work });
  expect(await readStudioSharedWork(rt, accountId, asset)).toEqual([work]);
  await expect(advanceStudioSharedWork(rt, accountId, { kind: "asset_note", asset, id: "note_missing" })).rejects.toMatchObject({ code: "not_found" });
});

test("the studio's own executor starts nothing: a make is refused not_built and a note queues no work", async () => {
  const { db, rt } = await accepted();
  await selectStudio(db);
  const request = { asset: { projectId: "own", type: "cast", key: "new-voice" }, kind: "characters-voices", name: "New voice", words: "A calm pilot.", files: [] } as const;
  await expect(createStudioSharedAsset(rt, accountId, person, request)).rejects.toMatchObject({ code: "not_built", message: "The studio cannot make this kind yet." });
  const state = await readStudioAssetState(db, accountId, asset);
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Warmer." });
  expect(asked.work).toEqual({ kind: "not_built" });
  expect(await readStudioSharedWork(rt, accountId, asset)).toEqual([]);
});

test("Make it refuses a missing name and the client's files before it writes, then records the request and queues one make", async () => {
  const { rt } = await accepted();
  const base = { asset: { projectId: "own", type: "brand", key: "brand" }, kind: "brand", name: "Tellgarrow brand", words: null, files: [] } as const;
  await expect(createStudioSharedAsset(rt, accountId, person, { ...base, name: "  " })).rejects.toMatchObject({ code: "name_empty", message: "Give it a name." });
  await expect(createStudioSharedAsset(rt, accountId, person, base)).rejects.toMatchObject({ code: "files_needed", message: "Add the client's files first." });
  expect(await readStudioSharedWork(rt, accountId, base.asset)).toEqual([]);
  const files = [{ name: "mark.svg", digest: `sha256:${"a".repeat(64)}`, mediaType: "image/svg+xml", bytes: 2048 }];
  const made = await createStudioSharedAsset(rt, accountId, person, { ...base, files });
  expect(made.work).toMatchObject({ kind: "make", role: "brand", base: null, startedBy: { kind: "shared_request", id: made.requestId }, state: "queued" });
  expect(await readStudioSharedWork(rt, accountId, base.asset)).toEqual([made.work]);
  expect(StudioSharedWorkRefused.name).toBe("StudioSharedWorkRefused");
});

test("the assistant's document becomes one agent proposal, answers its note and ends the work; a second answer is refused", async () => {
  const { db, rt } = await accepted();
  const state = await readStudioAssetState(db, accountId, asset);
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Make the voice warmer." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  const work = asked.work.work;
  const output = { content: cast("v2"), summary: "A warmer voice.", answers: [{ noteId: asked.noteId, body: "Changed the voice." }], clientId: "assistant" };
  const { proposalId } = await recordStudioSharedAgentOutput(rt, accountId, work, output, allow);
  const after = await readStudioAssetState(db, accountId, asset);
  expect(after.pending).toMatchObject({ proposalId, maker: { kind: "agent", role: "casting", executor: "connected", model: null, clientId: "assistant" } });
  expect(after.notes.map((item) => item.state)).toEqual(["answered"]);
  expect(await readStudioSharedWork(rt, accountId, asset)).toEqual([]);
  await expect(recordStudioSharedAgentOutput(rt, accountId, work, output, allow)).rejects.toBeInstanceOf(StudioSharedRefused);
  expect((await readStudioAssetState(db, accountId, asset)).pending?.proposalId).toBe(proposalId);
});

test("a send back of a proposal an agent made queues exactly one revise for the notes it sent", async () => {
  const { db, rt } = await accepted();
  const first = await readStudioAssetState(db, accountId, asset);
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: first.viewDigest, body: "Make the voice warmer." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  const { proposalId } = await recordStudioSharedAgentOutput(rt, accountId, asked.work.work, { content: cast("v2"), summary: "A warmer voice.", answers: [{ noteId: asked.noteId, body: "Done." }], clientId: "assistant" }, allow);
  const waiting = await readStudioAssetState(db, accountId, asset);
  const note = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: waiting.viewDigest, body: "Warmer still." });
  expect(note.work).toBeNull();
  const sent = await sendBackStudioSharedWork(rt, accountId, person, { asset, proposalId, viewDigest: (await readStudioAssetState(db, accountId, asset)).viewDigest });
  if (sent?.kind !== "queued") throw new Error("expected a revise to be queued");
  expect(sent.work).toMatchObject({ kind: "revise", role: "casting", startedBy: { kind: "send_back", id: proposalId }, noteIds: [note.noteId] });
  expect((await advanceStudioSharedWork(rt, accountId, { kind: "send_back", asset, id: proposalId })).kind).toBe("exists");
});
