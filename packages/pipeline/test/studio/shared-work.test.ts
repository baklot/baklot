import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { Json, StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { agentExecutorPath } from "../../src/hosted/studio/agent-records.ts";
import type { StudioPerson, StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioLayerRoot, writeStudioLayerArtifacts } from "../../src/hosted/studio/scope-store.ts";
import { readStudioAssetState, StudioSharedRefused } from "../../src/hosted/studio/shared-change.ts";
import { readStudioAssetView } from "../../src/hosted/studio/shared-views.ts";
import { advanceStudioSharedWork, askStudioSharedChange, createStudioSharedAsset, listStudioSharedWork, readStudioSharedWork, readStudioSharedWorkBrief, readStudioSharedWorkById, recordStudioSharedAgentOutput, sendBackStudioSharedWork, StudioSharedWorkRefused, studioSharedKindHolders } from "../../src/hosted/studio/shared-work.ts";
import { createStudioProject } from "../../src/hosted/studio/projects.ts";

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
  await writeStudioLayerArtifacts(db, accountId, [{ layer: own, artifactId: "cast", type: "cast", baseRevision: null, content: cast("v1"), author: person, origin: "human_edit", lineage: { from: "human_input" }, summary: "Version 1" }], { clock });
  return { db, rt: runtimeOf(db) };
}

async function selectStudio(db: MemoryStateDatabase): Promise<void> {
  await db.transaction(async (tx) => { tx.set(agentExecutorPath(accountId), { schemaVersion: 1, revision: 1, executor: "studio", setAt: new Date(clock()).toISOString(), setBy: person }); });
}

test("a shared cast shows the selected model for both kinds of speaker", async () => {
  const db = new MemoryStateDatabase();
  const voice = { provider: "elevenLabs", voiceId: "v1", model: "eleven_v4", settings: {} };
  const members = [
    { role: "narrator", id: asset.key, name: "Reader", ...voice },
    { role: "character", id: "guide", name: "Guide", visualIdentity: "Blue jacket", voice: { ...voice, model: "eleven_multilingual_v2" } },
  ];
  await writeStudioLayerArtifacts(db, accountId, [{
    layer: own, artifactId: "cast", type: "cast", baseRevision: null,
    content: { schemaVersion: 1, members }, author: person, origin: "human_edit", lineage: { from: "human_input" }, summary: "Cast"
  }], { clock });
  const rt = runtimeOf(db);
  for (const [key, model] of [[asset.key, voice.model], ["guide", "eleven_multilingual_v2"]] as const) {
    const view = await readStudioAssetView(rt, accountId, person, { ...asset, key });
    expect(view.blocks).toContainEqual(expect.objectContaining({ type: "rows", rows: expect.arrayContaining([["Voice model", model]]) }));
  }
});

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
  expect(await readStudioSharedWork(rt.db, accountId, asset)).toEqual([work]);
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
  expect(await readStudioSharedWork(rt.db, accountId, asset)).toEqual([]);
});

test("Make it refuses a missing name and the client's files before it writes, then records the request and queues one make", async () => {
  const { rt } = await accepted();
  const base = { asset: { projectId: "own", type: "brand", key: "brand" }, kind: "brand", name: "Tellgarrow brand", words: null, files: [] } as const;
  await expect(createStudioSharedAsset(rt, accountId, person, { ...base, name: "  " })).rejects.toMatchObject({ code: "name_empty", message: "Give it a name." });
  await expect(createStudioSharedAsset(rt, accountId, person, base)).rejects.toMatchObject({ code: "files_needed", message: "Add the client's files first." });
  expect(await readStudioSharedWork(rt.db, accountId, base.asset)).toEqual([]);
  const files = [{ name: "mark.svg", digest: `sha256:${"a".repeat(64)}`, mediaType: "image/svg+xml", bytes: 2048 }];
  const made = await createStudioSharedAsset(rt, accountId, person, { ...base, files });
  expect(made.work).toMatchObject({ kind: "make", role: "brand", base: null, startedBy: { kind: "shared_request", id: made.requestId }, state: "queued" });
  expect(await readStudioSharedWork(rt.db, accountId, base.asset)).toEqual([made.work]);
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
  expect(await readStudioSharedWork(rt.db, accountId, asset)).toEqual([]);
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

/** A database whose writes to one kind of path fail, to prove that the two writes of one act commit together or not at all. */
class FailingWrites implements StateDatabase {
  constructor(private readonly inner: StateDatabase, private readonly marker: string) { }
  get<T>(path: string): Promise<T | null> { return this.inner.get<T>(path); }
  listActions(accountId: string, productionId?: string) { return this.inner.listActions(accountId, productionId); }
  transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const refuse = (path: string): void => { if (path.includes(this.marker)) throw new Error("write refused"); };
    return this.inner.transaction((tx) => body({ ...tx, create: <V>(path: string, value: V): void => { refuse(path); tx.create(path, value); }, set: <V>(path: string, value: V): void => { refuse(path); tx.set(path, value); } }));
  }
}
const failing = (db: MemoryStateDatabase, marker: string): StudioRuntime => ({ db: new FailingWrites(db, marker), clock, maxClockSkewMs: 0 }) as unknown as StudioRuntime;
const indexOf = (accountOf: string) => `${studioLayerRoot(accountOf, { kind: "project", projectId: "own" })}/agentWorkIndex/current`;

test("Ask for a change commits its note and its work together: a queue that fails leaves no note behind", async () => {
  const { db, rt } = await accepted();
  const state = await readStudioAssetState(db, accountId, asset);
  await expect(askStudioSharedChange(failing(db, "/agentWork/"), accountId, person, { asset, viewDigest: state.viewDigest, body: "Warmer." })).rejects.toThrow("write refused");
  expect((await readStudioAssetState(db, accountId, asset)).notes).toEqual([]);
  expect(await readStudioSharedWork(db, accountId, asset)).toEqual([]);
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Warmer." });
  expect(asked.work?.kind).toBe("queued");
  expect((await readStudioAssetState(db, accountId, asset)).notes).toHaveLength(1);
});

test("Send back commits its decision and its retry work together: a queue that fails leaves the proposal waiting", async () => {
  const { db, rt } = await accepted();
  const first = await readStudioAssetState(db, accountId, asset);
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: first.viewDigest, body: "Make the voice warmer." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  const { proposalId } = await recordStudioSharedAgentOutput(rt, accountId, asked.work.work, { content: cast("v2"), summary: "A warmer voice.", answers: [{ noteId: asked.noteId, body: "Done." }], clientId: "assistant" }, allow);
  const waiting = await readStudioAssetState(db, accountId, asset);
  await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: waiting.viewDigest, body: "Warmer still." });
  const viewDigest = (await readStudioAssetState(db, accountId, asset)).viewDigest;
  await expect(sendBackStudioSharedWork(failing(db, "/agentWork/"), accountId, person, { asset, proposalId, viewDigest })).rejects.toThrow("write refused");
  const after = await readStudioAssetState(db, accountId, asset);
  expect(after.pending?.proposalId).toBe(proposalId);
  expect(after.decision).toBeNull();
  expect(await readStudioSharedWork(db, accountId, asset)).toEqual([]);
  const sent = await sendBackStudioSharedWork(rt, accountId, person, { asset, proposalId, viewDigest });
  expect(sent?.kind).toBe("queued");
  expect((await readStudioAssetState(db, accountId, asset)).pending).toBeNull();
});

test("Make it commits its request and its work together: a request that cannot be written leaves no work behind", async () => {
  const { db, rt } = await accepted();
  const request = { asset: { projectId: "own", type: "brand", key: "brand" }, kind: "brand", name: "Tellgarrow brand", words: null, files: [{ name: "mark.svg", digest: `sha256:${"a".repeat(64)}`, mediaType: "image/svg+xml", bytes: 2048 }] } as const;
  await expect(createStudioSharedAsset(failing(db, "/sharedRequests/"), accountId, person, request)).rejects.toThrow("write refused");
  expect(await readStudioSharedWork(db, accountId, request.asset)).toEqual([]);
  expect(await listStudioSharedWork(db, accountId)).toEqual([]);
  const made = await createStudioSharedAsset(rt, accountId, person, request);
  expect(await listStudioSharedWork(db, accountId)).toEqual([made.work]);
  expect(await readStudioSharedWorkBrief(db, accountId, made.work)).toMatchObject({ kind: "make", role: "brand", notes: [], request: { requestId: made.requestId, kind: "brand", name: "Tellgarrow brand", words: null, files: request.files } });
});

test("a piece of work is answered with exactly the notes it was asked about, and a reply to one never closes another's note", async () => {
  const { db, rt } = await accepted();
  const one = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: (await readStudioAssetState(db, accountId, asset)).viewDigest, body: "Make the voice warmer." });
  const two = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: (await readStudioAssetState(db, accountId, asset)).viewDigest, body: "Make the pace slower." });
  if (one.work?.kind !== "queued" || two.work?.kind !== "queued") throw new Error("expected two pieces of queued work");
  const [first, second] = [one.work.work, two.work.work];
  const output = (noteIds: readonly string[]) => ({ content: cast("v2"), summary: "A warmer voice.", answers: noteIds.map((noteId) => ({ noteId, body: "Done." })), clientId: "assistant" });
  for (const wrong of [[two.noteId], [one.noteId, two.noteId], []]) {
    await expect(recordStudioSharedAgentOutput(rt, accountId, first, output(wrong), allow)).rejects.toMatchObject({ code: "invalid_body" });
  }
  const unchanged = await readStudioAssetState(db, accountId, asset);
  expect(unchanged.pending).toBeNull();
  expect(unchanged.notes.map((item) => item.state)).toEqual(["open", "open"]);
  expect((await readStudioSharedWork(db, accountId, asset)).map((work) => work.workId)).toEqual([first.workId, second.workId]);
  await recordStudioSharedAgentOutput(rt, accountId, first, output([one.noteId]), allow);
  const done = await readStudioAssetState(db, accountId, asset);
  expect(done.notes.map((item) => item.state)).toEqual(["answered", "open"]);
  expect((await readStudioSharedWork(db, accountId, asset)).map((work) => work.workId)).toEqual([second.workId]);
});

test("a piece of work that ends leaves the open index and the list, and its record stays so the same act finds it again", async () => {
  const { db, rt } = await accepted();
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: (await readStudioAssetState(db, accountId, asset)).viewDigest, body: "Make the voice warmer." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  const work = asked.work.work;
  expect((await listStudioSharedWork(db, accountId)).map((item) => item.workId)).toEqual([work.workId]);
  expect(await db.get(indexOf(accountId))).toEqual({ workIds: [work.workId] });
  expect(await readStudioSharedWorkBrief(db, accountId, work)).toMatchObject({ kind: "revise", notes: [{ noteId: asked.noteId, body: "Make the voice warmer." }], request: null });
  const { proposalId } = await recordStudioSharedAgentOutput(rt, accountId, work, { content: cast("v2"), summary: "A warmer voice.", answers: [{ noteId: asked.noteId, body: "Done." }], clientId: "assistant" }, allow);
  expect(await db.get(indexOf(accountId))).toEqual({ workIds: [] });
  expect(await listStudioSharedWork(db, accountId)).toEqual([]);
  expect(await readStudioSharedWorkById(db, accountId, work.workId)).toMatchObject({ state: "done", resultId: proposalId });
  expect(await readStudioSharedWorkById(db, accountId, "swk_unknown")).toBeNull();
  expect(await advanceStudioSharedWork(rt, accountId, { kind: "asset_note", asset, id: asked.noteId })).toMatchObject({ kind: "exists", work: { workId: work.workId, state: "done" } });
});

test("a second Make it for the same new asset on the same version is the first asked again: one request, one piece of work, nothing left waiting", async () => {
  const { rt } = await accepted();
  const request = { asset: { projectId: "own", type: "brand", key: "brand" }, kind: "brand", name: "Tellgarrow brand", words: null, files: [{ name: "mark.svg", digest: `sha256:${"a".repeat(64)}`, mediaType: "image/svg+xml", bytes: 2048 }] } as const;
  const first = await createStudioSharedAsset(rt, accountId, person, request);
  const second = await createStudioSharedAsset(rt, accountId, person, { ...request, name: "Tellgarrow brand, again" });
  expect(second).toEqual(first);
  expect(await listStudioSharedWork(rt.db, accountId)).toEqual([first.work]);
  expect(await readStudioSharedWorkBrief(rt.db, accountId, first.work)).toMatchObject({ request: { requestId: first.requestId, name: "Tellgarrow brand" } });
});

test("work queued on version 1 stays answerable after a person's edit moves the asset to version 2: the answer names the version it was made from, and an older one is refused", async () => {
  const { db, rt } = await accepted();
  const asked = await askStudioSharedChange(rt, accountId, person, { asset, viewDigest: (await readStudioAssetState(db, accountId, asset)).viewDigest, body: "Make the voice warmer." });
  if (asked.work?.kind !== "queued") throw new Error("expected queued work");
  const work = asked.work.work;
  expect(work.base?.revision).toBe(1);
  await writeStudioLayerArtifacts(db, accountId, [{ layer: own, artifactId: "cast", type: "cast", baseRevision: 1, content: cast("edited"), author: person, origin: "human_edit", lineage: { from: "human_input" }, summary: "Version 2" }], { clock });
  const output = (baseRevision: number) => ({ content: cast("v3"), summary: "A warmer voice.", answers: [{ noteId: asked.noteId, body: "Done." }], clientId: "assistant", baseRevision });
  await expect(recordStudioSharedAgentOutput(rt, accountId, work, output(1), allow)).rejects.toMatchObject({ code: "view_changed" });
  expect((await readStudioSharedWork(db, accountId, asset)).map((item) => item.workId)).toEqual([work.workId]);
  const { proposalId } = await recordStudioSharedAgentOutput(rt, accountId, work, output(2), allow);
  expect((await readStudioAssetState(db, accountId, asset)).pending).toMatchObject({ proposalId, writes: [{ baseRevision: 2 }] });
  expect(await readStudioSharedWork(db, accountId, asset)).toEqual([]);
});

test("Make it refuses a kind the project cannot hold before it queues anything, from the shared-assets contract: no intro or ident for a series, no brand for a series", async () => {
  const { rt } = await accepted();
  const series = (await createStudioProject(rt, accountId, person, { createToken: "series-holder", parent: "own", kind: "series", title: "Series" })).projectId;
  const files = [{ name: "mark.svg", digest: `sha256:${"a".repeat(64)}`, mediaType: "image/svg+xml", bytes: 2048 }];
  await expect(createStudioSharedAsset(rt, accountId, person, { asset: { projectId: series, type: "ident", key: "open" }, kind: "intros-idents", name: "Open", words: null, files: [] })).rejects.toMatchObject({ code: "kind_not_here" });
  await expect(createStudioSharedAsset(rt, accountId, person, { asset: { projectId: series, type: "brand", key: "brand" }, kind: "brand", name: "Brand", words: null, files })).rejects.toMatchObject({ code: "kind_not_here" });
  expect(await listStudioSharedWork(rt.db, accountId)).toEqual([]);
  const look = await createStudioSharedAsset(rt, accountId, person, { asset: { projectId: series, type: "direction-book", key: "direction-book" }, kind: "looks-rules", name: "Look", words: null, files: [] });
  expect(look.work).toMatchObject({ kind: "make", state: "queued" });
  const ident = await createStudioSharedAsset(rt, accountId, person, { asset: { projectId: "own", type: "ident", key: "open" }, kind: "intros-idents", name: "Open", words: null, files: [] });
  expect(ident.work).toMatchObject({ kind: "make", state: "queued" });
  expect(studioSharedKindHolders("intros-idents")).toEqual(["client", "brand", "campaign"]);
  expect(studioSharedKindHolders("brand")).toEqual(["client", "brand"]);
  expect(studioSharedKindHolders("sources-rights")).not.toContain("client");
  expect(studioSharedKindHolders("characters-voices")).toContain("series");
  expect(studioSharedKindHolders("characters-voices")).not.toContain("production");
});
