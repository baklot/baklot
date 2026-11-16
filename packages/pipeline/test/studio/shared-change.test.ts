import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { readStudioArtifact, STUDIO_REMOVED_DIGEST, studioPointerRemoved, StudioArtifactRefused, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { readStudioLayerArtifact, studioLayerRoot, writeStudioLayerArtifacts, type StudioLayerWrite } from "../../src/hosted/studio/scope-store.ts";
import { studioScopesPath } from "../../src/hosted/studio/scopes.ts";
import { acceptStudioSharedProposal, answerStudioAssetNote, pinStudioAssetNote, proposeStudioShareUp, proposeStudioSharedChange, readStudioAssetState, sendBackStudioSharedProposal, studioSharedPreview, withdrawStudioAssetNote, type StudioAssetRef } from "../../src/hosted/studio/shared-change.ts";
import { SharedProposalWriteRefused } from "../../src/hosted/studio/shared-proposal-write.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioEffectiveDocument } from "../../src/hosted/studio/effective.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";

const accountId = "shared-owner";
const person: StudioPerson = { kind: "person", accountId };
const seriesId = "shared-series";
const layer = { kind: "series", seriesId } as const;
const asset: StudioAssetRef = { clientId: "own", where: seriesId, type: "canon", key: "style" };
const at = "2026-11-16T12:00:00.000Z";
const clock = () => Date.parse(at);
const canon = (scope: "production" | "series", keys: readonly string[]): Json => ({ schemaVersion: 1, scope, entries: keys.map((key) => ({ key, domain: "style", body: { description: key } })) });
const proposalContent = canon("series", ["motif:shared"]);
const ids = ["episode-a", "episode-b"];
const production = (productionId: string) => ({ accountId, productionId });

async function setup(): Promise<{ db: MemoryStateDatabase; rt: StudioRuntime }> {
 const db = new MemoryStateDatabase();
 for (const productionId of ids) {
  await commissionStudioProduction(db, { ...production(productionId), budgetLimitMicros: 0, policy: studioStarterPolicy(productionId, person, at) }, { clock });
  await db.transaction(async (tx) => { tx.create(studioTitlePath(accountId, productionId), { format: STUDIO_TITLE_FORMAT, title: productionId }); });
 }
 await db.transaction(async (tx) => tx.create(studioScopesPath(accountId), {
  schemaVersion: 1, clients: [], series: [{ seriesId, kind: "series", clientId: "own", title: "Shared series", plannedEpisodes: 10, createdAt: at, createdBy: person }],
  placements: ids.map((productionId) => ({ productionId, clientId: "own", seriesId, placedAt: at, placedBy: person })),
 }));
 return { db, rt: { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, interpreter: null, release: STUDIO_GATE_RELEASE } };
}
async function propose(rt: StudioRuntime, content: Json = proposalContent): Promise<string> {
 const result = await proposeStudioSharedChange(rt, accountId, { asset, maker: { kind: "person" }, summary: "Share the motifs.", writes: [{ layer, artifactId: "canon", type: "canon", baseRevision: null, content }], request: null });
 return result.proposalId;
}
function batch(content: Json, proposalId: string): StudioLayerWrite[] {
 return [{ layer, artifactId: "canon", type: "canon", baseRevision: null, content, author: person, origin: "change_request", proposalId, summary: "Share the motifs." }];
}

/** Pause a caller after its preview and before its final transaction, with no transaction held. */
class BeforeAccept implements StateDatabase {
 private indexReads = 0;
 readonly arrived = Promise.withResolvers<void>();
 constructor(private readonly inner: MemoryStateDatabase, private readonly release: Promise<void>) {}
 async get<T>(path: string): Promise<T | null> {
  if (path.includes("/sharedProposalIndex/") && ++this.indexReads === 2) { this.arrived.resolve(); await this.release; }
  return this.inner.get<T>(path);
 }
 transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> { return this.inner.transaction(body); }
 listActions(account: string, productionId?: string) { return this.inner.listActions(account, productionId); }
}

describe("shared proposal calls and notes", () => {
 test("accept writes once and a second tab receives the recorded revisions", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  const { viewDigest } = await readStudioAssetState(db, accountId, asset);
  const first = await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest });
  const second = await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest });
  expect(second).toEqual(first);
  expect(first.revisions).toHaveLength(1);
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.pointer.revision).toBe(1);
  expect((await readStudioAssetState(db, accountId, asset)).decision?.outcome).toBe("accepted");
 });

 test("open and sent notes hold every accept path until answered or withdrawn", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  let state = await readStudioAssetState(db, accountId, asset);
  const { noteId } = await pinStudioAssetNote(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Keep the light consistent." });
  state = await readStudioAssetState(db, accountId, asset);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest })).rejects.toMatchObject({ code: "notes_open" });
  await expect(writeStudioLayerArtifacts(db, accountId, batch(proposalContent, proposalId), { clock, sharedAsset: asset })).rejects.toBeInstanceOf(SharedProposalWriteRefused);
  expect(await readStudioLayerArtifact(db, accountId, layer, "canon")).toBeNull();
  await answerStudioAssetNote(db, accountId, { asset, noteId, author: person, body: "The same light is specified.", proposalId });
  state = await readStudioAssetState(db, accountId, asset);
  await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest });
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.pointer.digest).toBe(studioDigest(proposalContent));
 });

 test("send back requires a note and a withdrawn note cannot be sent", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  let state = await readStudioAssetState(db, accountId, asset);
  await expect(sendBackStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest })).rejects.toMatchObject({ code: "note_required" });
  const { noteId } = await pinStudioAssetNote(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Change the motif." });
  await withdrawStudioAssetNote(rt, accountId, person, { asset, noteId });
  state = await readStudioAssetState(db, accountId, asset);
  await expect(sendBackStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest })).rejects.toMatchObject({ code: "note_required" });
  const next = await pinStudioAssetNote(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Try a different motif." });
  state = await readStudioAssetState(db, accountId, asset);
  await sendBackStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest });
  const sent = await readStudioAssetState(db, accountId, asset);
  expect(sent.notes.find((item) => item.note.id === next.noteId)?.state).toBe("sent");
  expect(sent.decision?.noteIds).toEqual([next.noteId]);
 });

 test("a sent note holds the next proposal on the same asset", async () => {
  const { db, rt } = await setup();
  const first = await propose(rt);
  let state = await readStudioAssetState(db, accountId, asset);
  const { noteId } = await pinStudioAssetNote(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Keep the original rhythm." });
  state = await readStudioAssetState(db, accountId, asset);
  await sendBackStudioSharedProposal(rt, accountId, person, { asset, proposalId: first, viewDigest: state.viewDigest });
  const next = await propose(rt);
  state = await readStudioAssetState(db, accountId, asset);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId: next, viewDigest: state.viewDigest })).rejects.toMatchObject({ code: "notes_open" });
  await expect(writeStudioLayerArtifacts(db, accountId, batch(proposalContent, next), { clock, sharedAsset: asset })).rejects.toMatchObject({ code: "notes_open" });
  await answerStudioAssetNote(db, accountId, { asset, noteId, author: person, body: "Kept the rhythm.", proposalId: next });
  state = await readStudioAssetState(db, accountId, asset);
  await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId: next, viewDigest: state.viewDigest });
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.pointer.revision).toBe(1);
 });

 test("a conflicting proposal is recorded, previewed as blocked, and cannot be written directly", async () => {
  const { db, rt } = await setup();
  await writeStudioArtifact(db, { ...production(ids[1]!), artifactId: "canon", type: "canon", baseRevision: null, content: canon("production", ["motif:shared"]), author: person, origin: "human_edit", summary: "Own motif" }, { clock });
  const proposalId = await propose(rt);
  const state = await readStudioAssetState(db, accountId, asset);
  expect(state.pending?.proposalId).toBe(proposalId);
  const preview = await studioSharedPreview(rt, accountId, asset, proposalId);
  expect(preview.blocked).toEqual([{ productionId: "episode-b", title: "episode-b", name: "motif:shared" }]);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest })).rejects.toMatchObject({ code: "blocked" });
  await expect(writeStudioLayerArtifacts(db, accountId, batch(proposalContent, proposalId), { clock, sharedAsset: asset })).rejects.toBeInstanceOf(StudioArtifactRefused);
  expect(await readStudioLayerArtifact(db, accountId, layer, "canon")).toBeNull();
 });

 test("a forged accepted decision cannot authorize a direct layer batch", async () => {
  const { db } = await setup();
  const proposalId = "prop_00000000000000000000000000000000";
  const path = `${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposalId}`;
  const fake = { schemaVersion: 1, proposalId, outcome: "accepted", actor: person, at, revisions: [{ layer, artifactId: "canon", revision: 1, digest: studioDigest(proposalContent) }], noteIds: [] };
  await expect(writeStudioLayerArtifacts(db, accountId, batch(proposalContent, proposalId), { clock, sharedAsset: asset, within: async (tx) => tx.create(path, fake) })).rejects.toBeInstanceOf(SharedProposalWriteRefused);
  expect(await db.get(path)).toBeNull();
  expect(await readStudioLayerArtifact(db, accountId, layer, "canon")).toBeNull();
 });

 test("a moved base refuses the old proposal without moving a decision or pointer", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  const old = await readStudioAssetState(db, accountId, asset);
  await writeStudioLayerArtifacts(db, accountId, [{ layer, artifactId: "canon", type: "canon", baseRevision: null, content: canon("series", ["motif:other"]), author: person, origin: "human_edit", summary: "Another change" }], { clock });
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: old.viewDigest })).rejects.toMatchObject({ code: "view_changed" });
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.content).toEqual(canon("series", ["motif:other"]));
  expect((await readStudioAssetState(db, accountId, asset)).decision).toBeNull();
 });

 test("two accepts racing a production edit cannot commit a mixed batch", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  const { viewDigest } = await readStudioAssetState(db, accountId, asset);
  const release = Promise.withResolvers<void>();
  const first = new BeforeAccept(db, release.promise), second = new BeforeAccept(db, release.promise);
  const a = acceptStudioSharedProposal({ ...rt, db: first }, accountId, person, { asset, proposalId, viewDigest });
  const b = acceptStudioSharedProposal({ ...rt, db: second }, accountId, person, { asset, proposalId, viewDigest });
  await Promise.all([first.arrived.promise, second.arrived.promise]);
  await writeStudioArtifact(db, { ...production(ids[0]!), artifactId: "canon", type: "canon", baseRevision: null, content: canon("production", ["motif:local"]), author: person, origin: "human_edit", summary: "Production edit" }, { clock });
  release.resolve();
  const results = await Promise.allSettled([a, b]);
  expect(results.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(await readStudioLayerArtifact(db, accountId, layer, "canon")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "canon" }))?.content).toEqual(canon("production", ["motif:local"]));
  expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposalId}`)).toBeNull();
  expect(await db.get(hostedProductionPath(accountId, ids[1]!))).not.toBeNull();
 });
});

describe("sharing a whole document", () => {
 const look: Json = { schemaVersion: 1, scope: "production", look: "Observational light.", cameraLanguage: ["static"], shotTypes: ["wide_shot"], rules: [], shotDefaults: [] };
 const lookAsset: StudioAssetRef = { clientId: "own", where: seriesId, type: "direction-book", key: "direction-book" };

 async function preparedLook() {
  const fixture = await setup();
  for (const productionId of ids) await writeStudioArtifact(fixture.db, { ...production(productionId), artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  const before = await Promise.all(ids.map((productionId) => readStudioEffectiveDocument(fixture.db, production(productionId), "direction-book")));
  const stage = await readStudioStageView(fixture.rt, production(ids[0]!), person, "direction-book", { reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  const proposal = await proposeStudioShareUp(fixture.rt, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest });
  return { ...fixture, before, proposal };
 }

 test("the whole look moves atomically, keeps history, and a later authored revision is not a tombstone", async () => {
  const { db, rt, before, proposal } = await preparedLook();
  const preview = await studioSharedPreview(rt, accountId, lookAsset, proposal.proposalId);
  expect(preview.productions.map((item) => item.productionId)).toEqual(ids);
  const state = await readStudioAssetState(db, accountId, lookAsset);
  await acceptStudioSharedProposal(rt, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest });
  for (let index = 0; index < ids.length; index++) {
   const address = production(ids[index]!);
   const pointer = await db.get<{ type: "direction-book"; digest: string; revision: number }>(studioArtifactPointerPath(accountId, address.productionId, "direction-book"));
   expect(studioPointerRemoved(pointer)).toBe(true);
   expect(pointer?.digest).toBe(STUDIO_REMOVED_DIGEST);
   expect(pointer?.revision).toBe(2);
   expect(await readStudioArtifact(db, { ...address, artifactId: "direction-book" })).toBeNull();
   expect((await readStudioArtifact(db, { ...address, artifactId: "direction-book", revision: 1 }))?.content).toEqual(look);
   expect(await readStudioArtifact(db, { ...address, artifactId: "direction-book", revision: 2 })).toBeNull();
   const entry = await db.get<{ entries: Record<string, unknown> }>(studioArtifactIndexPath(accountId, address.productionId, "direction-book"));
   expect(entry?.entries["direction-book"]).toBeUndefined();
   expect((await readStudioEffectiveDocument(db, address, "direction-book"))?.digest).toBe(before[index]?.digest);
   const removed = await db.get<{ author: StudioPerson; proposalId: string; digest: string }>(studioArtifactRevisionPath(accountId, address.productionId, "direction-book", 2));
   expect(removed?.author).toEqual(person);
   expect(removed?.proposalId).toBe(proposal.proposalId);
   expect(removed?.digest).toBe(STUDIO_REMOVED_DIGEST);
  }
  const scopes = await db.get<{ schemaVersion: 1; clients: Json[]; series: Json[]; placements: { productionId: string; clientId: string; seriesId: string | null; placedAt: string; placedBy: StudioPerson }[] }>(studioScopesPath(accountId));
  if (scopes === null) throw new Error("missing scopes");
  await db.transaction(async (tx) => tx.set(studioScopesPath(accountId), { ...scopes, placements: scopes.placements.map((entry) => entry.productionId === ids[0] ? { ...entry, seriesId: null } : entry) }));
  const restored = await writeStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book", type: "direction-book", baseRevision: 2, content: look, author: person, origin: "human_edit", summary: "Own look again" }, { clock });
  expect(restored.revision).toBe(3);
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book" }))?.content).toEqual(look);
  const stage = await readStudioStageView(rt, production(ids[0]!), person, "direction-book", { reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  expect(stage.versions.map((version) => version.version)).toEqual([3, 1]);
 });

 test("ordinary writes, unpaired removals and mismatched shared documents cannot remove a look", async () => {
  const { db } = await setup();
  const address = production(ids[0]!);
  await writeStudioArtifact(db, { ...address, artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  const pointerPath = studioArtifactPointerPath(accountId, address.productionId, "direction-book");
  const indexPath = studioArtifactIndexPath(accountId, address.productionId, "direction-book");
  const beforePointer = await db.get(pointerPath);
  const beforeIndex = await db.get(indexPath);
  const proposalId = "prop_00000000000000000000000000000000";
  const removal = { layer: { kind: "production" as const, productionId: address.productionId }, artifactId: "direction-book", type: "direction-book" as const, baseRevision: 1, author: person, proposalId, remove: true as const };
  await expect(writeStudioArtifact(db, { ...address, artifactId: "direction-book", type: "direction-book", baseRevision: 1, content: null, digest: STUDIO_REMOVED_DIGEST, author: person, origin: "human_edit", summary: "Bad removal" }, { clock })).rejects.toBeInstanceOf(StudioArtifactRefused);
  await expect(writeStudioLayerArtifacts(db, accountId, [removal], { clock, sharedAsset: lookAsset })).rejects.toBeInstanceOf(StudioArtifactRefused);
  const different = { ...look as Record<string, Json>, scope: "series", look: "Different light." };
  const destination: StudioLayerWrite = { layer, artifactId: "direction-book", type: "direction-book", baseRevision: null, content: different, author: person, origin: "change_request", proposalId, summary: "Different look" };
  await expect(writeStudioLayerArtifacts(db, accountId, [destination, removal], { clock, sharedAsset: lookAsset })).rejects.toBeInstanceOf(StudioArtifactRefused);
  expect((await readStudioArtifact(db, { ...address, artifactId: "direction-book" }))?.content).toEqual(look);
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect(await db.get(pointerPath)).toEqual(beforePointer);
  expect(await db.get(indexPath)).toEqual(beforeIndex);
  expect(await db.get(studioArtifactRevisionPath(accountId, address.productionId, "direction-book", 2))).toBeNull();
 });

 test("a production edit racing two whole-document accepts leaves every other layer untouched", async () => {
  const { db, rt, proposal } = await preparedLook();
  const state = await readStudioAssetState(db, accountId, lookAsset);
  const release = Promise.withResolvers<void>();
  const first = new BeforeAccept(db, release.promise), second = new BeforeAccept(db, release.promise);
  const input = { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest };
  const a = acceptStudioSharedProposal({ ...rt, db: first }, accountId, person, input);
  const b = acceptStudioSharedProposal({ ...rt, db: second }, accountId, person, input);
  await Promise.all([first.arrived.promise, second.arrived.promise]);
  const changed = { ...look as Record<string, Json>, look: "A newly chosen light." };
  await writeStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book", type: "direction-book", baseRevision: 1, content: changed, author: person, origin: "human_edit", summary: "Revise the look" }, { clock });
  release.resolve();
  const outcomes = await Promise.allSettled([a, b]);
  expect(outcomes.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book" }))?.content).toEqual(changed);
  expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.content).toEqual(look);
  expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 });
});
