import { randomBytes } from "node:crypto";
import type { ArtifactRef, ArtifactType, Principal } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { sharedAssetDefinitionOf, STUDIO_SHARED_ASSETS } from "../../../../core/src/studio/shared-assets.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import { validateSharedProposal, validateSharedProposalDecision, type SharedProposal, type SharedProposalDecision } from "../../../../core/src/studio/shared-proposal.ts";
import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import { validateAssetNote, validateAssetNoteAnswer, validateAssetNoteWithdrawal, type AssetNote, type AssetNoteAnswer, type AssetNoteWithdrawal } from "../../../../core/src/studio/asset-note.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, loadJsonValueByDigest, publishJsonValue, stateScopePath, StateValueIntegrityError, type StateScope } from "../state-values.ts";
import { loadStudioArtifacts, readStudioArtifact, StudioArtifactConflict, StudioArtifactRefused } from "./artifact-store.ts";
import type { StudioArtifactLineage } from "./audio/lineage-classes.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import { studioRecordingRefsIn } from "./audio/lineage.ts";
import { studioAfterChange, studioStaleOf, type StudioStaleItem } from "./change.ts";
import { studioArtifactPointerPath, studioDigest, studioProductionScope, type StudioArtifactSnapshot, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { loadStudioBindingState, recompileStudioPlan } from "./controller.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import { effectiveStudioArtifacts, loadStudioLayers } from "./effective.ts";
import { matchStudioArtifactId } from "./graph.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { listStudioRights, studioRightsCover } from "./rights-ledger.ts";
import { prepareStudioLayerRefusals, readStudioLayerArtifact, studioLayerArtifactIndexPath, studioLayerArtifactPointerPath, studioLayerRoot, studioLayerStateScope, writeStudioLayerArtifacts, type StudioLayer, type StudioLayerWrite, type StudioWriteLayer } from "./scope-store.ts";
import { prepareStudioSharedAssetIndex } from "./shared-asset-index.ts";
import { bindStudioSharedAssets, SharedProposalWriteRefused, studioSharedAssetDelta, type StudioSharedAssetDelta } from "./shared-proposal-write.ts";
import { readStudioArchived } from "./production-listing.ts";
import { readStudioProjects, studioPlacementOf, studioProjectUsers, studioProjectsPath } from "./projects.ts";
import { readStageCalls, type StageId } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioStageView, type StageLink } from "./stage-view.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";

export type StudioSharedRefusalCode = "not_found" | "view_changed" | "notes_open" | "note_required" | "not_waiting" | "blocked" | "too_many_productions" | "invalid_document" | "nothing_to_share" | "invalid_body" | "not_author" | "not_open";
export class StudioSharedRefused extends Error {
 constructor(readonly code: StudioSharedRefusalCode, message: string) { super(message); this.name = "StudioSharedRefused"; }
}
const b64 = (value: string): string => Buffer.from(value, "utf8").toString("base64url");
const same = (a: unknown, b: unknown): boolean => canonicalStateJson(a) === canonicalStateJson(b);
const object = (value: unknown): value is Record<string, Json> => value !== null && typeof value === "object" && !Array.isArray(value);
const id = (prefix: string): string => `${prefix}_${randomBytes(16).toString("hex")}`;
const timestamp = (rt: Pick<StudioRuntime, "clock">): string => new Date((rt.clock ?? Date.now)()).toISOString();
const layerOf = (asset: StudioAssetRef): StudioLayer => ({ kind: "project", projectId: asset.projectId });
const keyOf = (asset: StudioAssetRef): string => b64(`${asset.type}/${asset.key}`);
const noteIndex = (root: string, asset: StudioAssetRef): string => `${root}/assetNoteIndex/${keyOf(asset)}`;
const proposalIndex = (root: string, asset: StudioAssetRef): string => `${root}/sharedProposalIndex/${keyOf(asset)}`;
export const proposalPath = (root: string, proposalId: string): string => `${root}/sharedProposals/${proposalId}`;
const decisionPath = (root: string, proposalId: string): string => `${root}/sharedProposalDecisions/${proposalId}`;
const notePath = (root: string, noteId: string): string => `${root}/assetNotes/${noteId}`;
const answerPath = (root: string, noteId: string): string => `${root}/assetNoteAnswers/${noteId}`;
const withdrawalPath = (root: string, noteId: string): string => `${root}/assetNoteWithdrawals/${noteId}`;

/** The canonical route to the asset, independent of the production that refers to it. */
export function studioAssetPath(asset: StudioAssetRef): string {
 const checked = studioAssetRefSchema.safeParse(asset);
 if (!checked.success) throw new StudioSharedRefused("not_found", "Asset not found.");
 return `/projects/${encodeURIComponent(asset.projectId)}/shared/${asset.type}/${encodeURIComponent(asset.key)}`;
}
async function rootFor(db: Pick<StateDatabase, "get">, accountId: string, asset: StudioAssetRef): Promise<string> {
 if (!studioAssetRefSchema.safeParse(asset).success) throw new StudioSharedRefused("not_found", "Asset not found.");
 const projects = await readStudioProjects(db, accountId);
 try { studioProjectChain(projects, asset.projectId); } catch { throw new StudioSharedRefused("not_found", "Asset not found."); }
 return studioLayerRoot(accountId, layerOf(asset));
}
function personOf(accountId: string, person: StudioPerson): void {
 if (person.kind !== "person" || person.accountId !== accountId) throw new StudioSharedRefused("not_found", "Asset not found.");
}
function assertIndex(value: unknown, field: "proposalIds" | "noteIds"): string[] {
 if (value === null) return [];
 if (!object(value) || !Array.isArray(value[field]) || !value[field].every((entry) => typeof entry === "string") || Object.keys(value).length !== 1) throw new StateValueIntegrityError("invalid shared asset index");
 const entries = value[field] as string[];
 if (new Set(entries).size !== entries.length) throw new StateValueIntegrityError("duplicate shared asset index entry");
 return entries;
}
async function proposalOf(reader: Pick<StateDatabase, "get">, root: string, asset: StudioAssetRef, proposalId: string): Promise<SharedProposal> {
 if (!/^prop_[a-f0-9]{32}$/.test(proposalId)) throw new StudioSharedRefused("not_found", "Proposal not found.");
 const parsed = validateSharedProposal(await reader.get(proposalPath(root, proposalId)));
 if (!parsed.valid || parsed.value.proposalId !== proposalId || !same(parsed.value.asset, asset)) throw new StudioSharedRefused("not_found", "Proposal not found.");
 return parsed.value;
}
export async function decisionOf(reader: Pick<StateDatabase, "get">, root: string, proposalId: string): Promise<SharedProposalDecision | null> {
 const raw = await reader.get(decisionPath(root, proposalId));
 if (raw === null) return null;
 const checked = validateSharedProposalDecision(raw);
 if (!checked.valid || checked.value.proposalId !== proposalId) throw new StateValueIntegrityError("invalid shared proposal decision");
 return checked.value;
}
export interface StudioAssetNoteState {
 readonly note: AssetNote; readonly answer: AssetNoteAnswer | null; readonly withdrawal: AssetNoteWithdrawal | null;
 readonly state: "open" | "sent" | "answered" | "withdrawn";
}
async function notesOf(reader: Pick<StateDatabase, "get">, root: string, asset: StudioAssetRef, decisions: readonly SharedProposalDecision[]): Promise<StudioAssetNoteState[]> {
 const ids = assertIndex(await reader.get(noteIndex(root, asset)), "noteIds");
 const records: StudioAssetNoteState[] = [];
 for (const noteId of ids) {
  if (!/^note_[A-Za-z0-9_-]{1,123}$/.test(noteId)) throw new StateValueIntegrityError("invalid asset note id");
  const [raw, rawAnswer, rawWithdrawal] = await Promise.all([reader.get(notePath(root, noteId)), reader.get(answerPath(root, noteId)), reader.get(withdrawalPath(root, noteId))]);
  const note = validateAssetNote(raw);
  if (!note.valid || note.value.id !== noteId || !same(note.value.asset, asset)) throw new StateValueIntegrityError("invalid asset note");
  const answer = rawAnswer === null ? null : validateAssetNoteAnswer(rawAnswer);
  const withdrawal = rawWithdrawal === null ? null : validateAssetNoteWithdrawal(rawWithdrawal);
  if ((answer !== null && (!answer.valid || answer.value.noteId !== noteId)) || (withdrawal !== null && (!withdrawal.valid || withdrawal.value.noteId !== noteId || withdrawal.value.by.accountId !== note.value.author.accountId))) throw new StateValueIntegrityError("invalid asset note response");
  const answered = answer !== null && answer.valid ? answer.value : null;
  const withdrawn = withdrawal !== null && withdrawal.valid ? withdrawal.value : null;
  const sent = decisions.some((decision) => decision.outcome === "sent_back" && decision.noteIds.includes(noteId));
  records.push({ note: note.value, answer: answered, withdrawal: withdrawn, state: withdrawn !== null ? "withdrawn" : answered !== null ? "answered" : sent ? "sent" : "open" });
 }
 return records;
}
export interface StudioAssetState {
 readonly viewDigest: string; readonly pending: SharedProposal | null; readonly decision: SharedProposalDecision | null;
 /** The proposal the latest decision sent back, for the owner's history only. It is never current content. */
 readonly sentBack: SharedProposal | null;
 readonly notes: readonly StudioAssetNoteState[];
}
/** Reads the exact asset state used by the call and note writers. */
export async function readStudioAssetState(db: Pick<StateDatabase, "get">, accountId: string, asset: StudioAssetRef): Promise<StudioAssetState> {
 const root = await rootFor(db, accountId, asset);
 const ids = assertIndex(await db.get(proposalIndex(root, asset)), "proposalIds");
 const decisions: SharedProposalDecision[] = [];
 let pending: SharedProposal | null = null;
 let latest: SharedProposalDecision | null = null;
 let decided: SharedProposal | null = null;
 for (const proposalId of ids) {
  const proposal = await proposalOf(db, root, asset, proposalId);
  const decision = await decisionOf(db, root, proposalId);
  if (decision === null) pending = proposal;
  else { decisions.push(decision); latest = decision; decided = proposal; }
 }
 const notes = await notesOf(db, root, asset, decisions);
 const type = asset.type === "rights" ? null : asset.type;
 const index = type === null ? null : await db.get(studioLayerArtifactIndexPath(accountId, layerOf(asset), type));
 const viewDigest = studioDigest({ asset, pointers: index, pending: pending?.proposalId ?? null, decision: latest?.outcome ?? null, openNotes: notes.filter((item) => item.state === "open" || item.state === "sent").map((item) => item.note.id) });
 return { viewDigest, pending, decision: latest, sentBack: latest?.outcome === "sent_back" ? decided : null, notes };
}

export type SharedWriteInput =
 | { readonly layer: StudioWriteLayer; readonly artifactId: string; readonly type: ArtifactType; readonly baseRevision: number | null; readonly content: Json; readonly remove?: never }
 | { readonly layer: { readonly kind: "production"; readonly productionId: string }; readonly artifactId: string; readonly type: ArtifactType; readonly baseRevision: number; readonly remove: true; readonly content?: never };
function scopeFor(accountId: string, layer: StudioWriteLayer): StateScope {
 return layer.kind === "production" ? studioProductionScope(accountId, layer.productionId) : studioLayerStateScope(accountId, layer);
}
async function currentWrite(db: StateDatabase, accountId: string, write: SharedWriteInput) {
 return write.layer.kind === "production" ? readStudioArtifact(db, { accountId, productionId: write.layer.productionId, artifactId: write.artifactId }) : readStudioLayerArtifact(db, accountId, write.layer, write.artifactId);
}

export type SharedProposalInput = {
 readonly asset: StudioAssetRef; readonly maker: SharedProposal["maker"]; readonly summary: string;
 readonly writes: readonly SharedWriteInput[]; readonly request: SharedProposal["request"];
 readonly answers?: readonly { readonly noteId: string; readonly body: string }[];
/** Runs in the proposal's transaction after its reads and before its first write. A throw rolls the whole proposal back. */
readonly within?: (tx: StateTransaction, proposalId: string) => Promise<void>;
};

export type StudioSharedChangeFence = (tx: Pick<StateTransaction, "get">) => Promise<void>;

/** Stores a proposed batch and its immutable published values. A conflict is retained for the preview. */
async function proposeSharedChange(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, input: SharedProposalInput, guard?: (tx: StateTransaction) => Promise<void>): Promise<{ readonly proposalId: string }> {
 const root = await rootFor(rt.db, accountId, input.asset);
 if (input.writes.length === 0) throw new StudioSharedRefused("invalid_document", "A proposal needs a change.");
 if (input.writes.length > 20) throw new StudioSharedRefused("too_many_productions", "This would change more than 20 productions in one step, which the studio cannot do yet.");
 const projects = await readStudioProjects(rt.db, accountId);
 const ownerLayer = layerOf(input.asset);
 const writes: SharedProposal["writes"] = [];
 const observed: { path: string; value: unknown }[] = [];
 const deltas: { layer: StudioWriteLayer; type: ArtifactType; delta: StudioSharedAssetDelta }[] = [];
 const publication = guard === undefined ? rt.db : studioRecordingsThrough<StateDatabase>({
  get: rt.db.get.bind(rt.db),
  listActions: rt.db.listActions.bind(rt.db),
  transaction: (body) => rt.db.transaction(async (tx) => { await guard(tx); return body(tx); }),
 }, rt.db);
 for (const write of input.writes) {
  const writeLayer = write.layer;
  if (write.type !== input.asset.type || (writeLayer.kind === "production" ? !studioProjectUsers(projects, ownerLayer.projectId).some((placement) => placement.productionId === writeLayer.productionId) : !same(writeLayer, ownerLayer))) throw new StudioSharedRefused("invalid_document", "The change names an unrelated layer.");
  if (matchStudioArtifactId(write.type, write.artifactId) === null) throw new StudioSharedRefused("invalid_document", "The change names an invalid artifact.");
  if (write.remove !== true) {
   const validator = studioDocumentValidator(write.type);
   if (validator === undefined || !validator(write.content).valid) throw new StudioSharedRefused("invalid_document", "The changed document does not validate.");
   const definition = sharedAssetDefinitionOf(write.type);
   const project = writeLayer.kind === "project" ? studioProjectChain(projects, writeLayer.projectId).at(-1) : undefined;
   const kind = writeLayer.kind === "project" ? project?.kind : "production";
   if (write.type === "series-state") {
    if (writeLayer.kind !== "project" || project?.kind !== "series" || !object(write.content) || write.content.seriesId !== writeLayer.projectId) throw new StudioSharedRefused("invalid_document", "The series continuity belongs to its series.");
   } else if (definition === undefined || kind === undefined || !definition.layers.includes(kind)) {
    throw new StudioSharedRefused("invalid_document", "This document does not belong to that layer.");
   } else if (object(write.content) && (("scope" in write.content && write.content.scope !== (writeLayer.kind === "production" ? "production" : "project")) || (writeLayer.kind === "project" && write.type !== "cast" && !("scope" in write.content)))) {
    throw new StudioSharedRefused("invalid_document", "The document scope does not match its layer.");
   }
  }
  const current = await currentWrite(rt.db, accountId, write);
  deltas.push({ layer: write.layer, type: write.type, delta: studioSharedAssetDelta(write.type, write.artifactId, current?.content ?? null, write.remove === true ? null : write.content) });
  if ((current?.pointer.revision ?? null) !== write.baseRevision) throw new StudioSharedRefused("view_changed", "The document changed. Reload and try again.");
  const path = write.layer.kind === "production" ? `${hostedProductionPath(accountId, write.layer.productionId)}/artifacts/${b64(write.artifactId)}` : studioLayerArtifactPointerPath(accountId, write.layer, write.artifactId);
  observed.push({ path, value: current?.pointer ?? null });
  if (write.remove === true) {
   const destination = input.writes.find((item) => item.remove !== true && same(item.layer, ownerLayer) && item.artifactId === write.artifactId && item.type === write.type);
   const normalize = (content: Json): Json => object(content) && "scope" in content ? { ...content, scope: "production" } : content;
   if (sharedAssetDefinitionOf(write.type)?.merge !== "one_layer" || current?.content === null || current === null || destination === undefined || destination.remove === true || !same(normalize(current.content), normalize(destination.content))) throw new StudioSharedRefused("invalid_document", "A shared removal needs an identical document at its inherited layer.");
   writes.push({ layer: write.layer, artifactId: write.artifactId, type: write.type, baseRevision: write.baseRevision, baseDigest: current.pointer.digest, remove: true });
  } else {
   // A connected grant protects each staged page and manifest, as well as the proposal itself.
   const published = await publishJsonValue(publication, scopeFor(accountId, write.layer), "studio-document", write.content);
   writes.push({ layer: write.layer, artifactId: write.artifactId, type: write.type, baseRevision: write.baseRevision, baseDigest: current?.pointer.digest ?? null, after: published.digest });
  }
 }
 const bound = bindStudioSharedAssets(input.asset, input.maker.kind === "system", deltas);
 if ("refused" in bound) throw new StudioSharedRefused("invalid_document", bound.refused === "names" ? "The change names a different asset." : "The change includes a different asset.");
 const proposalId = id("prop");
 const proposal = validateSharedProposal({ schemaVersion: 1, proposalId, asset: input.asset, maker: input.maker, summary: input.summary, writes, request: input.request, createdAt: timestamp(rt) });
 if (!proposal.valid) throw new StudioSharedRefused("invalid_document", "The proposal does not validate.");
 const scopePath = studioProjectsPath(accountId);
 const scopesRaw = await rt.db.get(scopePath);
 if (scopesRaw !== null && !same(scopesRaw, projects)) throw new StudioSharedRefused("view_changed", "The production placement changed. Reload and try again.");
 await rt.db.transaction(async (tx) => {
  if (!same(await tx.get(scopePath), scopesRaw)) throw new StudioSharedRefused("view_changed", "The production placement changed. Reload and try again.");
  for (const expected of observed) if (!same(await tx.get(expected.path), expected.value)) throw new StudioSharedRefused("view_changed", "The document changed. Reload and try again.");
  if (guard !== undefined) await guard(tx);
  const indexPath = proposalIndex(root, input.asset);
  const old = await tx.get(indexPath);
  const ids = assertIndex(old, "proposalIds");
  const answerRecords: { path: string; answer: AssetNoteAnswer }[] = [];
  for (const reply of input.answers ?? []) {
   const note = validateAssetNote(await tx.get(notePath(root, reply.noteId)));
   const existing = await tx.get(answerPath(root, reply.noteId));
   const withdrawn = await tx.get(withdrawalPath(root, reply.noteId));
   const answer = validateAssetNoteAnswer({ schemaVersion: 1, noteId: reply.noteId, author: { kind: "system", component: "studio.shared-change" }, body: reply.body, createdAt: proposal.value.createdAt, proposalId });
   if (!note.valid || !same(note.value.asset, input.asset) || existing !== null || withdrawn !== null || !answer.valid) throw new StudioSharedRefused("invalid_document", "A note cannot be answered.");
   answerRecords.push({ path: answerPath(root, reply.noteId), answer: answer.value });
  }
  const assetIndex = await prepareStudioSharedAssetIndex(tx, accountId, input.asset);
  const next = { proposalIds: [...ids, proposalId] };
  assertStateMutationBudget([proposal.value, next, ...(assetIndex.value === null ? [] : [assetIndex.value]), ...answerRecords.map((item) => item.answer)]);
  await input.within?.(tx, proposalId);
  tx.create(proposalPath(root, proposalId), proposal.value);
  if (old === null) tx.create(indexPath, next); else tx.set(indexPath, next);
  assetIndex.commit();
  for (const answer of answerRecords) tx.create(answer.path, answer.answer);
 });
 return { proposalId };
}

export async function proposeStudioSharedChange(rt: Pick<StudioRuntime, "db" | "clock">, accountId: string, input: SharedProposalInput, fence?: StudioSharedChangeFence): Promise<{ readonly proposalId: string }> {
 if (input.maker.kind === "agent" && input.maker.executor === "connected" && fence === undefined) throw new Error("A connected agent proposal requires an access fence.");
 if (input.maker.kind === "system") throw new StudioSharedRefused("invalid_document", "The proposal does not validate.");
 return proposeSharedChange(rt, accountId, input, fence);
}

/** Why Accept is unavailable: a rule the layer writer would refuse, or a write target that is archived or paused. */
export interface StudioSharedBlocker { readonly kind: "layer" | "lifecycle"; readonly reason: string }
export interface StudioSharedPreview {
 readonly productions: readonly { readonly productionId: string; readonly title: string; readonly href: string; readonly version: number; readonly binding: string; readonly stale: readonly StudioStaleItem[]; readonly stages: readonly StageLink[]; readonly greenlightVoided: boolean; readonly keepsWork: boolean; readonly asksAgain: readonly StageLink[] }[];
 readonly released: readonly { readonly productionId: string; readonly title: string; readonly version: number }[];
 readonly blocked: readonly { readonly productionId: string; readonly title: string; readonly name: string }[];
 readonly blockers: readonly StudioSharedBlocker[];
 readonly lines: readonly string[];
}
/** What a shared write declares it was made from: the production documents a share copied it from (its inputs are exactly that copy), the revision a person's change replaces, and the recordings and transcripts its content names. A first document a person proposed is typed by that person. */
function proposedLineage(proposal: SharedProposal, write: SharedProposal["writes"][number], content: Json | null): StudioArtifactLineage {
 const shareOfProduction = proposal.maker.kind === "system" && write.layer.kind !== "production";
 const base: ArtifactRef[] = shareOfProduction || write.baseRevision === null || write.baseDigest === null ? [] : [{ artifactId: write.artifactId, revision: write.baseRevision, digest: write.baseDigest }];
 const copySource = shareOfProduction ? proposal.writes.find((item) => item.layer.kind === "production") : undefined;
 const moved: ArtifactRef[] = copySource !== undefined && copySource.baseRevision !== null && copySource.baseDigest !== null ? [{ artifactId: copySource.artifactId, revision: copySource.baseRevision, digest: copySource.baseDigest }] : [];
 const refs = [...base, ...moved, ...(content === null ? [] : studioRecordingRefsIn(content))];
 if (refs.length > 0) return { from: "sources", refs };
 return write.baseRevision === null && proposal.maker.kind === "person" && write.layer.kind !== "production" ? { from: "human_input" } : { from: "no_recording_content" };
}

async function writeValues(db: StateDatabase, accountId: string, proposal: SharedProposal, author: StudioPerson): Promise<StudioLayerWrite[]> {
 const result: StudioLayerWrite[] = [];
 for (const write of proposal.writes) {
  if ("remove" in write) {
   result.push({ layer: write.layer, artifactId: write.artifactId, type: write.type, baseRevision: write.baseRevision, remove: true, author, proposalId: proposal.proposalId, lineage: proposedLineage(proposal, write, null) });
  } else {
   const content = await loadJsonValueByDigest(db, scopeFor(accountId, write.layer), "studio-document", write.after);
   result.push({ layer: write.layer, artifactId: write.artifactId, type: write.type, baseRevision: write.baseRevision, content, author, origin: "change_request", proposalId: proposal.proposalId, summary: proposal.summary, lineage: proposedLineage(proposal, write, content)});
  }
 }
 return result;
}
export function studioSharedStageLinks(stale: readonly StudioStaleItem[]): StageLink[] {
 const ids = new Set<string>();
 for (const item of stale) {
  if (item.kind === "decision") {
   ids.add("storyboard");
  } else if (item.kind === "gate") {
   for (const node of STUDIO_DEPENDENCY_GRAPH().evidence) if (item.name.startsWith(`${node.gate} gate evidence`)) ids.add(node.station);
  } else {
   const artifactId = item.name.endsWith(" is no longer current") ? item.name.slice(0, -" is no longer current".length) : null;
   if (artifactId !== null) for (const stage of loadStudioStageRegistry().inPhaseOrder) {
    if (stage.artifacts.patterns.some((pattern) => {
     const actual = artifactId.split("/"), expected = pattern.split("/");
     return actual.length === expected.length && expected.every((part, index) => part === "*" || part === actual[index]);
    })) ids.add(stage.id);
   }
  }
 }
 return loadStudioStageRegistry().inPhaseOrder.filter((stage) => ids.has(stage.id)).map(({ id, label }) => ({ id, label }));
}
async function productionTitle(db: StateDatabase, address: StudioAddress): Promise<string> {
 const value = await db.get(studioTitlePath(address.accountId, address.productionId));
 if (value === null) throw new StateValueIntegrityError("a production has no title");
 return parseStudioTitle(value);
}
function overlaps(type: ArtifactType, shared: Json, own: Json): string[] {
 const definition = sharedAssetDefinitionOf(type);
 if (definition === undefined) return [];
 if (definition.merge === "one_layer") return [object(shared) && typeof shared.name === "string" ? shared.name : definition.name ?? type];
 if (definition.collection === undefined || definition.key === undefined || !object(shared) || !object(own)) return [];
 const left = shared[definition.collection.slice(1)], right = own[definition.collection.slice(1)];
 if (!Array.isArray(left) || !Array.isArray(right)) return [];
 const keys = new Set(right.filter(object).map((entry) => entry[definition.key!]));
 return left.filter(object).filter((entry) => keys.has(entry[definition.key!])).map((entry) => typeof entry.name === "string" && type === "cast" ? entry.name : String(entry[definition.key!]));
}
async function previewOf(rt: StudioRuntime, accountId: string, asset: StudioAssetRef, proposal: SharedProposal): Promise<StudioSharedPreview> {
 // A stored proposal names exact bases. A moved target cannot be simulated as an accept.
 for (const write of proposal.writes) {
  const path = write.layer.kind === "production"
   ? studioArtifactPointerPath(accountId, write.layer.productionId, write.artifactId)
   : studioLayerArtifactPointerPath(accountId, write.layer, write.artifactId);
  const pointer = await rt.db.get<StudioPointer>(path);
  if (pointer !== null && (!validateStudioPointer(pointer).valid || pointer.artifactId !== write.artifactId || pointer.type !== write.type)) {
   throw new StateValueIntegrityError("invalid artifact pointer");
  }
  if ((pointer?.revision ?? null) !== write.baseRevision || (pointer?.digest ?? null) !== write.baseDigest) {
   const reason = "The document changed.";
   return { productions: [], released: [], blocked: [], blockers: [{ kind: "layer", reason }], lines: [reason] };
  }
 }
 const projects = await readStudioProjects(rt.db, accountId);
 const layer = layerOf(asset);
 const author: StudioPerson = { kind: "person", accountId };
 const writes = await writeValues(rt.db, accountId, proposal, author);
 const users = new Set(studioProjectUsers(projects, layer.projectId).map((placement) => placement.productionId));
 for (const write of writes) if (write.layer.kind === "production") users.add(write.layer.productionId);
 // The layer writer's own rules run before the simulation below, which assumes a batch the writer would accept.
 const structural = await prepareStudioLayerRefusals(rt.db, accountId, writes);
 const archived = await readStudioArchived(rt.db, accountId);
 const productions: StudioSharedPreview["productions"][number][] = [];
 const released: StudioSharedPreview["released"][number][] = [];
 const blocked: StudioSharedPreview["blocked"][number][] = [];
 const blockers: StudioSharedBlocker[] = structural.failures.map((failure) => ({ kind: "layer" as const, reason: failure.reason }));
 const observations: string[] = [];
 const version = (proposal.writes.find((write) => same(write.layer, layer))?.baseRevision ?? 0) + 1;
 for (const productionId of [...users].sort()) {
  const address = { accountId, productionId };
  const production = await rt.db.get<Production>(hostedProductionPath(accountId, productionId));
  const ownWrite = writes.some((write) => write.layer.kind === "production" && write.layer.productionId === productionId);
  if (production === null) {
   if (ownWrite) blockers.push({ kind: "lifecycle", reason: "Production not found." });
   continue;
  }
  const title = await productionTitle(rt.db, address);
  // An archived production keeps its documents, placement and collisions, but takes no part in a change until it is restored.
  if (archived.has(productionId)) {
   if (ownWrite) blockers.push({ kind: "lifecycle", reason: `${title} is archived. Restore it before you accept this change.` });
   continue;
  }
  if (ownWrite && (await readStudioWorkFence(rt.db, address)).state === "paused") {
   blockers.push({ kind: "lifecycle", reason: `${title} is paused. Resume it before you accept this change.` });
   continue;
  }
  if (production.status === "cancelled") {
   if (ownWrite) blockers.push({ kind: "lifecycle", reason: "This production cannot share its own document." });
   continue;
  }
  const currentLayers = await loadStudioLayers(rt.db, address);
  const inProgress = production.status === "active" || production.status === "awaiting_review";
  if (ownWrite && (currentLayers.freeze !== null || !inProgress)) {
   blockers.push({
    kind: "lifecycle", reason: currentLayers.freeze !== null || production.status === "completed"
     ? "A released production keeps its existing documents." : "This production cannot share its own document."
   });
   continue;
  }
  if (currentLayers.freeze !== null) {
   const frozen = currentLayers.freeze.layers.find((entry) => same(entry.layer, layer) && entry.type === asset.type);
   released.push({ productionId, title, version: frozen?.revision ?? 0 });
   continue;
  }
  if (!inProgress) continue;
  const own = await loadStudioArtifacts(rt.db, address);
  const placement = studioPlacementOf(projects, productionId);
  const chain = placement === null ? [] : studioProjectChain(projects, placement.projectId);
  const ancestorIds = new Set(chain.map((project) => project.projectId));
  const relevant = writes.filter((write) => write.layer.kind === "production" ? write.layer.productionId === productionId : ancestorIds.has(write.layer.projectId));
  for (const shared of relevant) {
   if (shared.remove === true || shared.layer.kind === "production") continue;
   for (const original of own.filter((entry) => entry.type === shared.type && entry.content !== null && (sharedAssetDefinitionOf(shared.type)?.merge !== "one_layer" || entry.artifactId === shared.artifactId))) {
    const replaced = relevant.find((item) => item.layer.kind === "production" && item.artifactId === original.artifactId);
    if (replaced?.remove === true) continue;
    const content = replaced?.content ?? original.content!;
    for (const name of overlaps(shared.type, shared.content, content)) blocked.push({ productionId, title, name });
   }
  }
  if (blocked.some((item) => item.productionId === productionId) || blockers.some((item) => item.kind === "layer")) continue;
  const before = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const override = { writes: relevant };
  const layers = await loadStudioLayers(rt.db, address, override);
  const effective = effectiveStudioArtifacts(own, layers, override);
  const replacements = effective.artifacts.filter((artifact) => before.artifacts.get(artifact.artifactId)?.digest !== artifact.digest);
  const afterOwn = [...own];
  for (const write of relevant) {
   if (write.layer.kind !== "production") continue;
   const index = afterOwn.findIndex((item) => item.artifactId === write.artifactId);
   const previous = index < 0 ? undefined : afterOwn[index];
   if (write.remove === true) { if (index >= 0) afterOwn.splice(index, 1); continue; }
   const snapshot: StudioArtifactSnapshot = { artifactId: write.artifactId, type: write.type, revision: (previous?.revision ?? 0) + 1, digest: studioDigest(write.content), content: write.content, inputDigest: previous?.inputDigest ?? null };
   if (index < 0) afterOwn.push(snapshot); else afterOwn[index] = snapshot;
  }
  const withLayers = { ...before, ...(before.layers === undefined ? {} : { layers: { ...before.layers, sources: effective.sources, freeze: layers.freeze, sourceSnapshots: [...layers.shared, ...afterOwn.map((snapshot) => ({ ...snapshot, layer: { kind: "production" as const, productionId } }))] } }), ...(before.series === undefined || before.series === null ? {} : { series: { seriesId: before.series.seriesId, artifacts: new Map(layers.seriesState.map((item) => [item.artifactId, item])) } }) };
  const after = studioAfterChange(withLayers, replacements);
  if (!after.plan.ok) for (const failure of after.plan.failures) observations.push(`${title}: ${failure.reason}`);
  const rightsLayers: StudioWriteLayer[] = [...chain.map((project): StudioWriteLayer => ({ kind: "project", projectId: project.projectId })), { kind: "production", productionId }];
  const rights = await listStudioRights(rt.db, accountId, rightsLayers);
  for (const kind of new Set(rights.filter((record) => record.subject === asset.key).map((record) => record.kind))) {
   const coverage = studioRightsCover(rights, { kind, subject: asset.key, at: timestamp(rt) });
   if (!coverage.covered && coverage.reason === "rights_withdrawn") observations.push(`${title}: rights for ${asset.key} were withdrawn.`);
  }
  const stale = await studioStaleOf(rt.db, address, before, after);
  const ownWrites = relevant.filter((write) => write.layer.kind === "production");
  const asksAgain: StageLink[] = [];
  for (const stage of loadStudioStageRegistry().inPhaseOrder) {
   if (!ownWrites.some((write) => stage.artifacts.patterns.includes(write.artifactId))) continue;
   const calls = await readStageCalls(rt.db, address, stage.id);
   if (calls.at(-1)?.call === "accept") asksAgain.push({ id: stage.id, label: stage.label });
  }
  const binding = studioDigest([...before.artifacts.values()].map(({ artifactId, revision, digest }) => [artifactId, revision, digest]).sort((left, right) => String(left[0]).localeCompare(String(right[0]))));
  productions.push({ productionId, title, href: `/studio/${encodeURIComponent(productionId)}`, version, binding, stale, stages: studioSharedStageLinks(stale), greenlightVoided: stale.some((item) => item.kind === "decision"), keepsWork: own.some((item) => item.type === "shot-still" || item.type === "take"), asksAgain });
 }
 const lines: string[] = [];
 lines.push(...observations);
 const target = writes.find((write) => write.remove !== true && same(write.layer, layer));
 const definition = asset.type === "rights" || asset.type === "series-state" ? undefined : sharedAssetDefinitionOf(asset.type);
 let name = definition?.name ?? asset.key;
 if (asset.type === "canon") name = STUDIO_SHARED_ASSETS.types.canon.domains[asset.key as keyof typeof STUDIO_SHARED_ASSETS.types.canon.domains]?.name ?? asset.key;
 if (asset.type === "cast" && target !== undefined && target.remove !== true && object(target.content) && Array.isArray(target.content.members)) {
  const member = target.content.members.find((item) => object(item) && item.id === asset.key);
  if (object(member) && typeof member.name === "string") name = member.name;
 }
 const join = (values: readonly string[]): string => values.length < 2 ? (values[0] ?? "") : values.length === 2 ? `${values[0]} and ${values[1]}` : `${values.slice(0, -1).join(", ")} and ${values.at(-1)}`;
 const plural = asset.type === "canon" && asset.key !== "music";
 const ownerProject = studioProjectChain(projects, layer.projectId).at(-1)!;
 if (ownerProject.kind === "client") lines.push(`Everything made for ${ownerProject.title} uses version ${version}.`);
 for (const production of productions) {
  if (production.stale.length === 0) lines.push(`${production.title} takes version ${version}. Nothing it has made goes out of date.`);
  else {
   lines.push(`${production.title} takes version ${version}.`);
   if (production.greenlightVoided) lines.push(`Its ${name.toLowerCase()} ${plural ? "change" : "changes"}, so its greenlight is voided and you decide it again at Storyboard.`);
   if (production.keepsWork) lines.push("Its stills and takes are kept, and count again once you decide, unless a check finds one that breaks the new version.");
   if (production.stages.length > 0) lines.push(`${join(production.stages.map((stage) => stage.label))} go out of date and are checked again.`);
  }
 }
 const series = ownerProject.kind === "series" || ownerProject.kind === "campaign" ? ownerProject : undefined;
 const source = proposal.maker.kind === "system" ? writes.find((write) => write.layer.kind === "production") : undefined;
 if (source !== undefined && source.layer.kind === "production" && series !== undefined) {
  const title = await productionTitle(rt.db, { accountId, productionId: source.layer.productionId });
  const noun = series.kind === "series" ? "episode" : "piece";
  lines.push(`${name} ${plural ? "move" : "moves"} from ${title} to every ${noun} in ${series.title}.`);
  for (const production of productions) {
   if (production.productionId !== source.layer.productionId && writes.some((write) => write.layer.kind === "production" && write.layer.productionId === production.productionId)) lines.push(`${production.title} holds the same ${name}, so its copy is shared too.`);
   if (production.asksAgain.length > 0) lines.push(`${production.title}'s ${join(production.asksAgain.map((stage) => stage.label))} ${production.asksAgain.length === 1 ? "asks" : "ask"} for your call again, because its own copy moved.`);
  }
 }
 for (const item of released) lines.push(`${item.title} was released with version ${item.version} and keeps it.`);
 if (series?.kind === "campaign") lines.push(`Every new piece starts with version ${version}.`);
 else if (series?.plannedEpisodes !== null && series?.plannedEpisodes !== undefined && users.size < series.plannedEpisodes) {
  const next = users.size + 1;
  lines.push(next === series.plannedEpisodes ? `Episode ${next} starts with version ${version}.` : `Episodes ${next} to ${series.plannedEpisodes} start with version ${version}.`);
 }
 const excluded = [...users].some((productionId) => archived.has(productionId));
 if (productions.length === 0 && released.length === 0 && blocked.length === 0 && blockers.length === 0 && !excluded) lines.push("Nothing has been made with it yet, so nothing goes out of date.");
 for (const item of blocked) lines.push(`${item.title} sets ${item.name} itself. Change it there first.`);
 for (const blocker of blockers) if (!lines.includes(blocker.reason)) lines.push(blocker.reason);
 return { productions, released, blocked, blockers, lines };
}
export async function studioSharedPreview(rt: StudioRuntime, accountId: string, asset: StudioAssetRef, proposalId: string): Promise<StudioSharedPreview> {
 const root = await rootFor(rt.db, accountId, asset);
 const proposal = await proposalOf(rt.db, root, asset, proposalId);
 return previewOf(rt, accountId, asset, proposal);
}
/** Why the preview refuses Accept, as the owner reads it. */
export function studioSharedBlockedReason(preview: StudioSharedPreview): string | null {
 if (preview.blockers.length > 0) return preview.blockers[0]!.reason;
 if (preview.blocked.length > 0) return preview.lines.at(-1) ?? "This change is blocked.";
 return null;
}
/** Binds Accept to what the owner was shown: the proposal, the asset state and the impact, never the clock. */
function acceptDigestOf(accountId: string, asset: StudioAssetRef, state: StudioAssetState, proposal: SharedProposal, preview: StudioSharedPreview): string {
 const sorted = <T>(items: readonly T[]): T[] => [...items].sort((left, right) => canonicalStateJson(left).localeCompare(canonicalStateJson(right)));
 return studioDigest({
  accountId, asset, proposalId: proposal.proposalId, writes: proposal.writes, state: state.viewDigest,
  productions: sorted(preview.productions.map((item) => ({
   productionId: item.productionId, title: item.title, version: item.version, binding: item.binding, stale: sorted(item.stale),
   stages: sorted(item.stages.map((stage) => stage.id)), greenlightVoided: item.greenlightVoided, keepsWork: item.keepsWork, asksAgain: sorted(item.asksAgain.map((stage) => stage.id)),
  }))),
  released: sorted(preview.released), blocked: sorted(preview.blocked), blockers: sorted(preview.blockers), lines: sorted(preview.lines),
 });
}
export interface StudioSharedCall {
 readonly proposalId: string; readonly viewDigest: string; readonly acceptDigest: string; readonly preview: StudioSharedPreview;
}
/** The waiting call the owner sees. Accept rebuilds it with the same builder before it writes. */
export async function readStudioSharedCall(rt: StudioRuntime, accountId: string, asset: StudioAssetRef, state?: StudioAssetState): Promise<StudioSharedCall | null> {
 const current = state ?? await readStudioAssetState(rt.db, accountId, asset);
 if (current.pending === null) return null;
 const preview = await previewOf(rt, accountId, asset, current.pending);
 return { proposalId: current.pending.proposalId, viewDigest: current.viewDigest, acceptDigest: acceptDigestOf(accountId, asset, current, current.pending, preview), preview };
}
/** Replay a projection's mutable reads in the transaction that authorizes its response or write. */
export function observeStudioSharedReads(db: StateDatabase): { readonly reader: StateDatabase; readonly assertCurrent: StudioSharedChangeFence } {
 const values = new Map<string, string>();
 let moved = false;
 const record = <T>(path: string, value: T | null): T | null => {
  if (path.includes("/stateValues/") || path.includes("/revisions/")) return value;
  const serialized = canonicalStateJson(value);
  const previous = values.get(path);
  if (previous !== undefined && previous !== serialized) moved = true;
  else values.set(path, serialized);
  return value;
 };
 const reader: StateDatabase = {
  get: async <T>(path: string) => record(path, await db.get<T>(path)),
  listActions: db.listActions.bind(db),
  transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
   get: async <V>(path: string) => record(path, await tx.get<V>(path)),
   create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
  })),
 };
 studioRecordingsThrough(reader, db);
 return {
  reader, assertCurrent: async (tx) => {
   if (moved) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
   for (const [path, expected] of values) if (canonicalStateJson(await tx.get(path)) !== expected) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
  }
 };
}

/** A shared asset's production recompiles are journaled under that asset, in the same transaction as its decision. One asset's failing entry never holds another asset's accept. */
const SHARED_RECOMPILE_FORMAT = "studio-shared-recompile-v1" as const;
const SHARED_RECOMPILE_LIMIT = 16;
interface SharedRecompileEntry { readonly proposalId: string; readonly productionIds: readonly string[]; readonly failures?: number; readonly reason?: string }
interface SharedRecompileJournal { readonly format: typeof SHARED_RECOMPILE_FORMAT; readonly entries: readonly SharedRecompileEntry[] }
function recompileJournalOf(value: unknown): SharedRecompileJournal {
 if (value === null) return { format: SHARED_RECOMPILE_FORMAT, entries: [] };
 const journal = value as { readonly format?: unknown; readonly entries?: unknown };
 if (typeof value !== "object" || Array.isArray(value) || journal.format !== SHARED_RECOMPILE_FORMAT || !Array.isArray(journal.entries) || journal.entries.length > SHARED_RECOMPILE_LIMIT) throw new StateConflict("invalid shared recompile journal");
 for (const entry of journal.entries as readonly SharedRecompileEntry[]) {
  if (typeof entry !== "object" || entry === null || typeof entry.proposalId !== "string" || !Array.isArray(entry.productionIds) || !entry.productionIds.every((id) => typeof id === "string") || (entry.failures !== undefined && (!Number.isSafeInteger(entry.failures) || entry.failures < 0)) || (entry.reason !== undefined && typeof entry.reason !== "string")) throw new StateConflict("invalid shared recompile journal");
 }
 return value as SharedRecompileJournal;
}

/** The recompile journal of one asset: a document per asset in the asset's project layer, so one asset's failures never reach another's accept. */
const recompileJournalPath = (root: string, asset: StudioAssetRef): string => `${root}/sharedRecompiles/${keyOf(asset)}`;
/** The productions an accepted version reaches: the asset's project placements and each production layer it writes. */
async function sharedRecompileUsers(db: Pick<StateDatabase, "get">, accountId: string, asset: StudioAssetRef, writes: readonly { readonly layer: { readonly kind: string; readonly productionId?: string } }[]): Promise<string[]> {
 const projects = await readStudioProjects(db, accountId);
 const users = new Set(studioProjectUsers(projects, asset.projectId).map((placement) => placement.productionId));
 for (const write of writes) if (write.layer.kind === "production" && write.layer.productionId !== undefined) users.add(write.layer.productionId);
 return [...users];
}
/** Recompile each named production's derived plan. A production that is archived, frozen, stopped or absent is skipped, as before. */
async function recompileSharedUsers(rt: StudioRuntime, accountId: string, productionIds: readonly string[]): Promise<void> {
 const archived = await readStudioArchived(rt.db, accountId);
 let failed: { readonly error: unknown } | null = null;
 for (const productionId of productionIds) {
  if (archived.has(productionId)) continue;
  const address = { accountId, productionId };
  try {
   const production = await rt.db.get<Production>(hostedProductionPath(accountId, productionId));
   if (production === null || (production.status !== "active" && production.status !== "awaiting_review")) continue;
   if ((await loadStudioLayers(rt.db, address)).freeze !== null) continue;
   // This recompiles the derived plan only. Work, acts and decisions stay with the production's own controller.
   await recompileStudioPlan(rt.db, address, rt.clock === undefined ? {} : { clock: rt.clock });
  } catch (error) {
   // Archive or pause can win after the read above; only that production is skipped.
   if (error instanceof StudioWorkStopped) continue;
   failed ??= { error };
  }
 }
 if (failed !== null) throw failed.error;
}
const RECOMPILE_UNREADABLE = "The shared change's recompile record could not be read.";
/**
 * A read of the journal that recompiles nothing and writes nothing. An invalid journal is reported as waiting entries and a
 * reason, not thrown, so a page that shows it still loads.
 */
export async function readStudioSharedRecompileState(rt: StudioRuntime, accountId: string, asset: StudioAssetRef): Promise<{ readonly waiting: number; readonly reason: string | null }> {
 const path = recompileJournalPath(await rootFor(rt.db, accountId, asset), asset);
 const raw = await rt.db.get(path);
 try {
  const entries = recompileJournalOf(raw).entries;
  const failed = entries.find((entry) => (entry.failures ?? 0) > 0);
  return { waiting: entries.length, reason: failed?.reason ?? null };
 } catch {
  return { waiting: 1, reason: RECOMPILE_UNREADABLE };
 }
}

/** Takes one entry out of the journal. An entry that is already gone is left alone and nothing is written, so two replays of it agree. */
async function dropRecompileEntry(rt: StudioRuntime, path: string, proposalId: string): Promise<void> {
 await rt.db.transaction(async (tx) => {
  const journal = recompileJournalOf(await tx.get(path));
  if (journal.entries.every((item) => item.proposalId !== proposalId)) return;
  tx.set(path, { format: SHARED_RECOMPILE_FORMAT, entries: journal.entries.filter((item) => item.proposalId !== proposalId) });
 });
}

/**
 * Replays the journaled recompiles of one asset, in order. An entry leaves the journal once its productions recompiled. A
 * production that fails keeps its entry, with a count and the reason, and the entries after it still run: the failure is
 * durable and counted, and it is never thrown at the accept that queued it. Returns how many entries still wait. An invalid
 * journal, or an asset that does not exist, still throws. Each entry whose recompile fails counts one failure per attempt;
 * the count is written here, in the accept's recovery, never on a page read.
 */
export async function recoverStudioSharedRecompiles(rt: StudioRuntime, accountId: string, asset: StudioAssetRef): Promise<{ readonly waiting: number }> {
 const path = recompileJournalPath(await rootFor(rt.db, accountId, asset), asset);
 for (const entry of recompileJournalOf(await rt.db.get(path)).entries) {
  try {
   await recompileSharedUsers(rt, accountId, entry.productionIds);
  } catch (error) {
   const reason = error instanceof Error ? error.message : String(error);
   await rt.db.transaction(async (tx) => {
    const journal = recompileJournalOf(await tx.get(path));
    tx.set(path, { format: SHARED_RECOMPILE_FORMAT, entries: journal.entries.map((item) => item.proposalId === entry.proposalId ? { ...item, failures: (item.failures ?? 0) + 1, reason } : item) });
   });
   continue;
  }
  await dropRecompileEntry(rt, path, entry.proposalId);
 }
 return { waiting: recompileJournalOf(await rt.db.get(path)).entries.length };
}

/**
 * The retry an asset's page runs each time it opens, so an accept that stopped before its recompiles finished is finished
 * by the next visit. It replays the journal as the accept's recovery does, and an entry leaves the journal once its
 * productions recompiled, which is idempotent: a recompile that finds its plan current changes nothing. A recompile that
 * fails leaves its entry exactly as it was. Only the accept's own recovery counts a failure, so reopening a page, or
 * reading it twice at once, never changes a count. A journal that cannot be read, or a recompile that fails, is not
 * thrown: the answer says how many entries still wait and why.
 */
export async function retryStudioSharedRecompiles(rt: StudioRuntime, accountId: string, asset: StudioAssetRef): Promise<{ readonly waiting: number; readonly reason: string | null }> {
 const path = recompileJournalPath(await rootFor(rt.db, accountId, asset), asset);
 let entries: readonly SharedRecompileEntry[];
 try { entries = recompileJournalOf(await rt.db.get(path)).entries; }
 catch { return { waiting: 1, reason: RECOMPILE_UNREADABLE }; }
 for (const entry of entries) {
  try { await recompileSharedUsers(rt, accountId, entry.productionIds); }
  catch { continue; }
  await dropRecompileEntry(rt, path, entry.proposalId);
 }
 return readStudioSharedRecompileState(rt, accountId, asset);
}


/** Accepts exactly the displayed proposal in the layer writer's atomic batch. A production recompile that fails after the decision is counted in recompileWaiting, never thrown. */
export async function acceptStudioSharedProposal(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly proposalId: string; readonly viewDigest: string; readonly acceptDigest: string }): Promise<{ readonly revisions: readonly ArtifactRef[]; readonly recompileWaiting: number }> {
 personOf(accountId, person);
 const root = await rootFor(rt.db, accountId, input.asset);
 const existing = await decisionOf(rt.db, root, input.proposalId);
 if (existing !== null) {
  if (existing.outcome !== "accepted") throw new StudioSharedRefused("not_waiting", "This proposal was sent back.");
  const { waiting } = await recoverStudioSharedRecompiles(rt, accountId, input.asset);
  return { revisions: existing.revisions.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })), recompileWaiting: waiting };
 }
 const observed = observeStudioSharedReads(rt.db);
 const state = await readStudioAssetState(observed.reader, accountId, input.asset);
 if (state.viewDigest !== input.viewDigest) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
 if (state.pending?.proposalId !== input.proposalId) throw new StudioSharedRefused("not_waiting", "There is nothing to make a call on yet.");
 if (state.notes.some((item) => item.state === "open" || item.state === "sent")) throw new StudioSharedRefused("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
 const preview = await previewOf({ ...rt, db: observed.reader }, accountId, input.asset, state.pending);
 if (acceptDigestOf(accountId, input.asset, state, state.pending, preview) !== input.acceptDigest) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
 const reason = studioSharedBlockedReason(preview);
 if (reason !== null) throw new StudioSharedRefused("blocked", reason);
 const users = await sharedRecompileUsers(rt.db, accountId, input.asset, state.pending.writes);
 const writes = await writeValues(rt.db, accountId, state.pending, person);
 const rootIndex = await rt.db.get(proposalIndex(root, input.asset));
 const rootNotes = await rt.db.get(noteIndex(root, input.asset));
 try {
  const revisions = await writeStudioLayerArtifacts(rt.db, accountId, writes, {
   ...(rt.clock === undefined ? {} : { clock: rt.clock }), sharedAsset: input.asset, within: async (tx) => {
    if (!same(await tx.get(proposalIndex(root, input.asset)), rootIndex) || !same(await tx.get(noteIndex(root, input.asset)), rootNotes)) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
    await observed.assertCurrent(tx);
    const decision = await tx.get(decisionPath(root, input.proposalId));
    if (decision !== null) throw new StateConflict("the proposal was decided");
    for (const note of state.notes) {
     if (!same(await tx.get(notePath(root, note.note.id)), note.note) || !same(await tx.get(answerPath(root, note.note.id)), note.answer) || !same(await tx.get(withdrawalPath(root, note.note.id)), note.withdrawal)) throw new StudioSharedRefused("view_changed", "The notes changed. Reload and try again.");
    }
    const path = recompileJournalPath(root, input.asset), raw = await tx.get(path), journal = recompileJournalOf(raw);
    if (journal.entries.length >= SHARED_RECOMPILE_LIMIT) throw new StudioSharedRefused("blocked", "Too many shared changes are waiting to reach their productions.");
    const next: SharedRecompileJournal = { format: SHARED_RECOMPILE_FORMAT, entries: [...journal.entries, { proposalId: input.proposalId, productionIds: users }] };
    if (raw === null) tx.create(path, next); else tx.set(path, next);
   }
  });
  const { waiting } = await recoverStudioSharedRecompiles(rt, accountId, input.asset);
  return { revisions: revisions.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })), recompileWaiting: waiting };
 } catch (error) {
  const decided = await decisionOf(rt.db, root, input.proposalId);
  if (decided?.outcome === "accepted") {
   const { waiting } = await recoverStudioSharedRecompiles(rt, accountId, input.asset);
   return { revisions: decided.revisions.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })), recompileWaiting: waiting };
  }
  if (error instanceof SharedProposalWriteRefused) throw new StudioSharedRefused(error.code, error.message);
  if (error instanceof StudioArtifactConflict || error instanceof StateConflict) throw new StudioSharedRefused("view_changed", "The document changed. Reload and try again.");
  if (error instanceof StudioArtifactRefused) throw new StudioSharedRefused("blocked", error.failures[0]?.reason ?? error.message);
  throw error;
 }
}

/**
 * `within` runs in the decision's own transaction, after its reads and before its first write, so whatever it writes commits with the
 * decision or not at all. It is told the notes the decision sends and who made the proposal.
 */
export async function sendBackStudioSharedProposal(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly proposalId: string; readonly viewDigest: string }, within?: (tx: StateTransaction, sent: { readonly noteIds: readonly string[]; readonly maker: SharedProposal["maker"] }) => Promise<void>): Promise<void> {
 personOf(accountId, person);
 const root = await rootFor(rt.db, accountId, input.asset);
 const observed = observeStudioSharedReads(rt.db);
 const state = await readStudioAssetState(observed.reader, accountId, input.asset);
 if (state.viewDigest !== input.viewDigest) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
 if (state.pending?.proposalId !== input.proposalId) throw new StudioSharedRefused("not_waiting", "There is nothing to make a call on yet.");
 const notes = state.notes.filter((item) => item.state === "open" && (item.note.madeOn === null || item.note.madeOn.proposalId === input.proposalId));
 if (notes.length === 0) throw new StudioSharedRefused("note_required", "Add a note first: say what should change.");
 const index = await rt.db.get(noteIndex(root, input.asset));
 await rt.db.transaction(async (tx) => {
  await observed.assertCurrent(tx);
  if (!same(await tx.get(noteIndex(root, input.asset)), index) || await tx.get(decisionPath(root, input.proposalId)) !== null) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
  for (const note of notes) if (await tx.get(answerPath(root, note.note.id)) !== null || await tx.get(withdrawalPath(root, note.note.id)) !== null) throw new StudioSharedRefused("view_changed", "The notes changed. Reload and try again.");
  const decision: SharedProposalDecision = { schemaVersion: 1, proposalId: input.proposalId, outcome: "sent_back", actor: person, at: timestamp(rt), revisions: [], noteIds: notes.map((item) => item.note.id) };
  await within?.(tx, { noteIds: decision.noteIds, maker: state.pending!.maker });
  tx.create(decisionPath(root, input.proposalId), decision);
 });
}
/**
 * `within` runs in the note's own transaction, after its reads and before its first write, so whatever it writes commits with the
 * note or not at all. `pending` says a proposal waits on the asset, in which case the note is answered by its send back.
 */
export async function pinStudioAssetNote(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly viewDigest: string; readonly body: string }, within?: (tx: StateTransaction, pinned: { readonly noteId: string; readonly pending: boolean }) => Promise<void>): Promise<{ readonly noteId: string }> {
 personOf(accountId, person);
 const root = await rootFor(rt.db, accountId, input.asset);
 const observed = observeStudioSharedReads(rt.db);
 const state = await readStudioAssetState(observed.reader, accountId, input.asset);
 if (state.viewDigest !== input.viewDigest) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
 const noteId = id("note");
 const checked = validateAssetNote({ schemaVersion: 1, id: noteId, asset: input.asset, madeOn: state.pending === null ? null : { proposalId: state.pending.proposalId }, author: person, body: input.body, createdAt: timestamp(rt) });
 if (!checked.valid) throw new StudioSharedRefused("invalid_body", "A note needs 1 to 2000 characters.");
 const old = await rt.db.get(noteIndex(root, input.asset));
 await rt.db.transaction(async (tx) => {
  await observed.assertCurrent(tx);
  if (!same(await tx.get(noteIndex(root, input.asset)), old)) throw new StudioSharedRefused("view_changed", "The notes changed. Reload and try again.");
  if (state.pending !== null && await tx.get(decisionPath(root, state.pending.proposalId)) !== null) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
  const next = { noteIds: [...assertIndex(old, "noteIds"), noteId] };
  await within?.(tx, { noteId, pending: state.pending !== null });
  tx.create(notePath(root, noteId), checked.value);
  if (old === null) tx.create(noteIndex(root, input.asset), next); else tx.set(noteIndex(root, input.asset), next);
 });
 return { noteId };
}
export async function withdrawStudioAssetNote(rt: StudioRuntime, accountId: string, person: StudioPerson, input: { readonly asset: StudioAssetRef; readonly noteId: string }): Promise<void> {
 personOf(accountId, person);
 const root = await rootFor(rt.db, accountId, input.asset);
 await rt.db.transaction(async (tx) => {
  const note = validateAssetNote(await tx.get(notePath(root, input.noteId)));
  const answer = await tx.get(answerPath(root, input.noteId));
  const withdrawal = await tx.get(withdrawalPath(root, input.noteId));
  if (!note.valid || !same(note.value.asset, input.asset)) throw new StudioSharedRefused("not_found", "Note not found.");
  if (note.value.author.accountId !== person.accountId) throw new StudioSharedRefused("not_author", "Only its author can withdraw this note.");
  if (answer !== null || withdrawal !== null) throw new StudioSharedRefused("not_open", "This note is no longer open.");
  tx.create(withdrawalPath(root, input.noteId), { schemaVersion: 1, noteId: input.noteId, by: person, at: timestamp(rt) });
 });
}
export async function answerStudioAssetNote(db: StateDatabase, accountId: string, input: { readonly asset: StudioAssetRef; readonly noteId: string; readonly author: Principal; readonly body: string; readonly proposalId: string | null }): Promise<void> {
 const root = await rootFor(db, accountId, input.asset);
 const checked = validateAssetNoteAnswer({ schemaVersion: 1, noteId: input.noteId, author: input.author, body: input.body, createdAt: new Date().toISOString(), proposalId: input.proposalId });
 if (!checked.valid) throw new StudioSharedRefused("invalid_body", "An answer needs 1 to 2000 characters.");
 if (input.author.kind === "person" && input.author.accountId !== accountId || input.author.kind === "agent" && input.author.onBehalfOf !== accountId) throw new StudioSharedRefused("not_found", "Note not found.");
 await db.transaction(async (tx) => {
  const note = validateAssetNote(await tx.get(notePath(root, input.noteId)));
  const answer = await tx.get(answerPath(root, input.noteId));
  const withdrawal = await tx.get(withdrawalPath(root, input.noteId));
  if (!note.valid || !same(note.value.asset, input.asset)) throw new StudioSharedRefused("not_found", "Note not found.");
  if (answer !== null || withdrawal !== null) throw new StudioSharedRefused("not_open", "This note is no longer open.");
  tx.create(answerPath(root, input.noteId), checked.value);
 });
}

/** Proposes sharing an authored document with an eligible ancestor. */
export async function proposeStudioShareUp(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, input: { readonly stageId: StageId; readonly viewDigest: string; readonly projectId?: string }): Promise<{ readonly proposalId: string; readonly assetPath: string }> {
 personOf(address.accountId, person);
 const stage = loadStudioStageRegistry().byId[input.stageId];
 const artifactId = stage?.artifacts.primary;
 if (artifactId === null || artifactId === undefined || !["cast", "canon", "references", "direction-book"].includes(artifactId)) throw new StudioSharedRefused("nothing_to_share", "Everything here is already shared.");
 const observed = observeStudioSharedReads(rt.db);
 // The archive is read through the fenced reader, so an archive before the commit leaves no proposal behind.
 const archived = await readStudioArchived(observed.reader, address.accountId);
 if (archived.has(address.productionId)) throw new StudioSharedRefused("not_found", "Production not found.");
 const view = await readStudioStageView({ ...rt, db: observed.reader }, address, person, input.stageId, { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" });
 if (view.viewDigest !== input.viewDigest) throw new StudioSharedRefused("view_changed", "This changed. Reload and try again.");
 const projects = await readStudioProjects(rt.db, address.accountId);
 const placement = studioPlacementOf(projects, address.productionId);
 if (placement === null) throw new StudioSharedRefused("nothing_to_share", "Everything here is already shared.");
 const own = await readStudioArtifact(rt.db, { ...address, artifactId });
 if (own === null || own.content === null || !object(own.content)) throw new StudioSharedRefused("nothing_to_share", "Everything here is already shared.");
 const definition = sharedAssetDefinitionOf(own.revision.type);
 if (definition === undefined) throw new StudioSharedRefused("nothing_to_share", "Everything here is already shared.");
 const ancestors = studioProjectChain(projects, placement.projectId).reverse().filter((project) => definition.layers.includes(project.kind));
 const project = input.projectId === undefined ? ancestors[0] : ancestors.find((candidate) => candidate.projectId === input.projectId);
 if (project === undefined) throw new StudioSharedRefused("nothing_to_share", "No selected project can hold this document.");
 const layer: StudioLayer = { kind: "project", projectId: project.projectId };
 const shared = await readStudioLayerArtifact(rt.db, address.accountId, layer, artifactId);
 const entries = definition.collection === undefined ? null : own.content[definition.collection.slice(1)];
 if (definition.merge === "keyed_union" && (!Array.isArray(entries) || entries.length === 0)) throw new StudioSharedRefused("nothing_to_share", "Everything here is already shared.");
 if (definition.merge === "one_layer" && shared !== null) throw new StudioSharedRefused("nothing_to_share", "Everything here is already shared.");
 let sharedContent: Json;
 let moved: Json[];
 let key: string;
 if (definition.merge === "keyed_union" && definition.collection !== undefined && definition.key !== undefined && Array.isArray(entries)) {
  moved = entries.filter(object);
  const first = moved[0];
  if (first === undefined || !object(first) || typeof first[definition.key] !== "string") throw new StudioSharedRefused("invalid_document", "The shared entry has no key.");
  const firstKey = first[definition.key] as string;
  const domain = definition.assets === "domain" ? Object.keys(definition.domains ?? {}).find((name) => moved.some((entry) => object(entry) && entry.domain === name)) : undefined;
  if (definition.assets === "domain" && domain === undefined) throw new StudioSharedRefused("invalid_document", "The shared entry has no key.");
  key = definition.assets === "domain" ? domain! : definition.assets === "whole" ? artifactId : firstKey;
  const previous = shared?.content;
  const old = object(previous) && Array.isArray(previous[definition.collection.slice(1)]) ? previous[definition.collection.slice(1)] as Json[] : [];
  sharedContent = { ...(object(previous) ? previous : own.content), ...(artifactId === "cast" ? {} : { scope: "project" }), [definition.collection.slice(1)]: [...old, ...moved] };
 } else {
  moved = [own.content];
  sharedContent = { ...own.content, scope: "project" };
  key = artifactId;
 }
 const asset = studioAssetRefSchema.parse({ projectId: project.projectId, type: artifactId, key });
 const writes: SharedWriteInput[] = [{ layer, artifactId, type: own.revision.type, baseRevision: shared?.pointer.revision ?? null, content: sharedContent }];
 const users = [...studioProjectUsers(projects, layer.projectId)].sort((left, right) => Number(right.productionId === address.productionId) - Number(left.productionId === address.productionId));
 for (const user of users) {
  if (archived.has(user.productionId)) continue;
  const userAddress = { accountId: address.accountId, productionId: user.productionId };
  const lifecycle = await observed.reader.get<Production>(hostedProductionPath(address.accountId, user.productionId));
  if (lifecycle === null || (lifecycle.status !== "active" && lifecycle.status !== "awaiting_review") || (await loadStudioLayers(observed.reader, userAddress)).freeze !== null) {
   if (user.productionId === address.productionId) throw new StudioSharedRefused("view_changed", "This production cannot share its own document.");
   continue;
  }
  const record = await readStudioArtifact(rt.db, { accountId: address.accountId, productionId: user.productionId, artifactId });
  if (record === null || !object(record.content)) continue;
  let content: Json | null = null;
  if (definition.merge === "keyed_union" && definition.collection !== undefined && Array.isArray(record.content[definition.collection.slice(1)])) {
   const collection = record.content[definition.collection.slice(1)] as Json[];
   const remaining = collection.filter((entry) => !moved.some((item) => same(item, entry)));
   if (remaining.length !== collection.length) content = { ...record.content, [definition.collection.slice(1)]: remaining };
  } else if (same(record.content, own.content)) {
   writes.push({ layer: { kind: "production", productionId: user.productionId }, artifactId, type: record.revision.type, baseRevision: record.pointer.revision, remove: true });
  }
  if (content !== null) writes.push({ layer: { kind: "production", productionId: user.productionId }, artifactId, type: record.revision.type, baseRevision: record.pointer.revision, content });
 }
 if (writes.length > 20) throw new StudioSharedRefused("too_many_productions", "This would change more than 20 productions in one step, which the studio cannot do yet.");
 const result = await proposeSharedChange(rt, address.accountId, { asset, maker: { kind: "system", component: "studio.share" }, summary: `Shared from ${view.productionTitle}.`, writes, request: null }, observed.assertCurrent);
 return { ...result, assetPath: studioAssetPath(asset) };
}
