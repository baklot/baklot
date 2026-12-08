import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";
import { describe, expect, test } from "bun:test";
import type { StudioAssetRef } from "../../../core/src/studio/asset-ref.ts";
import type { StudioProjects } from "../../../core/src/studio/projects.ts";
import type { SharedProposal } from "../../../core/src/studio/shared-proposal.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { JSON_VALUE_PAGE_BYTES, publishJsonValue } from "../../src/hosted/state-values.ts";
import { readStudioArtifact, STUDIO_REMOVED_DIGEST, studioPointerRemoved, StudioArtifactConflict, StudioArtifactRefused, writeStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioProductionScope, type StudioPerson, type StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { readStudioLayerArtifact, studioLayerRoot, studioLayerStateScope, writeStudioLayerArtifacts, type StudioLayerWrite } from "../../src/hosted/studio/scope-store.ts";
import { readStudioProjects, studioProjectsPath } from "../../src/hosted/studio/projects.ts";
import { PLAN_ARTIFACT } from "../../src/hosted/studio/controller-core.ts";
import { seedStudioStarter, STUDIO_STARTER } from "../../src/hosted/studio/starter.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { readStudioSharedAssetIndex, studioSharedAssetIndexPath } from "../../src/hosted/studio/shared-asset-index.ts";
import { acceptStudioSharedProposal, answerStudioAssetNote, pinStudioAssetNote, proposeStudioShareUp, proposeStudioSharedChange, readStudioAssetState, readStudioSharedCall, recoverStudioSharedRecompiles, sendBackStudioSharedProposal, studioSharedPreview, studioSharedStageLinks, withdrawStudioAssetNote, type StudioAssetState } from "../../src/hosted/studio/shared-change.ts";
import { bindStudioSharedAssets, SharedProposalWriteRefused, studioSharedAssetDelta, type StudioSharedAssetDelta } from "../../src/hosted/studio/shared-proposal-write.ts";
import { readStudioSharedLibrary } from "../../src/hosted/studio/shared-views.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioEffectiveDocument } from "../../src/hosted/studio/effective.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { approveReleaseFreeze } from "./fixtures/release-approval.ts";

const accountId = "shared-owner";
const person: StudioPerson = { kind: "person", accountId };
const seriesId = "shared-series";
const layer = { kind: "project", projectId: seriesId } as const;
const asset: StudioAssetRef = { projectId: seriesId, type: "canon", key: "style" };
const at = "2026-11-16T12:00:00.000Z";
const clock = () => Date.parse(at);
const canon = (scope: "production" | "series", keys: readonly string[]): Json => ({ schemaVersion: 1, scope: scope === "series" ? "project" : scope, entries: keys.map((key) => ({ key, domain: "style", body: { description: key } })) });
const proposalContent = canon("series", ["motif:shared"]);
const referenceAsset: StudioAssetRef = { projectId: seriesId, type: "references", key: "references" };
const referenceContent: Json = { schemaVersion: 1, scope: "project", seriesId, entries: [{ id: "source-one", claim: "A source", classification: "external_fact", location: "A location", revisionOrDigest: "Version 1", supportingPassage: "A passage", sourceAccess: "opened", useLimit: "Use with attribution" }] };
const referenceWrites = [{ layer, artifactId: "references", type: "references" as const, baseRevision: null, content: referenceContent }];
const ids = ["episode-a", "episode-b"];
const production = (productionId: string) => ({ accountId, productionId });
/** The accept digest the owner's page shows for this state: Accept binds to it. */
const acceptDigestOf = async (rt: StudioRuntime, item: StudioAssetRef, state: StudioAssetState): Promise<string> => (await readStudioSharedCall(rt, accountId, item, state))?.acceptDigest ?? "no-call";

/** The recompile journal of one asset: a document per asset, in the asset's project layer (F2). */
const recompileJournal = (item: StudioAssetRef): string => `${studioLayerRoot(accountId, { kind: "project", projectId: item.projectId })}/sharedRecompiles/${Buffer.from(`${item.type}/${item.key}`, "utf8").toString("base64url")}`;
/**
 * A database whose transactions fail while they write one production's plan pointer, so that production's recompile
 * fails. Every other read and write passes. `disarm` lifts the fault.
 */
function failingPlanWrites(db: MemoryStateDatabase, productionId: string): { readonly db: StateDatabase; disarm(): void } {
 const path = studioArtifactPointerPath(accountId, productionId, PLAN_ARTIFACT);
 let armed = true;
 const guard = (target: string): void => {
  if (armed && target === path) throw new Error(`the plan of ${productionId} would not write`);
 };
 return {
  db: {
   get: db.get.bind(db),
   listActions: db.listActions.bind(db),
   transaction: <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => db.transaction((tx) => body({
    get: tx.get.bind(tx),
    create: (target, value) => { guard(target); tx.create(target, value); },
    set: (target, value) => { guard(target); tx.set(target, value); },
    delete: (target) => { guard(target); tx.delete(target); },
   })),
  },
  disarm: () => { armed = false; },
 };
}

/**
 * Two starter productions in the starter series, whose plans compile, so a plan write can be made to fail. The first
 * episode's state moves on to the second episode, as the shared preview's world does, so the two episode states do not conflict.
 */
async function starterSetup(): Promise<{ db: MemoryStateDatabase; rt: StudioRuntime }> {
 const db = new MemoryStateDatabase();
 await seedStudioStarter(db, { accountId, productionId: ids[0]! }, person, { clock });
 await db.transaction(async (tx) => tx.create(studioTitlePath(accountId, ids[0]!), { format: STUDIO_TITLE_FORMAT, title: ids[0]! }));
 const episode = await readStudioArtifact(db, { accountId, productionId: ids[0]!, artifactId: "series-state" });
 if (episode === null || episode.content === null || typeof episode.content !== "object" || Array.isArray(episode.content)) throw new Error("the starter has no episode state");
 await writeStudioLayerArtifacts(db, accountId, [{ lineage: { from: "human_input" }, layer: starterLayer, artifactId: "series-state/1", type: "series-state", baseRevision: null, content: episode.content, author: person, origin: "human_edit", summary: "Lock episode one" }], { clock });
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, accountId, productionId: ids[0]!, artifactId: "series-state", type: "series-state", baseRevision: episode.pointer.revision, content: { ...episode.content, episodeNumber: 2, inheritance: { kind: "locked", digest: episode.pointer.digest } }, author: person, origin: "human_edit", summary: "Make this the second episode" }, { clock });
 await seedStudioStarter(db, { accountId, productionId: ids[1]! }, person, { clock });
 await db.transaction(async (tx) => tx.create(studioTitlePath(accountId, ids[1]!), { format: STUDIO_TITLE_FORMAT, title: ids[1]! }));
 return { db, rt: { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, release: STUDIO_GATE_RELEASE() } };
}
const starterLayer = { kind: "project", projectId: STUDIO_STARTER.series.seriesId } as const;
const starterCanon: StudioAssetRef = { projectId: STUDIO_STARTER.series.seriesId, type: "canon", key: "style" };
const starterReference: StudioAssetRef = { projectId: STUDIO_STARTER.series.seriesId, type: "references", key: "references" };
const starterMotif: Json = { key: "motif:shared-light", domain: "style", body: { description: "Light returns in every episode." } };
const starterCanonWith = (motif: Json): Json => {
 const canon = STUDIO_STARTER.series.canon;
 if (canon === null || typeof canon !== "object" || Array.isArray(canon) || !("entries" in canon) || !Array.isArray(canon.entries)) throw new Error("the starter canon has no entries");
 return { schemaVersion: 1, scope: "project", entries: [...canon.entries, motif] };
};
const starterReferences: Json = { schemaVersion: 1, scope: "project", seriesId: STUDIO_STARTER.series.seriesId, entries: [{ id: "source-one", claim: "A source", classification: "external_fact", location: "A location", revisionOrDigest: "Version 1", supportingPassage: "A passage", sourceAccess: "opened", useLimit: "Use with attribution" }] };

async function setup(): Promise<{ db: MemoryStateDatabase; rt: StudioRuntime }> {
 const db = new MemoryStateDatabase();
 for (const productionId of ids) {
  await commissionStudioProduction(db, { ...production(productionId), budgetLimitMicros: 0, policy: studioStarterPolicy(productionId, person, at) }, { clock });
  await db.transaction(async (tx) => { tx.create(studioTitlePath(accountId, productionId), { format: STUDIO_TITLE_FORMAT, title: productionId }); });
 }
 await db.transaction(async (tx) => tx.create(studioProjectsPath(accountId), {
  schemaVersion: 1, projects: [{ projectId: seriesId, kind: "series", parentId: "own", label: null, title: "Shared series", plannedEpisodes: 10, createdAt: at, createdBy: person }],
  placements: ids.map((productionId) => ({ productionId, projectId: seriesId, placedAt: at, placedBy: person })),
 }));
 return { db, rt: { db, clock, leaseMs: 60_000, maxClockSkewMs: 1_000, isProven: () => false, agentReadiness: fixedAgentReadiness(), interpreter: null, release: STUDIO_GATE_RELEASE() } };
}
async function propose(rt: StudioRuntime, content: Json = proposalContent): Promise<string> {
 const result = await proposeStudioSharedChange(rt, accountId, { asset, maker: { kind: "person" }, summary: "Share the motifs.", writes: [{ layer, artifactId: "canon", type: "canon", baseRevision: null, content }], request: null });
 return result.proposalId;
}
function batch(content: Json, proposalId: string): StudioLayerWrite[] {
 return [{ lineage: { from: "no_recording_content" }, layer, artifactId: "canon", type: "canon", baseRevision: null, content, author: person, origin: "change_request", proposalId, summary: "Share the motifs." }];
}

/** Pause a caller after its preview and before its final transaction, with no transaction held. */
class BeforeAccept implements StateDatabase {
 private indexReads = 0;
 readonly arrived = Promise.withResolvers<void>();
 constructor(private readonly inner: MemoryStateDatabase, private readonly release: Promise<void>) { }
 async get<T>(path: string): Promise<T | null> {
  if (path.includes("/sharedProposalIndex/") && ++this.indexReads === 2) { this.arrived.resolve(); await this.release; }
  return this.inner.get<T>(path);
 }
 transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> { return this.inner.transaction(body); }
 listActions(account: string, productionId?: string) { return this.inner.listActions(account, productionId); }
}

/** Roll back the first artifact mutation and resume its transaction outside the store lock. */
class BeforeArtifactCommit implements StateDatabase {
 private readonly pause = new Error("pause before artifact mutation");
 readonly arrived = Promise.withResolvers<void>();
 constructor(private readonly inner: MemoryStateDatabase, private readonly release: Promise<void>) { }
 get<T>(path: string): Promise<T | null> { return this.inner.get<T>(path); }
 listActions(account: string, productionId?: string) { return this.inner.listActions(account, productionId); }
 async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  const beforeMutation = (path: string): void => {
   if (path.includes("/artifacts/") || path.includes("/artifactIndex/") || path.includes("/studioArtifacts/") || path.includes("/studioArtifactIndex/")) throw this.pause;
  };
  try {
   return await this.inner.transaction((tx) => body({
    get: <V>(path: string) => tx.get<V>(path),
    create: (path, value) => { beforeMutation(path); tx.create(path, value); },
    set: (path, value) => { beforeMutation(path); tx.set(path, value); },
    delete: (path) => { beforeMutation(path); tx.delete(path); },
   }));
  } catch (error) {
   if (error !== this.pause) throw error;
   this.arrived.resolve();
   await this.release;
   return this.inner.transaction(body);
  }
 }
}

class AfterPreflight implements StateDatabase {
 private reads = 0;
 readonly arrived = Promise.withResolvers<void>();
 constructor(private readonly inner: MemoryStateDatabase, private readonly release: Promise<void>) { }
 async get<T>(path: string): Promise<T | null> {
  if (path.includes("/sharedProposals/")) this.reads++;
  return this.inner.get<T>(path);
 }
 async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  if (this.reads >= 2) { this.reads = 0; this.arrived.resolve(); await this.release; }
  return this.inner.transaction(body);
 }
 listActions(account: string, productionId?: string) { return this.inner.listActions(account, productionId); }
}

const product = (id: string, scope: "client" | "production"): Json => ({ schemaVersion: 1, scope: scope === "client" ? "project" : scope, id, name: id, size: { widthMm: 120, heightMm: 400, depthMm: 160, tolerancePercent: 5, source: "Measured" }, model: null, photos: [], finishes: [], mustShow: [], neverShow: [] });

test("a connected agent's fence shares the transaction that creates its proposal and note answer", async () => {
 const { db, rt } = await setup();
 const state = await readStudioAssetState(db, accountId, referenceAsset);
 const { noteId } = await pinStudioAssetNote(rt, accountId, person, { asset: referenceAsset, viewDigest: state.viewDigest, body: "Check the source." });
 const transactions: { tx: StateTransaction; created: string[] }[] = [];
 const probe: StateDatabase = {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => {
   const created: string[] = [];
   const wrapped: StateTransaction = {
    get: tx.get.bind(tx),
    create: (path, value) => { created.push(path); tx.create(path, value); },
    set: tx.set.bind(tx),
    delete: tx.delete.bind(tx),
   };
   transactions.push({ tx: wrapped, created });
   return body(wrapped);
  }),
 };
 let checked: Pick<StateTransaction, "get"> | undefined;
 const maker = { kind: "agent", role: "fact-checker", executor: "connected", model: null, clientId: "assistant" } as const;
 const proposal = await proposeStudioSharedChange({ ...rt, db: probe }, accountId, {
  asset: referenceAsset, maker, summary: "Add a reference", writes: referenceWrites, request: null,
  answers: [{ noteId, body: "The source is checked." }],
 }, async (tx) => { checked = tx; });
 const root = studioLayerRoot(accountId, layer);
 const transaction = transactions.find((entry) => entry.created.includes(`${root}/sharedProposals/${proposal.proposalId}`));
 expect(transaction).toBeDefined();
 expect(checked).toBe(transaction?.tx);
 expect(transaction?.created).toContain(`${root}/assetNoteAnswers/${noteId}`);
 expect(await db.get(`${root}/sharedProposals/${proposal.proposalId}`)).toMatchObject({ proposalId: proposal.proposalId, maker });
 expect(await db.get(`${root}/assetNoteAnswers/${noteId}`)).toMatchObject({ proposalId: proposal.proposalId });
});

test("a failed connected-agent fence propagates unchanged and creates no proposal or answer", async () => {
 const { db, rt } = await setup();
 const state = await readStudioAssetState(db, accountId, referenceAsset);
 const { noteId } = await pinStudioAssetNote(rt, accountId, person, { asset: referenceAsset, viewDigest: state.viewDigest, body: "Check the source." });
 const root = studioLayerRoot(accountId, layer);
 const indexPath = `${root}/sharedProposalIndex/${Buffer.from("references/references", "utf8").toString("base64url")}`;
 const assetIndexPath = studioSharedAssetIndexPath(accountId, seriesId);
 const beforeIndex = await db.get(indexPath);
 const beforeAssetIndex = await db.get(assetIndexPath);
 const before = db.exportDocuments();
 const authoritativeWrites: string[] = [];
 const probe: StateDatabase = {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => {
   const record = (path: string) => {
    if (path.startsWith(`${root}/sharedProposals/`) || path === indexPath || path === assetIndexPath || path === `${root}/assetNoteAnswers/${noteId}`) authoritativeWrites.push(path);
   };
   return body({
    get: tx.get.bind(tx),
    create: (path, value) => { record(path); tx.create(path, value); },
    set: (path, value) => { record(path); tx.set(path, value); },
    delete: tx.delete.bind(tx),
   });
  }),
 };
 const error = new Error("fence failed");
 const maker = { kind: "agent", role: "fact-checker", executor: "connected", model: null, clientId: "assistant" } as const;
 await expect(proposeStudioSharedChange({ ...rt, db: probe }, accountId, {
  asset: referenceAsset, maker, summary: "Add a reference", writes: referenceWrites, request: null,
  answers: [{ noteId, body: "The source is checked." }],
 }, async () => { throw error; })).rejects.toBe(error);
 expect(authoritativeWrites).toEqual([]);
 expect(db.exportDocuments()).toEqual(before);
 expect((await readStudioAssetState(db, accountId, referenceAsset)).pending).toBeNull();
 expect(await db.get(indexPath)).toEqual(beforeIndex);
 expect(await db.get(assetIndexPath)).toEqual(beforeAssetIndex);
 expect(await db.get(`${root}/assetNoteAnswers/${noteId}`)).toBeNull();
});

test("a connected grant revoked between publication batches stops further pages and the proposal", async () => {
 const { db, rt } = await setup();
 const authorityPath = "testAuthority/current";
 await db.transaction(async (tx) => { tx.set(authorityPath, { allowed: true }); });
 let pageBatches = 0;
 const probe: StateDatabase = {
  get: db.get.bind(db), listActions: db.listActions.bind(db),
  transaction: async (body) => {
   let wrotePage = false;
   const result = await db.transaction((tx) => body({
    ...tx, create: (path, value) => { if (path.includes("/stateValues/") && path.includes("/pages/")) wrotePage = true; tx.create(path, value); },
   }));
   if (wrotePage && ++pageBatches === 1) await db.transaction(async (tx) => { tx.set(authorityPath, { allowed: false }); });
   return result;
  },
 };
 const maker = { kind: "agent", role: "fact-checker", executor: "connected", model: null, clientId: "assistant" } as const;
 const content: Json = { schemaVersion: 1, scope: "project", seriesId, entries: [{ id: "source-one", claim: "A source", classification: "external_fact", location: "A location", revisionOrDigest: "Version 1", supportingPassage: "x".repeat(JSON_VALUE_PAGE_BYTES * 33), sourceAccess: "opened", useLimit: "Use with attribution" }] };
 await expect(proposeStudioSharedChange({ ...rt, db: probe }, accountId, {
  asset: referenceAsset, maker, summary: "Add a reference", writes: [{ ...referenceWrites[0]!, content }], request: null,
 }, async (tx) => {
  if ((await tx.get<{ allowed: boolean }>(authorityPath))?.allowed !== true) throw new Error("grant revoked");
 })).rejects.toThrow("grant revoked");
 const added = [...db.exportDocuments().keys()].filter((path) => path.includes("/stateValues/"));
 expect(pageBatches).toBe(1);
 expect(added.filter((path) => path.includes("/pages/"))).toHaveLength(32);
 expect(added.filter((path) => !path.includes("/pages/"))).toHaveLength(0);
 expect((await readStudioAssetState(db, accountId, referenceAsset)).pending).toBeNull();
});

test("a connected agent without a fence is refused before any database read", async () => {
 const { db, rt } = await setup();
 let reads = 0, transactions = 0;
 const probe: StateDatabase = {
  get: (path) => { reads++; return db.get(path); },
  listActions: db.listActions.bind(db),
  transaction: (body) => { transactions++; return db.transaction(body); },
 };
 const maker = { kind: "agent", role: "fact-checker", executor: "connected", model: null, clientId: "assistant" } as const;
 await expect(proposeStudioSharedChange({ ...rt, db: probe }, accountId, {
  asset: referenceAsset, maker, summary: "Add a reference", writes: referenceWrites, request: null,
 })).rejects.toThrow("requires an access fence");
 expect(reads).toBe(0);
 expect(transactions).toBe(0);
 expect((await readStudioAssetState(db, accountId, referenceAsset)).pending).toBeNull();
});

test("person and hosted-agent proposals do not require a connected-agent fence", async () => {
 for (const maker of [
  { kind: "person" } as const,
  { kind: "agent", role: "fact-checker", executor: "hosted", model: null, clientId: null } as const,
 ]) {
  const { db, rt } = await setup();
  const proposal = await proposeStudioSharedChange(rt, accountId, { asset: referenceAsset, maker, summary: "Add a reference", writes: referenceWrites, request: null });
  expect((await readStudioAssetState(db, accountId, referenceAsset)).pending?.proposalId).toBe(proposal.proposalId);
 }
});

test("proposals atomically register their assets in the owning project's index", async () => {
 const { db, rt } = await setup();
 await Promise.all([
  propose(rt),
  proposeStudioSharedChange(rt, accountId, { asset: referenceAsset, maker: { kind: "person" }, summary: "Add a reference", writes: referenceWrites, request: null }),
 ]);
 const latest = await proposeStudioSharedChange(rt, accountId, { asset: referenceAsset, maker: { kind: "person" }, summary: "Another proposal", writes: referenceWrites, request: null });
 expect(await readStudioSharedAssetIndex(db, accountId, seriesId)).toEqual([asset, referenceAsset]);
 expect(await readStudioSharedAssetIndex(db, accountId, "own")).toEqual([]);
 expect(await readStudioSharedAssetIndex(db, "another-owner", seriesId)).toEqual([]);
 expect((await readStudioAssetState(db, accountId, referenceAsset)).pending?.proposalId).toBe(latest.proposalId);
});

test("a failed asset index mutation rolls back the proposal and its proposal index", async () => {
 const { db, rt } = await setup();
 const indexPath = studioSharedAssetIndexPath(accountId, seriesId);
 const proposalIndex = `${studioLayerRoot(accountId, layer)}/sharedProposalIndex/${Buffer.from("references/references", "utf8").toString("base64url")}`;
 const proposals: string[] = [];
 const probe: StateDatabase = {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
   get: tx.get.bind(tx),
   create: (path, value) => {
    if (path.includes("/sharedProposals/")) proposals.push(path);
    tx.create(path, value);
    if (path === indexPath) throw new Error("injected index failure");
   },
   set: (path, value) => {
    tx.set(path, value);
    if (path === indexPath) throw new Error("injected index failure");
   },
   delete: tx.delete.bind(tx),
  })),
 };
 await expect(proposeStudioSharedChange({ ...rt, db: probe }, accountId, { asset: referenceAsset, maker: { kind: "person" }, summary: "Add a reference", writes: referenceWrites, request: null })).rejects.toThrow("injected index failure");
 expect(proposals).toHaveLength(1);
 expect(await db.get(proposals[0]!)).toBeNull();
 expect(await db.get(proposalIndex)).toBeNull();
 expect(await db.get(indexPath)).toBeNull();
});

test("the discovery index counts toward the proposal transaction's document budget", async () => {
 const { db, rt } = await setup();
 const root = studioLayerRoot(accountId, layer);
 const notes = Array.from({ length: 62 }, (_, index) => ({ noteId: `note_${index}`, body: "Answered." }));
 await db.transaction(async (tx) => {
  for (const note of notes) tx.create(`${root}/assetNotes/${note.noteId}`, {
   schemaVersion: 1, id: note.noteId, asset: referenceAsset, madeOn: null, author: person, body: "Please answer.", createdAt: at,
  });
  tx.create(`${root}/assetNoteIndex/${Buffer.from("references/references", "utf8").toString("base64url")}`, { noteIds: notes.map((note) => note.noteId) });
 });
 const input = { asset: referenceAsset, maker: { kind: "person" as const }, summary: "Add a reference", writes: referenceWrites, request: null, answers: notes };
 await expect(proposeStudioSharedChange(rt, accountId, input)).rejects.toThrow("state mutation exceeds 64 document budget");
 expect(await readStudioSharedAssetIndex(db, accountId, seriesId)).toEqual([]);
 expect(await db.get(`${root}/assetNoteAnswers/${notes[0]!.noteId}`)).toBeNull();
 await proposeStudioSharedChange(rt, accountId, { ...input, answers: [] });
 const result = await proposeStudioSharedChange(rt, accountId, input);
 expect(await db.get(`${root}/assetNoteAnswers/${notes[0]!.noteId}`)).toMatchObject({ proposalId: result.proposalId });
 expect(await db.get(`${root}/assetNoteAnswers/${notes.at(-1)!.noteId}`)).toMatchObject({ proposalId: result.proposalId });
});

test("an unknown agent role is refused before the proposal index is written", async () => {
 const { db, rt } = await setup();
 const existing = await proposeStudioSharedChange(rt, accountId, { asset: referenceAsset, maker: { kind: "person" }, summary: "Add a reference", writes: referenceWrites, request: null });
 const indexPath = `${studioLayerRoot(accountId, layer)}/sharedProposalIndex/${Buffer.from("references/references", "utf8").toString("base64url")}`;
 const before = await db.get(indexPath);
 expect(before).toEqual({ proposalIds: [existing.proposalId] });
 let indexWrites = 0;
 const probe: StateDatabase = {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
   get: tx.get.bind(tx),
   create: (path, value) => { if (path === indexPath) indexWrites++; tx.create(path, value); },
   set: (path, value) => { if (path === indexPath) indexWrites++; tx.set(path, value); },
   delete: (path) => { if (path === indexPath) indexWrites++; tx.delete(path); },
  })),
 };
 await expect(proposeStudioSharedChange({ ...rt, db: probe }, accountId, { asset: referenceAsset, maker: { kind: "agent", role: "not-a-role" as never, executor: "hosted", model: null, clientId: null }, summary: "Add a reference", writes: referenceWrites, request: null })).rejects.toMatchObject({ code: "invalid_document" });
 expect(indexWrites).toBe(0);
 expect(await db.get(indexPath)).toEqual(before);
 expect((await readStudioAssetState(db, accountId, referenceAsset)).pending?.proposalId).toBe(existing.proposalId);
});

test("a registered agent maker role round-trips through the shared proposal", async () => {
 const { db, rt } = await setup();
 const maker = { kind: "agent", role: "fact-checker", executor: "hosted", model: null, clientId: null } as const;
 const result = await proposeStudioSharedChange(rt, accountId, { asset: referenceAsset, maker, summary: "Add a reference", writes: referenceWrites, request: null });
 const root = studioLayerRoot(accountId, layer);
 expect(await db.get(`${root}/sharedProposals/${result.proposalId}`)).toMatchObject({ proposalId: result.proposalId, maker });
 const pending = (await readStudioAssetState(db, accountId, referenceAsset)).pending;
 expect(pending?.proposalId).toBe(result.proposalId);
 expect(pending?.maker).toEqual(maker);
});

test("proposal identity cannot authorize another product or a second cast member", async () => {
 const { db, rt } = await setup();
 const client = { kind: "project" as const, projectId: "own" };
 const lampA: StudioAssetRef = { projectId: "own", type: "product", key: "lamp-a" };
 const lampB: StudioAssetRef = { ...lampA, key: "lamp-b" };
 const state = await readStudioAssetState(db, accountId, lampB);
 await pinStudioAssetNote(rt, accountId, person, { asset: lampB, viewDigest: state.viewDigest, body: "Do not change this lamp." });
 await expect(proposeStudioSharedChange(rt, accountId, { asset: lampA, maker: { kind: "person" }, summary: "Change a lamp", writes: [{ layer: client, artifactId: "product/lamp-b", type: "product", baseRevision: null, content: product("lamp-b", "client") }], request: null })).rejects.toMatchObject({ code: "invalid_document" });
 expect((await readStudioAssetState(db, accountId, lampA)).pending).toBeNull();
 await expect(proposeStudioSharedChange(rt, accountId, { asset: lampA, maker: { kind: "system", component: "studio.share" }, summary: "Pretend to share", writes: [{ layer: client, artifactId: "product/lamp-a", type: "product", baseRevision: null, content: product("lamp-a", "client") }], request: null })).rejects.toMatchObject({ code: "invalid_document" });
 expect((await readStudioAssetState(db, accountId, lampA)).pending).toBeNull();
 const narrator: StudioAssetRef = { projectId: seriesId, type: "cast", key: "narrator" };
 const cast: Json = { schemaVersion: 1, members: [{ role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" }, { role: "character", id: "other", name: "Other", visualIdentity: "A person." }] };
 await expect(proposeStudioSharedChange(rt, accountId, { asset: narrator, maker: { kind: "person" }, summary: "Change a voice", writes: [{ layer, artifactId: "cast", type: "cast", baseRevision: null, content: cast }], request: null })).rejects.toMatchObject({ code: "invalid_document" });
 const other: Json = { role: "character", id: "other", name: "Other", visualIdentity: "A person." };
 await writeStudioLayerArtifacts(db, accountId, [{ lineage: { from: "human_input" }, layer, artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [other] }, author: person, origin: "human_edit", summary: "Existing character" }], { clock });
 const legitimate = await proposeStudioSharedChange(rt, accountId, { asset: narrator, maker: { kind: "person" }, summary: "Add a voice", writes: [{ layer, artifactId: "cast", type: "cast", baseRevision: 1, content: cast }], request: null });
 expect(legitimate.proposalId).toMatch(/^prop_/);
});

test("a forged system proposal cannot copy a production from another client tree", async () => {
 const { db } = await setup();
 const sourceId = ids[1]!;
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 const sourceContent: Json = { schemaVersion: 1, members: [narrator] };
 const residual: Json = { schemaVersion: 1, members: [] };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(sourceId), artifactId: "cast", type: "cast", baseRevision: null, content: sourceContent, author: person, origin: "human_edit", summary: "Cast" }, { clock });
 const original = await readStudioArtifact(db, { ...production(sourceId), artifactId: "cast" });
 if (original === null) throw new Error("missing source cast");
 const foreignClient = "p_zzzzzzzzzzzzzzzzzzzzzzzzzz";
 await db.transaction(async (tx) => {
  const projects = await tx.get<StudioProjects>(studioProjectsPath(accountId));
  if (projects === null) throw new Error("missing projects");
  tx.set(studioProjectsPath(accountId), {
   ...projects,
   projects: [...projects.projects, { projectId: foreignClient, kind: "client", title: "Other client", parentId: null, label: null, plannedEpisodes: null, createdAt: at, createdBy: person }],
   placements: projects.placements.map((entry) => entry.productionId === sourceId ? { ...entry, projectId: foreignClient } : entry),
  });
 });
 const targetValue = await publishJsonValue(db, studioLayerStateScope(accountId, layer), "studio-document", sourceContent);
 const sourceValue = await publishJsonValue(db, studioProductionScope(accountId, sourceId), "studio-document", residual);
 const filed: StudioAssetRef = { projectId: seriesId, type: "cast", key: "narrator" };
 const proposalId = "prop_00000000000000000000000000000003";
 const sourceLayer = { kind: "production" as const, productionId: sourceId };
 const root = studioLayerRoot(accountId, layer);
 await db.transaction(async (tx) => tx.create(`${root}/sharedProposals/${proposalId}`, {
  schemaVersion: 1, proposalId, asset: filed, maker: { kind: "system", component: "studio.share" }, summary: "Forged cross-client share", request: null, createdAt: at,
  writes: [
   { layer, artifactId: "cast", type: "cast", baseRevision: null, baseDigest: null, after: targetValue.digest },
   { layer: sourceLayer, artifactId: "cast", type: "cast", baseRevision: original.pointer.revision, baseDigest: original.pointer.digest, after: sourceValue.digest },
  ],
 }));
 const writes: StudioLayerWrite[] = [
  { lineage: { from: "no_recording_content" }, layer, artifactId: "cast", type: "cast", baseRevision: null, content: sourceContent, author: person, origin: "change_request", proposalId, summary: "Forged cross-client share" },
  { lineage: { from: "no_recording_content" }, layer: sourceLayer, artifactId: "cast", type: "cast", baseRevision: original.pointer.revision, content: residual, author: person, origin: "change_request", proposalId, summary: "Forged cross-client share" },
 ];
 await expect(writeStudioLayerArtifacts(db, accountId, writes, { clock, sharedAsset: filed })).rejects.toMatchObject({ code: "invalid_document" });
 expect(await readStudioLayerArtifact(db, accountId, layer, "cast")).toBeNull();
 expect((await readStudioArtifact(db, { ...production(sourceId), artifactId: "cast" }))?.pointer).toEqual(original.pointer);
 expect(await db.get(`${root}/sharedProposalDecisions/${proposalId}`)).toBeNull();
});

test("sharing multiple cast entries preserves the batch and every asset's note gate", async () => {
 const { db, rt } = await setup();
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 const actor: Json = { role: "character", id: "actor", name: "Actor", visualIdentity: "A worker." };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator, actor] }, author: person, origin: "human_edit", summary: "Cast" }, { clock });
 const original = await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "cast" });
 if (original === null) throw new Error("missing original cast");
 const actorAsset: StudioAssetRef = { projectId: seriesId, type: "cast", key: "actor" };
 const actorState = await readStudioAssetState(db, accountId, actorAsset);
 const note = await pinStudioAssetNote(rt, accountId, person, { asset: actorAsset, viewDigest: actorState.viewDigest, body: "Review the actor." });
 const stage = await readStudioStageView(rt, production(ids[0]!), person, "people", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "people", viewDigest: stage.viewDigest });
 const narratorAsset: StudioAssetRef = { ...actorAsset, key: "narrator" };
 const waiting = (await readStudioSharedLibrary(rt, accountId, person, "own", "characters-voices")).groups.flatMap((group) => group.assets);
 expect(waiting).toContainEqual(expect.objectContaining({ asset: narratorAsset, name: "Narrator", word: "Waiting for you", version: 0 }));
 let state = await readStudioAssetState(db, accountId, narratorAsset);
 await expect(acceptStudioSharedProposal(rt, accountId, person, { asset: narratorAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, narratorAsset, state) })).rejects.toMatchObject({ code: "notes_open" });
 await expect(writeStudioLayerArtifacts(db, accountId, [
  { lineage: { from: "no_recording_content" }, layer, artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator, actor] }, author: person, origin: "change_request", proposalId: proposal.proposalId, summary: "Shared from episode-a." },
  { lineage: { from: "no_recording_content" }, layer: { kind: "production", productionId: ids[0]! }, artifactId: "cast", type: "cast", baseRevision: 1, content: { schemaVersion: 1, members: [] }, author: person, origin: "change_request", proposalId: proposal.proposalId, summary: "Shared from episode-a." },
 ], { clock, sharedAsset: narratorAsset })).rejects.toMatchObject({ code: "notes_open" });
 await expect(writeStudioLayerArtifacts(db, accountId, [
  { lineage: { from: "sources", refs: [{ artifactId: "cast", revision: 1, digest: `sha256:${"b".repeat(64)}` }] }, layer, artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator, actor] }, author: person, origin: "change_request", proposalId: proposal.proposalId, summary: "Shared from episode-a.", inputs: [{ artifactId: "cast", revision: 1, digest: `sha256:${"b".repeat(64)}` }] },
  { lineage: { from: "no_recording_content" }, layer: { kind: "production", productionId: ids[0]! }, artifactId: "cast", type: "cast", baseRevision: 1, content: { schemaVersion: 1, members: [] }, author: person, origin: "change_request", proposalId: proposal.proposalId, summary: "Shared from episode-a." },
 ], { clock, sharedAsset: narratorAsset })).rejects.toMatchObject({ code: "invalid_document" });
 expect(await readStudioLayerArtifact(db, accountId, layer, "cast")).toBeNull();
 expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "cast" }))?.pointer).toEqual(original.pointer);
 expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 await answerStudioAssetNote(db, accountId, { asset: actorAsset, noteId: note.noteId, author: person, body: "Reviewed.", proposalId: proposal.proposalId });
 state = await readStudioAssetState(db, accountId, narratorAsset);
 await acceptStudioSharedProposal(rt, accountId, person, { asset: narratorAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, narratorAsset, state) });
 const accepted = await readStudioLayerArtifact(db, accountId, layer, "cast");
 expect(accepted?.content).toEqual({ schemaVersion: 1, members: [narrator, actor] });
 expect(accepted?.revision.origin).toBe("change_request");
 expect(accepted?.revision.copiedFrom).toEqual({ productionId: ids[0]!, artifactId: "cast", revision: original.pointer.revision, digest: original.pointer.digest });
 expect(accepted?.revision.inputs).toEqual([{ artifactId: "cast", revision: original.pointer.revision, digest: original.pointer.digest }]);
 expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "cast" }))?.content).toEqual({ schemaVersion: 1, members: [] });
 const library = (await readStudioSharedLibrary(rt, accountId, person, "own", "characters-voices")).groups.flatMap((group) => group.assets);
 expect(library).toContainEqual(expect.objectContaining({ asset: narratorAsset, name: "Narrator", word: "Accepted", version: 1 }));
 expect(library).toContainEqual(expect.objectContaining({ asset: actorAsset, name: "Actor", word: "Accepted", version: 1 }));
});

test("a note on an unchanged entry does not hold a share up", async () => {
 const { db, rt } = await setup();
 const other: Json = { role: "character", id: "other", name: "Other", visualIdentity: "A person." };
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 const actor: Json = { role: "character", id: "actor", name: "Actor", visualIdentity: "A worker." };
 await writeStudioLayerArtifacts(db, accountId, [{ lineage: { from: "human_input" }, layer, artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [other] }, author: person, origin: "human_edit", summary: "Existing character" }], { clock });
 const otherAsset: StudioAssetRef = { projectId: seriesId, type: "cast", key: "other" };
 const otherState = await readStudioAssetState(db, accountId, otherAsset);
 await pinStudioAssetNote(rt, accountId, person, { asset: otherAsset, viewDigest: otherState.viewDigest, body: "Keep this note open." });
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator, actor] }, author: person, origin: "human_edit", summary: "Cast" }, { clock });
 const original = await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "cast" });
 if (original === null) throw new Error("missing source cast");
 const stage = await readStudioStageView(rt, production(ids[0]!), person, "people", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "people", viewDigest: stage.viewDigest });
 const filed: StudioAssetRef = { ...otherAsset, key: "narrator" };
 const state = await readStudioAssetState(db, accountId, filed);
 await acceptStudioSharedProposal(rt, accountId, person, { asset: filed, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, filed, state) });
 const merged = await readStudioLayerArtifact(db, accountId, layer, "cast");
 expect(merged?.content).toEqual({ schemaVersion: 1, members: [other, narrator, actor] });
 expect(merged?.revision.copiedFrom).toEqual({ productionId: ids[0]!, artifactId: "cast", revision: original.pointer.revision, digest: original.pointer.digest });
 expect(merged?.revision.inputs).toEqual([{ artifactId: "cast", revision: original.pointer.revision, digest: original.pointer.digest }]);
 expect((await readStudioAssetState(db, accountId, otherAsset)).notes[0]?.state).toBe("open");
});

test("a stored proposal for one product cannot write another at the writer", async () => {
 const { db, rt } = await setup();
 const client = { kind: "project" as const, projectId: "own" };
 const lampA: StudioAssetRef = { projectId: "own", type: "product", key: "lamp-a" };
 const lampB: StudioAssetRef = { ...lampA, key: "lamp-b" };
 const proposalId = "prop_00000000000000000000000000000001";
 const root = studioLayerRoot(accountId, client);
 const published = await publishJsonValue(db, studioLayerStateScope(accountId, client), "studio-document", product("lamp-b", "client"));
 const proposal = { schemaVersion: 1, proposalId, asset: lampA, maker: { kind: "person" }, summary: "Change the lamp", writes: [{ layer: client, artifactId: "product/lamp-b", type: "product", baseRevision: null, baseDigest: null, after: published.digest }], request: null, createdAt: at };
 await db.transaction(async (tx) => { tx.create(`${root}/sharedProposals/${proposalId}`, proposal); tx.create(`${root}/sharedProposalIndex/${Buffer.from("product/lamp-a").toString("base64url")}`, { proposalIds: [proposalId] }); });
 const noteState = await readStudioAssetState(db, accountId, lampB);
 const note = await pinStudioAssetNote(rt, accountId, person, { asset: lampB, viewDigest: noteState.viewDigest, body: "Do not alter lamp B." });
 const state = await readStudioAssetState(db, accountId, lampA);
 expect(state.pending?.proposalId).toBe(proposalId);
 const writes: StudioLayerWrite[] = [{ lineage: { from: "no_recording_content" }, layer: client, artifactId: "product/lamp-b", type: "product", baseRevision: null, content: product("lamp-b", "client"), author: person, origin: "change_request", proposalId, summary: "Change the lamp" }];
 await expect(writeStudioLayerArtifacts(db, accountId, writes, { clock, sharedAsset: lampA })).rejects.toMatchObject({ code: "invalid_document" });
 await expect(acceptStudioSharedProposal(rt, accountId, person, { asset: lampA, proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lampA, state) })).rejects.toMatchObject({ code: "invalid_document" });
 await withdrawStudioAssetNote(rt, accountId, person, { asset: lampB, noteId: note.noteId });
 await expect(writeStudioLayerArtifacts(db, accountId, writes, { clock, sharedAsset: lampA })).rejects.toMatchObject({ code: "invalid_document" });
 expect(await readStudioLayerArtifact(db, accountId, client, "product/lamp-b")).toBeNull();
 expect(await db.get(`${root}/sharedProposalDecisions/${proposalId}`)).toBeNull();
});

test("a note pinned on a later key after the preflight holds the batch", async () => {
 const { db, rt } = await setup();
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 const actor: Json = { role: "character", id: "actor", name: "Actor", visualIdentity: "A worker." };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator, actor] }, author: person, origin: "human_edit", summary: "Cast" }, { clock });
 const stage = await readStudioStageView(rt, production(ids[0]!), person, "people", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "people", viewDigest: stage.viewDigest });
 const filed: StudioAssetRef = { projectId: seriesId, type: "cast", key: "narrator" };
 const later: StudioAssetRef = { ...filed, key: "actor" };
 const state = await readStudioAssetState(db, accountId, filed);
 const release = Promise.withResolvers<void>(), paused = new AfterPreflight(db, release.promise);
 const accepting = acceptStudioSharedProposal({ ...rt, db: paused }, accountId, person, { asset: filed, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, filed, state) });
 await paused.arrived.promise;
 const laterState = await readStudioAssetState(db, accountId, later);
 const note = await pinStudioAssetNote(rt, accountId, person, { asset: later, viewDigest: laterState.viewDigest, body: "Review actor." });
 release.resolve();
 await expect(accepting).rejects.toMatchObject({ code: "notes_open" });
 expect(await readStudioLayerArtifact(db, accountId, layer, "cast")).toBeNull();
 expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "cast" }))?.content).toEqual({ schemaVersion: 1, members: [narrator, actor] });
 expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 await answerStudioAssetNote(db, accountId, { asset: later, noteId: note.noteId, author: person, body: "Reviewed.", proposalId: proposal.proposalId });
 await acceptStudioSharedProposal(rt, accountId, person, { asset: filed, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, filed, state) });
});

/** A database that fails every transaction once an accept has committed its decision, as a crash between accept and recompile would. */
function crashingAfterDecision(db: StateDatabase): { readonly db: StateDatabase; readonly state: { armed: boolean } } {
 const state = { armed: false };
 const wrapped: StateDatabase = {
  get: db.get.bind(db),
  listActions: db.listActions.bind(db),
  transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
   if (state.armed) throw new Error("crash after the accept committed");
   let decided = false;
   const result = await db.transaction((tx) => body({
    get: tx.get.bind(tx),
    create: (path, value) => {
     decided ||= path.includes("/sharedProposalDecisions/");
     tx.create(path, value);
    },
    set: tx.set.bind(tx),
    delete: tx.delete.bind(tx),
   }));
   if (decided) state.armed = true;
   return result;
  },
 };
 return { db: wrapped, state };
}

test("a crash between an accept and its production recompiles is replayed by the next read", async () => {
 const { db, rt } = await setup();
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator] }, author: person, origin: "human_edit", summary: "Cast" }, { clock });
 const stage = await readStudioStageView(rt, production(ids[0]!), person, "people", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "people", viewDigest: stage.viewDigest });
 const filed: StudioAssetRef = { projectId: seriesId, type: "cast", key: "narrator" };
 const state = await readStudioAssetState(db, accountId, filed);
 const input = { asset: filed, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, filed, state) };
 const crashing = crashingAfterDecision(db);
 await expect(acceptStudioSharedProposal({ ...rt, db: crashing.db }, accountId, person, input)).rejects.toThrow("crash after the accept committed");
 // The decision is durable, so nothing is pending; the production recompile it owes is journaled, not lost.
 expect((await readStudioAssetState(db, accountId, filed)).pending).toBeNull();
 const journal = recompileJournal(filed);
 expect(await db.get(journal)).toMatchObject({ format: "studio-shared-recompile-v1", entries: [{ proposalId: proposal.proposalId, productionIds: expect.arrayContaining([ids[0]]) }] });
 crashing.state.armed = false;
 await recoverStudioSharedRecompiles(rt, accountId, filed);
 expect(await db.get(journal)).toEqual({ format: "studio-shared-recompile-v1", entries: [] });
});

test("one failing recompile among good entries: the good ones leave the journal, the bad one keeps a count and a reason, and recovery does not throw", async () => {
 const { db, rt } = await starterSetup();
 const journal = recompileJournal(starterCanon);
 const proposal = (digit: string) => `prop_${digit.repeat(32)}`;
 await db.transaction(async (tx) => tx.create(journal, {
  format: "studio-shared-recompile-v1", entries: [
   { proposalId: proposal("1"), productionIds: [ids[0]!] },
   { proposalId: proposal("2"), productionIds: [ids[1]!] },
   { proposalId: proposal("3"), productionIds: [ids[0]!] },
  ]
 }));
 const faulty = failingPlanWrites(db, ids[1]!);
 expect(await recoverStudioSharedRecompiles({ ...rt, db: faulty.db }, accountId, starterCanon)).toEqual({ waiting: 1 });
 expect(await db.get(journal)).toEqual({ format: "studio-shared-recompile-v1", entries: [{ proposalId: proposal("2"), productionIds: [ids[1]!], failures: 1, reason: `the plan of ${ids[1]} would not write` }] });
 faulty.disarm();
 expect(await recoverStudioSharedRecompiles(rt, accountId, starterCanon)).toEqual({ waiting: 0 });
 expect(await db.get(journal)).toEqual({ format: "studio-shared-recompile-v1", entries: [] });
});

test("a second asset in the same project accepts while the first asset's journal holds a persistently failing entry", async () => {
 const { db, rt } = await starterSetup();
 const faulty = failingPlanWrites(db, ids[1]!);
 const firstRt = { ...rt, db: faulty.db };
 const canonRevision = (await readStudioLayerArtifact(db, accountId, starterLayer, "canon"))!.pointer.revision;
 const proposalId = (await proposeStudioSharedChange(firstRt, accountId, { asset: starterCanon, maker: { kind: "person" }, summary: "Add a motif.", writes: [{ layer: starterLayer, artifactId: "canon", type: "canon", baseRevision: canonRevision, content: starterCanonWith(starterMotif) }], request: null })).proposalId;
 const state = await readStudioAssetState(db, accountId, starterCanon);
 const first = await acceptStudioSharedProposal(firstRt, accountId, person, { asset: starterCanon, proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(firstRt, starterCanon, state) });
 // episode-b's plan write fails, so its entry waits and the accept counts it without throwing.
 expect(first.recompileWaiting).toBe(1);
 expect(await db.get(recompileJournal(starterCanon))).toMatchObject({ entries: [{ proposalId, productionIds: ids, failures: 1 }] });
 // episode-b leaves the project. Its entry still names it and still fails; the second asset's own users no longer reach it.
 const projects = await readStudioProjects(db, accountId);
 await db.transaction(async (tx) => tx.set(studioProjectsPath(accountId), { ...projects, placements: projects.placements.filter((placement) => placement.productionId !== ids[1]) }));
 const referenceId = (await proposeStudioSharedChange(firstRt, accountId, { asset: starterReference, maker: { kind: "person" }, summary: "Add a reference", writes: [{ layer: starterLayer, artifactId: "references", type: "references", baseRevision: null, content: starterReferences }], request: null })).proposalId;
 const referenceState = await readStudioAssetState(db, accountId, starterReference);
 const second = await acceptStudioSharedProposal(firstRt, accountId, person, { asset: starterReference, proposalId: referenceId, viewDigest: referenceState.viewDigest, acceptDigest: await acceptDigestOf(firstRt, starterReference, referenceState) });
 expect(second).toEqual({ revisions: [{ artifactId: "references", revision: 1, digest: expect.any(String) }], recompileWaiting: 0 });
 expect(await db.get(recompileJournal(starterCanon))).toMatchObject({ entries: [{ proposalId, failures: 1 }] });
});

test("changed identities come from compared entries", () => {
 const entry = { key: "prop:lamp", domain: "prop", body: { description: "Lamp" } };
 const moved = studioSharedAssetDelta("canon", "canon", { schemaVersion: 1, scope: "series", entries: [entry] }, { schemaVersion: 1, scope: "series", entries: [{ ...entry, domain: "style" }] });
 expect([...moved.keys.keys()].sort()).toEqual(["prop", "style"]);
 const other: Json = { role: "character", id: "other", name: "Other", visualIdentity: "A person." };
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 expect(studioSharedAssetDelta("cast", "cast", { schemaVersion: 1, members: [other] }, { schemaVersion: 2, members: [other] }).foreign).toBe(true);
 expect(studioSharedAssetDelta("product", "product/lamp-a", null, product("lamp-b", "client")).foreign).toBe(true);
 expect([...studioSharedAssetDelta("cast", "cast", { schemaVersion: 1, members: [other] }, { schemaVersion: 1, members: [other, narrator] }).keys]).toEqual([["narrator", "added"]]);
 expect(studioSharedAssetDelta("series-state", "series-state", { scope: "series", name: "one" }, { scope: "series", name: "two" }).foreign).toBe(true);
});

test("a whole keyed asset keeps one identity while its entries move", () => {
 const a: Json = { id: "a", claim: "original" }, b: Json = { id: "b", claim: "second" };
 const document = (scope: string, entries: Json[], extra = false): Json => ({ scope, entries, ...(extra ? { seriesId: "other" } : {}) });
 const delta = (before: Json | null, after: Json | null) => studioSharedAssetDelta("references", "references", before, after);
 const trim = delta(document("production", [a]), document("production", []));
 const create = delta(null, document("series", [a]));
 const append = delta(document("series", [b]), document("series", [b, a]));
 expect([...trim.keys]).toEqual([["references", "removed"]]);
 expect([...create.keys]).toEqual([["references", "added"]]);
 expect([...append.keys]).toEqual([["references", "added"]]);
 expect([...delta(document("production", [a]), document("production", [{ id: "a", claim: "modified" }])).keys]).toEqual([["references", "changed"]]);
 expect([...delta(document("production", [a]), document("production", [a], true)).keys]).toEqual([["references", "changed"]]);
 const asset: StudioAssetRef = { projectId: seriesId, type: "references", key: "references" };
 const owner = (value: StudioSharedAssetDelta) => ({ layer, type: "references" as const, delta: value });
 const productionItem = (value: StudioSharedAssetDelta) => ({ layer: { kind: "production" as const, productionId: ids[0]! }, type: "references" as const, delta: value });
 expect(bindStudioSharedAssets(asset, true, [owner(create), productionItem(trim)])).toEqual({ refs: [asset] });
 expect(bindStudioSharedAssets(asset, true, [owner(delta(null, document("series", [b]))), productionItem(trim)])).toEqual({ refused: "includes" });
 expect(bindStudioSharedAssets(asset, true, [owner(delta(null, document("series", [{ id: "a", claim: "different" }]))), productionItem(trim)])).toEqual({ refused: "includes" });
 expect(bindStudioSharedAssets(asset, true, [owner(create), productionItem(delta(document("production", [a]), document("production", [a, b])))])).toEqual({ refused: "includes" });
 expect(bindStudioSharedAssets(asset, true, [owner(create), productionItem(delta(document("production", [a]), document("production", [{ id: "a", claim: "modified" }])))])).toEqual({ refused: "includes" });
});

test("a different owned product is not a conflict for a client product", async () => {
 const { db, rt } = await setup();
 const client = { kind: "project" as const, projectId: "own" };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "product/local", type: "product", baseRevision: null, content: product("local", "production"), author: person, origin: "human_edit", summary: "Local product" }, { clock });
 const item: StudioAssetRef = { projectId: "own", type: "product", key: "shared" };
 const proposal = await proposeStudioSharedChange(rt, accountId, { asset: item, maker: { kind: "person" }, summary: "Shared product", writes: [{ layer: client, artifactId: "product/shared", type: "product", baseRevision: null, content: product("shared", "client") }], request: null });
 const preview = await studioSharedPreview(rt, accountId, item, proposal.proposalId);
 expect(preview.blocked).toEqual([]);
 const state = await readStudioAssetState(db, accountId, item);
 await acceptStudioSharedProposal(rt, accountId, person, { asset: item, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, item, state) });
 expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "product/local" }))?.content).toEqual(product("local", "production"));
});

test("sharing a whole references asset moves its entries without losing its identity", async () => {
 const { db, rt } = await setup();
 const source: Json = { id: "source-one", claim: "A source", classification: "external_fact", location: "A location", revisionOrDigest: "Version 1", supportingPassage: "A passage", sourceAccess: "opened", useLimit: "Use with attribution" };
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "references", type: "references", baseRevision: null, content: { schemaVersion: 1, scope: "production", entries: [source] }, author: person, origin: "human_edit", summary: "Reference" }, { clock });
 const stage = await readStudioStageView(rt, production(ids[0]!), person, "references", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "references", viewDigest: stage.viewDigest });
 const item: StudioAssetRef = { projectId: seriesId, type: "references", key: "references" };
 const state = await readStudioAssetState(db, accountId, item);
 await acceptStudioSharedProposal(rt, accountId, person, { asset: item, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, item, state) });
 expect((await readStudioLayerArtifact(db, accountId, layer, "references"))?.content).toEqual({ schemaVersion: 1, scope: "project", entries: [source] });
 expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "references" }))?.content).toEqual({ schemaVersion: 1, scope: "production", entries: [] });
});

test("stage links come from stale gates and stale artifact identities", () => {
 expect(studioSharedStageLinks([{ kind: "gate", name: "unknown gate evidence" }])).toEqual([]);
 expect(studioSharedStageLinks([{ kind: "artifact", name: "shot-contract/shot-a is no longer current" }]).map((stage) => stage.id)).toContain("shot-plan");
 expect(studioSharedStageLinks([{ kind: "artifact", name: "not-a-stage-artifact is no longer current" }])).toEqual([]);
});
test("stage views bind effective cast while versions identify their real sources", async () => {
 const { db, rt } = await setup();
 const narrator: Json = { role: "narrator", id: "narrator", name: "Narrator", voiceId: "voice" };
 const actor: Json = { role: "character", id: "actor", name: "Actor", visualIdentity: "A worker." };
 await writeStudioLayerArtifacts(db, accountId, [{ lineage: { from: "human_input" }, layer, artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [narrator] }, author: person, origin: "human_edit", summary: "Shared narrator" }], { clock });
 await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "cast", type: "cast", baseRevision: null, content: { schemaVersion: 1, members: [actor] }, author: person, origin: "human_edit", summary: "Own actor" }, { clock });
 for (const productionId of ids) {
  const effective = await readStudioEffectiveDocument(db, production(productionId), "cast");
  const view = await readStudioStageView(rt, production(productionId), person, "people", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  expect(view.files.find((file) => file.name === "cast")?.sha256).toBe(effective?.digest);
  expect(view.versions[0]?.summary).toBe(productionId === ids[0] ? "Own actor" : "Shared narrator");
 }
 expect(await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "cast" })).toBeNull();
});

describe("shared proposal calls and notes", () => {
 test("accept writes once and a second tab receives the recorded revisions", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  const state = await readStudioAssetState(db, accountId, asset);
  const { viewDigest } = state, acceptDigest = await acceptDigestOf(rt, asset, state);
  const first = await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest, acceptDigest });
  const second = await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest, acceptDigest });
  expect(second).toEqual(first);
  expect(first.revisions).toHaveLength(1);
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.pointer.revision).toBe(1);
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.revision.copiedFrom).toBeUndefined();
  expect((await readStudioAssetState(db, accountId, asset)).decision?.outcome).toBe("accepted");
 });

 test("open and sent notes hold every accept path until answered or withdrawn", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  let state = await readStudioAssetState(db, accountId, asset);
  const { noteId } = await pinStudioAssetNote(rt, accountId, person, { asset, viewDigest: state.viewDigest, body: "Keep the light consistent." });
  state = await readStudioAssetState(db, accountId, asset);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, asset, state) })).rejects.toMatchObject({ code: "notes_open" });
  await expect(writeStudioLayerArtifacts(db, accountId, batch(proposalContent, proposalId), { clock, sharedAsset: asset })).rejects.toBeInstanceOf(SharedProposalWriteRefused);
  expect(await readStudioLayerArtifact(db, accountId, layer, "canon")).toBeNull();
  await answerStudioAssetNote(db, accountId, { asset, noteId, author: person, body: "The same light is specified.", proposalId });
  state = await readStudioAssetState(db, accountId, asset);
  await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, asset, state) });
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
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId: next, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, asset, state) })).rejects.toMatchObject({ code: "notes_open" });
  await expect(writeStudioLayerArtifacts(db, accountId, batch(proposalContent, next), { clock, sharedAsset: asset })).rejects.toMatchObject({ code: "notes_open" });
  await answerStudioAssetNote(db, accountId, { asset, noteId, author: person, body: "Kept the rhythm.", proposalId: next });
  state = await readStudioAssetState(db, accountId, asset);
  await acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId: next, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, asset, state) });
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.pointer.revision).toBe(1);
 });

 test("a conflicting proposal is recorded, previewed as blocked, and cannot be written directly", async () => {
  const { db, rt } = await setup();
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[1]!), artifactId: "canon", type: "canon", baseRevision: null, content: canon("production", ["motif:shared"]), author: person, origin: "human_edit", summary: "Own motif" }, { clock });
  const proposalId = await propose(rt);
  const state = await readStudioAssetState(db, accountId, asset);
  expect(state.pending?.proposalId).toBe(proposalId);
  const preview = await studioSharedPreview(rt, accountId, asset, proposalId);
  expect(preview.blocked).toEqual([{ productionId: "episode-b", title: "episode-b", name: "motif:shared" }]);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, asset, state) })).rejects.toMatchObject({ code: "blocked" });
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
  await writeStudioLayerArtifacts(db, accountId, [{ lineage: { from: "human_input" }, layer, artifactId: "canon", type: "canon", baseRevision: null, content: canon("series", ["motif:other"]), author: person, origin: "human_edit", summary: "Another change" }], { clock });
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: old.viewDigest, acceptDigest: await acceptDigestOf(rt, asset, old) })).rejects.toMatchObject({ code: "view_changed" });
  expect((await readStudioLayerArtifact(db, accountId, layer, "canon"))?.content).toEqual(canon("series", ["motif:other"]));
  expect((await readStudioAssetState(db, accountId, asset)).decision).toBeNull();
 });

 test("two accepts racing a production edit cannot commit a mixed batch", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  const state = await readStudioAssetState(db, accountId, asset);
  const { viewDigest } = state, acceptDigest = await acceptDigestOf(rt, asset, state);
  const release = Promise.withResolvers<void>();
  const first = new BeforeAccept(db, release.promise), second = new BeforeAccept(db, release.promise);
  const a = acceptStudioSharedProposal({ ...rt, db: first }, accountId, person, { asset, proposalId, viewDigest, acceptDigest });
  const b = acceptStudioSharedProposal({ ...rt, db: second }, accountId, person, { asset, proposalId, viewDigest, acceptDigest });
  await Promise.all([first.arrived.promise, second.arrived.promise]);
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "canon", type: "canon", baseRevision: null, content: canon("production", ["motif:local"]), author: person, origin: "human_edit", summary: "Production edit" }, { clock });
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
 const lookAsset: StudioAssetRef = { projectId: seriesId, type: "direction-book", key: "direction-book" };

 async function preparedLook() {
  const fixture = await setup();
  for (const productionId of ids) await writeStudioArtifact(fixture.db, { lineage: { from: "human_input" }, ...production(productionId), artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  const before = await Promise.all(ids.map((productionId) => readStudioEffectiveDocument(fixture.db, production(productionId), "direction-book")));
  const stage = await readStudioStageView(fixture.rt, production(ids[0]!), person, "direction-book", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  const proposal = await proposeStudioShareUp(fixture.rt, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest });
  return { ...fixture, before, proposal };
 }

 async function freezeConsumer(db: StateDatabase, productionId: string): Promise<void> {
  const address = production(productionId);
  await approveReleaseFreeze(db, address, person, clock);
 }

 test("a frozen consumer keeps its own look through an active production's share", async () => {
  const { db, rt } = await setup();
  for (const productionId of ids) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(productionId), artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  await freezeConsumer(db, ids[1]!);
  const before = await readStudioEffectiveDocument(db, production(ids[1]!), "direction-book");
  const stage = await readStudioStageView(rt, production(ids[0]!), person, "direction-book", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest });
  const state = await readStudioAssetState(db, accountId, lookAsset);
  expect(state.pending?.writes.some((write) => write.layer.kind === "production" && write.layer.productionId === ids[1])).toBe(false);
  const preview = await studioSharedPreview(rt, accountId, lookAsset, proposal.proposalId);
  expect(preview.released.map((item) => item.productionId)).toContain(ids[1]!);
  await acceptStudioSharedProposal(rt, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) });
  expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
  expect((await readStudioEffectiveDocument(db, production(ids[1]!), "direction-book"))?.digest).toBe(before?.digest);
 });

 test("the direct writer cannot change a production frozen after the proposal", async () => {
  const { db, proposal } = await preparedLook();
  await freezeConsumer(db, ids[1]!);
  const before = await readStudioEffectiveDocument(db, production(ids[1]!), "direction-book");
  const shared = { ...look as Record<string, Json>, scope: "project" };
  const writes: StudioLayerWrite[] = [
   { lineage: { from: "no_recording_content" }, layer, artifactId: "direction-book", type: "direction-book", baseRevision: null, content: shared, author: person, origin: "change_request", proposalId: proposal.proposalId, summary: "Shared from episode-a." },
   ...ids.map((productionId) => ({ lineage: { from: "human_input" as const }, layer: { kind: "production" as const, productionId }, artifactId: "direction-book", type: "direction-book" as const, baseRevision: 1, remove: true as const, author: person, proposalId: proposal.proposalId })),
  ];
  await expect(writeStudioLayerArtifacts(db, accountId, writes, { clock, sharedAsset: lookAsset })).rejects.toMatchObject({ name: "StudioArtifactRefused", message: "the artifact conflicts with its layers", failures: [{ field: "artifact", reason: "A released production keeps its existing documents." }] });
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
  expect((await readStudioEffectiveDocument(db, production(ids[1]!), "direction-book"))?.digest).toBe(before?.digest);
  expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 });

 test("a freeze after preview fences the entire shared batch", async () => {
  const { db, rt, proposal } = await preparedLook();
  const state = await readStudioAssetState(db, accountId, lookAsset);
  const release = Promise.withResolvers<void>();
  const paused = new BeforeArtifactCommit(db, release.promise);
  const accepting = acceptStudioSharedProposal({ ...rt, db: paused }, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) });
  await paused.arrived.promise;
  await freezeConsumer(db, ids[1]!);
  release.resolve();
  await expect(accepting).rejects.toMatchObject({ code: "view_changed" });
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
  expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 });

 test("terminal consumers retain their own look and do not block an active share", async () => {
  for (const status of ["cancelled", "completed"] as const) {
   const { db, rt } = await setup();
   for (const productionId of ids) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(productionId), artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
   const path = hostedProductionPath(accountId, ids[1]!);
   const terminal = await db.get<Production>(path);
   if (terminal === null) throw new Error("missing production");
   await db.transaction(async (tx) => tx.set(path, { ...terminal, status }));
   const stage = await readStudioStageView(rt, production(ids[0]!), person, "direction-book", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
   const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest });
   const state = await readStudioAssetState(db, accountId, lookAsset);
   expect(state.pending?.writes.some((write) => write.layer.kind === "production" && write.layer.productionId === ids[1])).toBe(false);
   await acceptStudioSharedProposal(rt, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) });
   expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
  }
 });

 test("a lifecycle change after preview fences the entire shared batch", async () => {
  const { db, rt, proposal } = await preparedLook();
  const state = await readStudioAssetState(db, accountId, lookAsset);
  const release = Promise.withResolvers<void>();
  const paused = new BeforeAccept(db, release.promise);
  const accepting = acceptStudioSharedProposal({ ...rt, db: paused }, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) });
  await paused.arrived.promise;
  const path = hostedProductionPath(accountId, ids[1]!);
  const current = await db.get<Production>(path);
  if (current === null) throw new Error("missing production");
  await db.transaction(async (tx) => tx.set(path, { ...current, status: "completed" }));
  release.resolve();
  await expect(accepting).rejects.toMatchObject({ code: "view_changed" });
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
 });

 test("the whole look moves atomically, keeps history, and a later authored revision is not a tombstone", async () => {
  const { db, rt, before, proposal } = await preparedLook();
  const preview = await studioSharedPreview(rt, accountId, lookAsset, proposal.proposalId);
  expect(preview.productions.map((item) => item.productionId)).toEqual(ids);
  const state = await readStudioAssetState(db, accountId, lookAsset);
  await acceptStudioSharedProposal(rt, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) });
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
  const scopes = await db.get<{ schemaVersion: 1; projects: Json[]; placements: { productionId: string; projectId: string; placedAt: string; placedBy: StudioPerson }[] }>(studioProjectsPath(accountId));
  if (scopes === null) throw new Error("missing scopes");
  await db.transaction(async (tx) => tx.set(studioProjectsPath(accountId), { ...scopes, placements: scopes.placements.map((entry) => entry.productionId === ids[0] ? { ...entry, projectId: "own" } : entry) }));
  const restored = await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "direction-book", type: "direction-book", baseRevision: 2, content: look, author: person, origin: "human_edit", summary: "Own look again" }, { clock });
  expect(restored.revision).toBe(3);
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book" }))?.content).toEqual(look);
  const stage = await readStudioStageView(rt, production(ids[0]!), person, "direction-book", { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
  expect(stage.versions.map((version) => version.version)).toEqual([3, 1]);
 });

 test("a forged source digest cannot become copiedFrom or commit any part of the share", async () => {
  const { db, proposal } = await preparedLook();
  const sourceId = ids[0]!;
  const original = await readStudioArtifact(db, { ...production(sourceId), artifactId: "direction-book" });
  if (original === null) throw new Error("missing source look");
  const root = studioLayerRoot(accountId, layer);
  const path = `${root}/sharedProposals/${proposal.proposalId}`;
  const stored = await db.get<SharedProposal>(path);
  if (stored === null) throw new Error("missing proposal");
  const forged = await publishJsonValue(db, studioProductionScope(accountId, sourceId), "studio-document", { ...look as Record<string, Json>, scope: "project" });
  expect(forged.digest).not.toBe(original.pointer.digest);
  await db.transaction(async (tx) => tx.set(path, {
   ...stored,
   writes: stored.writes.map((write) => write.layer.kind === "production" && write.layer.productionId === sourceId ? { ...write, baseDigest: forged.digest } : write),
  }));
  const shared = { ...look as Record<string, Json>, scope: "project" };
  const writes: StudioLayerWrite[] = [
   { lineage: { from: "no_recording_content" }, layer, artifactId: "direction-book", type: "direction-book", baseRevision: null, content: shared, author: person, origin: "change_request", proposalId: proposal.proposalId, summary: "Shared from episode-a." },
   ...ids.map((productionId) => ({ lineage: { from: "human_input" as const }, layer: { kind: "production" as const, productionId }, artifactId: "direction-book", type: "direction-book" as const, baseRevision: 1, remove: true as const, author: person, proposalId: proposal.proposalId })),
  ];
  await expect(writeStudioLayerArtifacts(db, accountId, writes, { clock, sharedAsset: lookAsset })).rejects.toBeInstanceOf(StudioArtifactConflict);
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  for (const productionId of ids) expect((await readStudioArtifact(db, { ...production(productionId), artifactId: "direction-book" }))?.pointer.revision).toBe(1);
  expect(await db.get(`${root}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 });

 test("ordinary writes, unpaired removals and mismatched shared documents cannot remove a look", async () => {
  const { db } = await setup();
  const address = production(ids[0]!);
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  const pointerPath = studioArtifactPointerPath(accountId, address.productionId, "direction-book");
  const indexPath = studioArtifactIndexPath(accountId, address.productionId, "direction-book");
  const beforePointer = await db.get(pointerPath);
  const beforeIndex = await db.get(indexPath);
  const missingId = "prop_00000000000000000000000000000000";
  const unpairedId = "prop_00000000000000000000000000000001";
  const mismatchId = "prop_00000000000000000000000000000002";
  const removal = (proposalId: string) => ({ lineage: { from: "human_input" as const }, layer: { kind: "production" as const, productionId: address.productionId }, artifactId: "direction-book", type: "direction-book" as const, baseRevision: 1, author: person, proposalId, remove: true as const });
  await expect(writeStudioArtifact(db, { lineage: { from: "human_input" }, ...address, artifactId: "direction-book", type: "direction-book", baseRevision: 1, content: null, digest: STUDIO_REMOVED_DIGEST, author: person, origin: "human_edit", summary: "Bad removal" }, { clock })).rejects.toBeInstanceOf(StudioArtifactRefused);
  await expect(writeStudioLayerArtifacts(db, accountId, [removal(missingId)], { clock, sharedAsset: lookAsset })).rejects.toMatchObject({ code: "not_found" });
  const different = { ...look as Record<string, Json>, scope: "project", look: "Different light." };
  const published = await publishJsonValue(db, studioLayerStateScope(accountId, layer), "studio-document", different);
  const root = studioLayerRoot(accountId, layer);
  const removalRecord = { layer: { kind: "production", productionId: address.productionId }, artifactId: "direction-book", type: "direction-book", baseRevision: 1, baseDigest: studioDigest(look), remove: true };
  const destinationRecord = { layer, artifactId: "direction-book", type: "direction-book", baseRevision: null, baseDigest: null, after: published.digest };
  const record = (proposalId: string, writes: Json[]) => ({ schemaVersion: 1, proposalId, asset: lookAsset, maker: { kind: "person" }, summary: "Different look", writes, request: null, createdAt: at });
  await db.transaction(async (tx) => {
   tx.create(`${root}/sharedProposals/${unpairedId}`, record(unpairedId, [removalRecord]));
   tx.create(`${root}/sharedProposals/${mismatchId}`, record(mismatchId, [destinationRecord, removalRecord]));
   tx.create(`${root}/sharedProposalIndex/${Buffer.from("direction-book/direction-book").toString("base64url")}`, { proposalIds: [unpairedId, mismatchId] });
  });
  await expect(writeStudioLayerArtifacts(db, accountId, [removal(unpairedId)], { clock, sharedAsset: lookAsset })).rejects.toMatchObject({ name: "StudioArtifactRefused", message: "a shared removal needs an identical document at an inherited layer" });
  const destination: StudioLayerWrite = { lineage: { from: "no_recording_content" }, layer, artifactId: "direction-book", type: "direction-book", baseRevision: null, content: different, author: person, origin: "change_request", proposalId: mismatchId, summary: "Different look" };
  await expect(writeStudioLayerArtifacts(db, accountId, [destination, removal(mismatchId)], { clock, sharedAsset: lookAsset })).rejects.toMatchObject({ name: "StudioArtifactRefused", message: "a shared removal needs an identical document at an inherited layer" });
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
  const input = { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) };
  const a = acceptStudioSharedProposal({ ...rt, db: first }, accountId, person, input);
  const b = acceptStudioSharedProposal({ ...rt, db: second }, accountId, person, input);
  await Promise.all([first.arrived.promise, second.arrived.promise]);
  const changed = { ...look as Record<string, Json>, look: "A newly chosen light." };
  await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(ids[0]!), artifactId: "direction-book", type: "direction-book", baseRevision: 1, content: changed, author: person, origin: "human_edit", summary: "Revise the look" }, { clock });
  release.resolve();
  const outcomes = await Promise.allSettled([a, b]);
  expect(outcomes.map((result) => result.status)).toEqual(["rejected", "rejected"]);
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[0]!), artifactId: "direction-book" }))?.content).toEqual(changed);
  expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.content).toEqual(look);
  expect(await db.get(`${studioLayerRoot(accountId, layer)}/sharedProposalDecisions/${proposal.proposalId}`)).toBeNull();
 });

 const stageOptions = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" } as const;
 async function archive(db: StateDatabase, productionIds: readonly string[]): Promise<void> {
  await db.transaction(async (tx) => tx.set(studioArchivedPath(accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: productionIds.map((productionId) => ({ productionId, archivedAt: at, archivedBy: person })) }));
 }
 /** Archives once the share has read the archive index, before any later transaction, which includes its commit. */
 class ArchiveAfterRead implements StateDatabase {
  private seen = false;
  private done = false;
  constructor(private readonly inner: MemoryStateDatabase, private readonly productionIds: readonly string[]) { }
  async get<T>(path: string): Promise<T | null> {
   if (path === studioArchivedPath(accountId)) this.seen = true;
   return this.inner.get<T>(path);
  }
  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
   if (this.seen && !this.done) { this.done = true; await archive(this.inner, this.productionIds); }
   return this.inner.transaction(body);
  }
  listActions(account: string, productionId?: string) { return this.inner.listActions(account, productionId); }
 }

 test("an archive before a share or between its preflight and commit leaves no proposal, index or answer", async () => {
  const { db, rt } = await setup();
  for (const productionId of ids) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(productionId), artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  const stage = await readStudioStageView(rt, production(ids[0]!), person, "direction-book", stageOptions);
  const nothing = async () => {
   expect((await readStudioAssetState(db, accountId, lookAsset)).pending).toBeNull();
   expect(await readStudioSharedAssetIndex(db, accountId, seriesId)).toEqual([]);
  };
  await archive(db, [ids[0]!]);
  await expect(proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest })).rejects.toMatchObject({ code: "not_found" });
  await nothing();
  await archive(db, []);
  const racing = new ArchiveAfterRead(db, [ids[1]!]);
  await expect(proposeStudioShareUp({ ...rt, db: racing }, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest })).rejects.toMatchObject({ code: "view_changed" });
  await nothing();
 });

 test("an archived peer keeps its own copy, so its collision blocks Accept instead of surviving into Restore", async () => {
  const { db, rt } = await setup();
  for (const productionId of ids) await writeStudioArtifact(db, { lineage: { from: "human_input" }, ...production(productionId), artifactId: "direction-book", type: "direction-book", baseRevision: null, content: look, author: person, origin: "human_edit", summary: "The look" }, { clock });
  await archive(db, [ids[1]!]);
  const stage = await readStudioStageView(rt, production(ids[0]!), person, "direction-book", stageOptions);
  const proposal = await proposeStudioShareUp(rt, production(ids[0]!), person, { stageId: "direction-book", viewDigest: stage.viewDigest });
  const state = await readStudioAssetState(db, accountId, lookAsset);
  expect(state.pending?.writes.some((write) => write.layer.kind === "production" && write.layer.productionId === ids[1])).toBe(false);
  const preview = await studioSharedPreview(rt, accountId, lookAsset, proposal.proposalId);
  expect(preview.productions).toEqual([]);
  expect(preview.blockers.some((item) => item.kind === "layer" && item.reason.startsWith(`${ids[1]} sets `) && item.reason.endsWith(" itself. Change it there first."))).toBe(true);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset: lookAsset, proposalId: proposal.proposalId, viewDigest: state.viewDigest, acceptDigest: await acceptDigestOf(rt, lookAsset, state) })).rejects.toMatchObject({ code: "blocked" });
  expect(await readStudioLayerArtifact(db, accountId, layer, "direction-book")).toBeNull();
  expect((await readStudioArtifact(db, { ...production(ids[1]!), artifactId: "direction-book" }))?.content).toEqual(look);
 });
});

describe("accept binds to the impact the owner was shown", () => {
 test("an episode added after the owner read the call refuses Accept with no decision, pointer or plan write", async () => {
  const { db, rt } = await setup();
  const proposalId = await propose(rt);
  const state = await readStudioAssetState(db, accountId, asset);
  const shown = await readStudioSharedCall(rt, accountId, asset, state);
  if (shown === null) throw new Error("missing the waiting call");
  const added = "episode-c";
  await commissionStudioProduction(db, { ...production(added), budgetLimitMicros: 0, policy: studioStarterPolicy(added, person, at) }, { clock });
  await db.transaction(async (tx) => {
   const projects = await tx.get<StudioProjects>(studioProjectsPath(accountId));
   if (projects === null) throw new Error("missing projects");
   tx.create(studioTitlePath(accountId, added), { format: STUDIO_TITLE_FORMAT, title: added });
   tx.set(studioProjectsPath(accountId), { ...projects, placements: [...projects.placements, { productionId: added, projectId: seriesId, placedAt: at, placedBy: person }] });
  });
  const plans = async () => Promise.all([...ids, added].map((productionId) => db.get(studioArtifactPointerPath(accountId, productionId, "production-plan"))));
  const before = await plans();
  expect((await readStudioAssetState(db, accountId, asset)).viewDigest).toBe(shown.viewDigest);
  expect((await readStudioSharedCall(rt, accountId, asset))?.acceptDigest).not.toBe(shown.acceptDigest);
  await expect(acceptStudioSharedProposal(rt, accountId, person, { asset, proposalId, viewDigest: shown.viewDigest, acceptDigest: shown.acceptDigest })).rejects.toMatchObject({ code: "view_changed" });
  expect((await readStudioAssetState(db, accountId, asset)).decision).toBeNull();
  expect(await readStudioLayerArtifact(db, accountId, layer, "canon")).toBeNull();
  expect(await plans()).toEqual(before);
 });
});
