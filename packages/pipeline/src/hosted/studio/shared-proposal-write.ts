import type { ArtifactType } from "../../../../core/src/studio/common.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { validateAssetNote, validateAssetNoteAnswer, validateAssetNoteWithdrawal } from "../../../../core/src/studio/asset-note.ts";
import { validateSharedProposal, validateSharedProposalDecision, type SharedProposalDecision } from "../../../../core/src/studio/shared-proposal.ts";
import { studioAssetRefSchema, type StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import type { StudioRevision, StudioRevisionCopySource } from "../../../../core/src/studio/revision.ts";
import { type Json, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson, loadJsonValueByDigest, stateScopePath, studioProjectStateScope, StateValueIntegrityError, type StateScope } from "../state-values.ts";
import { studioDigest, studioProductionScope } from "./contract.ts";
import { checkedStudioProjects, studioProjectUsers, studioProjectsPath } from "./projects.ts";
import type { StudioLayerWrite, StudioWriteLayer } from "./scope-store.ts";

export class SharedProposalWriteRefused extends Error {
 constructor(readonly code: "not_found" | "notes_open" | "not_waiting" | "view_changed" | "invalid_document", message: string) { super(message); this.name = "SharedProposalWriteRefused"; }
}
const same = (a: unknown, b: unknown): boolean => canonicalStateJson(a) === canonicalStateJson(b);
const object = (value: Json | null): value is Record<string, Json> => value !== null && typeof value === "object" && !Array.isArray(value);

export type StudioSharedChange = "added" | "removed" | "changed";
export interface StudioSharedAssetDelta {
 readonly foreign: boolean;
 readonly keys: ReadonlyMap<string, StudioSharedChange>;
 readonly entries: { readonly added: ReadonlyMap<string, string>; readonly removed: ReadonlyMap<string, string> };
}

/** Compare the published documents, retaining only identities whose content changed. */
export function studioSharedAssetDelta(type: ArtifactType, artifactId: string, before: Json | null, after: Json | null): StudioSharedAssetDelta {
 const keys = new Map<string, StudioSharedChange>();
 const changes = { added: new Map<string, string>(), removed: new Map<string, string>() };
 const foreign = (): StudioSharedAssetDelta => ({ foreign: true, keys, entries: changes });
 if (same(before, after)) return { foreign: false, keys, entries: changes };
 const change: StudioSharedChange = before === null ? "added" : after === null ? "removed" : "changed";
 if (type === "series-state") {
  if (artifactId !== "series-state" || !object(before) || !object(after)) return foreign();
  const { intro: _oldIntro, ...oldRest } = before, { intro: _newIntro, ...newRest } = after;
  if (!same(oldRest, newRest)) return foreign();
  keys.set("intro", change);
  return { foreign: false, keys, entries: changes };
 }
 const definition = sharedAssetDefinitionOf(type);
 if (definition === undefined) return foreign();
 if (type === "product" || type === "ident") {
  const prefix = `${type}/`, key = artifactId.startsWith(prefix) ? artifactId.slice(prefix.length) : "";
  if (key.length === 0 || (before !== null && (!object(before) || before.id !== key)) || (after !== null && (!object(after) || after.id !== key))) return foreign();
  keys.set(key, change);
  return { foreign: false, keys, entries: changes };
 }
 if (definition.merge === "one_layer") {
  if (artifactId !== type) return foreign();
  keys.set(type, change);
  return { foreign: false, keys, entries: changes };
 }
 if (definition.collection === undefined || definition.key === undefined || (before !== null && !object(before)) || (after !== null && !object(after))) return foreign();
 const collection = definition.collection.slice(1), keyField = definition.key;
 let otherFieldsChanged = false;
 if (before !== null && after !== null && object(before) && object(after)) {
  const { [collection]: _old, ...oldRest } = before, { [collection]: _next, ...newRest } = after;
  otherFieldsChanged = !same(oldRest, newRest);
  if (otherFieldsChanged && definition.assets !== "whole") return foreign();
 }
 const entries = (value: Json | null): Map<string, Record<string, Json>> | null => {
  if (value === null) return new Map();
  if (!object(value) || !Array.isArray(value[collection])) return null;
  const result = new Map<string, Record<string, Json>>();
  for (const entry of value[collection]) {
   if (!object(entry) || typeof entry[keyField] !== "string" || (definition.assets === "domain" && typeof entry.domain !== "string")) return null;
   const key = entry[keyField] as string;
   if (result.has(key)) return null;
   result.set(key, entry);
  }
  return result;
 };
 const old = entries(before), next = entries(after);
 if (old === null || next === null) return foreign();
 const add = (key: string, kind: StudioSharedChange): void => {
  const prior = keys.get(key);
  keys.set(key, prior === undefined || prior === kind ? kind : "changed");
 };
 for (const key of new Set([...old.keys(), ...next.keys()])) {
  const a = old.get(key), b = next.get(key);
  if (a !== undefined && b !== undefined && same(a, b)) continue;
  const kind: StudioSharedChange = a === undefined ? "added" : b === undefined ? "removed" : "changed";
  if (a === undefined && b !== undefined) changes.added.set(key, canonicalStateJson(b));
  if (b === undefined && a !== undefined) changes.removed.set(key, canonicalStateJson(a));
  const oldIdentity = a === undefined ? null : definition.assets === "whole" ? type : definition.assets === "domain" ? a.domain : a[keyField];
  const newIdentity = b === undefined ? null : definition.assets === "whole" ? type : definition.assets === "domain" ? b.domain : b[keyField];
  if (typeof oldIdentity === "string") add(oldIdentity, kind);
  if (typeof newIdentity === "string") add(newIdentity, kind);
 }
 if (definition.assets === "whole" && (otherFieldsChanged || keys.size === 0)) keys.set(type, otherFieldsChanged ? "changed" : change);
 return { foreign: false, keys, entries: changes };
}

/** Bind every change in a proposal to its filed asset, or to a verified share-up move. */
export function bindStudioSharedAssets(asset: StudioAssetRef, shareUp: boolean, items: readonly { readonly layer: StudioWriteLayer; readonly type: ArtifactType; readonly delta: StudioSharedAssetDelta }[]): { readonly refs: readonly StudioAssetRef[] } | { readonly refused: "names" | "includes" } {
 if (asset.type === "rights") return { refused: "names" };
 const definition = sharedAssetDefinitionOf(asset.type);
 if (!studioAssetRefSchema.safeParse(asset).success || (asset.type === "series-state" ? asset.key !== "intro" : definition === undefined || (asset.type === "canon" ? definition.domains?.[asset.key] === undefined : asset.type !== "cast" && asset.type !== "product" && asset.type !== "ident" && asset.key !== asset.type))) return { refused: "names" };
 const layer = { kind: "project" as const, projectId: asset.projectId };
 for (const item of items) {
  if (item.type !== asset.type || (item.layer.kind !== "production" && !same(item.layer, layer))) return { refused: "names" };
  if (item.delta.foreign) return { refused: "includes" };
 }
 const changed = new Set(items.flatMap((item) => [...item.delta.keys.keys()]));
 if (!shareUp && [...changed].some((key) => key !== asset.key)) return { refused: changed.has(asset.key) ? "includes" : "names" };
 if (shareUp) {
  const owner = items.filter((item) => same(item.layer, layer));
  if (!owner.some((item) => item.delta.keys.has(asset.key))) return { refused: "names" };
  for (const item of items) for (const [key, kind] of item.delta.keys) {
   if (item.layer.kind !== "production") {
    if (key !== asset.key && kind !== "added") return { refused: "includes" };
   } else if (kind !== "removed" || !owner.some((entry) => entry.delta.keys.get(key) === "added")) return { refused: "includes" };
  }
  for (const item of items) {
   if (item.layer.kind !== "production") continue;
   for (const [key, content] of item.delta.entries.removed) {
    if (!owner.some((entry) => entry.delta.entries.added.get(key) === content)) return { refused: "includes" };
   }
  }
 }
 const refs = [...new Set([asset.key, ...changed])].sort().map((key) => ({ ...asset, key }));
 if (refs.some((ref) => !studioAssetRefSchema.safeParse(ref).success)) return { refused: "includes" };
 return { refs };
}

export interface StudioSharedWriteAuthorization {
 readonly copiedFrom: StudioRevisionCopySource | null;
 readonly authorize: (tx: StateTransaction, revisions: readonly StudioRevision[]) => Promise<{ readonly path: string; readonly value: SharedProposalDecision }>;
}

/** Derive the exact identities from verified immutable documents before the write transaction. */
export async function prepareStudioSharedWriteAuthorization(db: StateDatabase, accountId: string, writes: readonly StudioLayerWrite[], asset: StudioAssetRef | undefined, removedDigest: string): Promise<StudioSharedWriteAuthorization | null> {
 const named = writes.filter((write) => write.proposalId !== undefined);
 if (named.length === 0) return null;
 const proposalId = named[0]!.proposalId!;
 if (named.length !== writes.length || named.some((write) => write.proposalId !== proposalId) || asset === undefined || !studioAssetRefSchema.safeParse(asset).success) throw new SharedProposalWriteRefused("not_found", "The stored shared proposal is required.");
 const layer: StateScope = studioProjectStateScope(accountId, asset.projectId);
 const root = stateScopePath(layer), proposalPath = `${root}/sharedProposals/${proposalId}`, decisionPath = `${root}/sharedProposalDecisions/${proposalId}`;
 const raw = await db.get(proposalPath), proposal = validateSharedProposal(raw);
 if (!proposal.valid || proposal.value.proposalId !== proposalId || !same(proposal.value.asset, asset)) throw new SharedProposalWriteRefused("not_found", "The stored shared proposal is required.");
 if (await db.get(decisionPath) !== null) throw new SharedProposalWriteRefused("not_waiting", "The proposal already has a decision.");
 if (proposal.value.writes.length !== writes.length) throw new SharedProposalWriteRefused("view_changed", "The proposed batch changed.");
 const projectsPath = studioProjectsPath(accountId);
 const projectsRaw = await db.get<unknown>(projectsPath);
 const projects = projectsRaw === null ? { schemaVersion: 1 as const, projects: [], placements: [] } : checkedStudioProjects(projectsRaw);
 let users: Set<string>;
 try { users = new Set(studioProjectUsers(projects, asset.projectId).map((placement) => placement.productionId)); }
 catch { throw new SharedProposalWriteRefused("not_found", "The stored shared proposal is required."); }
 if (writes.some((write) => write.layer.kind === "production" && !users.has(write.layer.productionId))) throw new SharedProposalWriteRefused("invalid_document", "The change names an unrelated layer.");
 const items: { layer: StudioWriteLayer; type: ArtifactType; delta: StudioSharedAssetDelta }[] = [];
 for (let index = 0; index < writes.length; index++) {
  const write = writes[index]!, expected = proposal.value.writes[index]!;
  if (!same(write.layer, expected.layer) || write.artifactId !== expected.artifactId || write.type !== expected.type || write.baseRevision !== expected.baseRevision || (write.remove === true) !== ("remove" in expected) || (write.remove !== true && (write.origin !== "change_request" || "remove" in expected || studioDigest(write.content) !== expected.after))) throw new SharedProposalWriteRefused("view_changed", "The proposed batch changed.");
  const scope: StateScope = write.layer.kind === "production" ? studioProductionScope(accountId, write.layer.productionId) : studioProjectStateScope(accountId, write.layer.projectId);
  const before = expected.baseDigest === null ? null : await loadJsonValueByDigest(db, scope, "studio-document", expected.baseDigest);
  items.push({ layer: write.layer, type: write.type, delta: studioSharedAssetDelta(write.type, write.artifactId, before, write.remove === true ? null : write.content) });
 }
 const bound = bindStudioSharedAssets(asset, proposal.value.maker.kind === "system", items);
 if ("refused" in bound) throw new SharedProposalWriteRefused("invalid_document", bound.refused === "names" ? "The change names a different asset." : "The change includes a different asset.");
 let copiedFrom: StudioRevisionCopySource | null = null;
 if (proposal.value.maker.kind === "system") {
  const ownerIndexes = writes.flatMap((write, index) => write.layer.kind === "project" ? [index] : []);
  const ownerIndex = ownerIndexes[0] ?? -1;
  const sourceIndex = writes.findIndex((write) => write.layer.kind === "production");
  const owner = writes[ownerIndex], source = writes[sourceIndex], expectedSource = proposal.value.writes[sourceIndex];
  if (ownerIndexes.length !== 1 || owner === undefined || source === undefined || source.layer.kind !== "production" || expectedSource === undefined || expectedSource.baseRevision === null || expectedSource.baseDigest === null || source.artifactId !== owner.artifactId || source.type !== owner.type || items[ownerIndex]!.delta.keys.get(asset.key) !== "added" || items[sourceIndex]!.delta.keys.get(asset.key) !== "removed") {
   throw new SharedProposalWriteRefused("invalid_document", "The share has no matching source revision.");
  }
  if (owner.remove === true || owner.inputs !== undefined || owner.inputDigest !== undefined) throw new SharedProposalWriteRefused("invalid_document", "The share source is derived from the accepted proposal.");
  copiedFrom = { productionId: source.layer.productionId, artifactId: source.artifactId, revision: expectedSource.baseRevision, digest: expectedSource.baseDigest };
 }
 const captured = canonicalStateJson(raw);
 return { copiedFrom, authorize: async (tx, revisions) => {
  if (canonicalStateJson(await tx.get(projectsPath)) !== canonicalStateJson(projectsRaw)) throw new SharedProposalWriteRefused("view_changed", "The production placement changed. Reload and try again.");
  if (canonicalStateJson(await tx.get(proposalPath)) !== captured) throw new SharedProposalWriteRefused("not_found", "The stored shared proposal is required.");
  const decided = await tx.get(decisionPath);
  if (decided !== null) {
   if (!validateSharedProposalDecision(decided).valid) throw new StateValueIntegrityError("invalid stored shared proposal decision");
   throw new SharedProposalWriteRefused("not_waiting", "The proposal already has a decision.");
  }
  if (revisions.length !== writes.length) throw new SharedProposalWriteRefused("view_changed", "The proposed batch changed.");
  const actor = writes[0]!.author;
  if (actor.kind !== "person" || actor.accountId !== accountId) throw new SharedProposalWriteRefused("not_found", "A person of this account makes the call.");
  const accepted: SharedProposalDecision["revisions"] = [];
  for (let index = 0; index < writes.length; index++) {
   const write = writes[index]!, expected = proposal.value.writes[index]!, revision = revisions[index]!;
   if (!same(write.layer, expected.layer) || write.artifactId !== expected.artifactId || write.type !== expected.type || write.baseRevision !== expected.baseRevision
    || (write.remove === true) !== ("remove" in expected) || revision.parentRevision !== expected.baseRevision || revision.baseDigest !== expected.baseDigest
    || revision.digest !== ("remove" in expected ? removedDigest : expected.after)
    || revision.artifactId !== expected.artifactId || revision.type !== expected.type || revision.revision !== (expected.baseRevision ?? 0) + 1
    || revision.proposalId !== proposalId || revision.origin !== "change_request" || (write.remove !== true && write.origin !== "change_request") || !same(write.author, actor) || !same(revision.author, actor)) throw new SharedProposalWriteRefused("view_changed", "The proposed batch changed.");
   if (write.layer.kind === "project") {
    const expectedCopy = copiedFrom === null ? undefined : copiedFrom;
    const expectedInputs = expectedCopy === undefined ? undefined : [{ artifactId: expectedCopy.artifactId, revision: expectedCopy.revision, digest: expectedCopy.digest }];
    if (!same(revision.copiedFrom ?? null, expectedCopy ?? null) || (expectedInputs !== undefined && !same(revision.inputs ?? null, expectedInputs))) throw new SharedProposalWriteRefused("view_changed", "The shared source changed. Reload and try again.");
   } else if (revision.copiedFrom !== undefined) {
    throw new SharedProposalWriteRefused("invalid_document", "A production revision cannot claim a shared copy source.");
   }
   accepted.push({ layer: write.layer, artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest });
  }
  for (const ref of bound.refs) {
   const indexPath = `${root}/assetNoteIndex/${Buffer.from(`${ref.type}/${ref.key}`, "utf8").toString("base64url")}`;
   const index = await tx.get<Json>(indexPath);
   if (index !== null && (typeof index !== "object" || Array.isArray(index) || !Array.isArray(index.noteIds) || Object.keys(index).length !== 1 || !index.noteIds.every((id) => typeof id === "string" && /^note_[A-Za-z0-9_-]{1,123}$/.test(id)) || new Set(index.noteIds).size !== index.noteIds.length)) throw new StateValueIntegrityError("invalid shared asset note index");
   const ids = index === null ? [] : (index.noteIds as string[]);
   for (const noteId of ids) {
    const [rawNote, answerRaw, withdrawalRaw] = await Promise.all([tx.get(`${root}/assetNotes/${noteId}`), tx.get(`${root}/assetNoteAnswers/${noteId}`), tx.get(`${root}/assetNoteWithdrawals/${noteId}`)]);
    const note = validateAssetNote(rawNote);
    if (!note.valid || note.value.id !== noteId || !same(note.value.asset, ref)) throw new StateValueIntegrityError("invalid shared asset note");
    const answer = answerRaw === null ? null : validateAssetNoteAnswer(answerRaw);
    const withdrawal = withdrawalRaw === null ? null : validateAssetNoteWithdrawal(withdrawalRaw);
    if (answer !== null && (!answer.valid || answer.value.noteId !== noteId) || withdrawal !== null && (!withdrawal.valid || withdrawal.value.noteId !== noteId || withdrawal.value.by.accountId !== note.value.author.accountId)) throw new StateValueIntegrityError("invalid shared asset note response");
    if (answer === null && withdrawal === null) throw new SharedProposalWriteRefused("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
   }
  }
  const value: SharedProposalDecision = { schemaVersion: 1, proposalId, outcome: "accepted", actor, at: revisions[0]!.createdAt, revisions: accepted, noteIds: [] };
  return { path: decisionPath, value };
 } };
}
