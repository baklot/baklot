import { validateAssetNote, validateAssetNoteAnswer, validateAssetNoteWithdrawal } from "../../../../core/src/studio/asset-note.ts";
import { validateSharedProposal, validateSharedProposalDecision, studioAssetRefSchema, type SharedProposalDecision, type StudioAssetRef } from "../../../../core/src/studio/shared-proposal.ts";
import type { StudioRevision } from "../../../../core/src/studio/revision.ts";
import { type Json, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson, stateScopePath, StateValueIntegrityError } from "../state-values.ts";
import type { StudioLayerWrite } from "./scope-store.ts";

export class SharedProposalWriteRefused extends Error {
 constructor(readonly code: "not_found" | "notes_open" | "not_waiting" | "view_changed", message: string) { super(message); this.name = "SharedProposalWriteRefused"; }
}
const same = (a: unknown, b: unknown): boolean => canonicalStateJson(a) === canonicalStateJson(b);

/** The only transaction authorization for a layer batch carrying a proposal id. */
export async function authorizeStudioSharedWrite(
 tx: StateTransaction, accountId: string, writes: readonly StudioLayerWrite[], revisions: readonly StudioRevision[], asset: StudioAssetRef | undefined, removedDigest: string,
): Promise<{ readonly path: string; readonly value: SharedProposalDecision } | null> {
 const named = writes.filter((write) => write.proposalId !== undefined);
 if (named.length === 0) return null;
 const proposalId = named[0]!.proposalId!;
 if (named.length !== writes.length || named.some((write) => write.proposalId !== proposalId) || asset === undefined || !studioAssetRefSchema.safeParse(asset).success) throw new SharedProposalWriteRefused("not_found", "The stored shared proposal is required.");
 const layer = asset.where === "client" ? { kind: "client" as const, accountId, clientId: asset.clientId } : { kind: "series" as const, accountId, seriesId: asset.where };
 const root = stateScopePath(layer);
 const proposalPath = `${root}/sharedProposals/${proposalId}`;
 const decisionPath = `${root}/sharedProposalDecisions/${proposalId}`;
 const proposal = validateSharedProposal(await tx.get(proposalPath));
 const decided = await tx.get(decisionPath);
 if (!proposal.valid || proposal.value.proposalId !== proposalId || !same(proposal.value.asset, asset)) throw new SharedProposalWriteRefused("not_found", "The stored shared proposal is required.");
 if (decided !== null) {
  const decision = validateSharedProposalDecision(decided);
  if (!decision.valid) throw new StateValueIntegrityError("invalid stored shared proposal decision");
  throw new SharedProposalWriteRefused("not_waiting", "The proposal already has a decision.");
 }
 if (proposal.value.writes.length !== writes.length || revisions.length !== writes.length) throw new SharedProposalWriteRefused("view_changed", "The proposed batch changed.");
 const actor = writes[0]!.author;
 if (actor.kind !== "person" || actor.accountId !== accountId) throw new SharedProposalWriteRefused("not_found", "A person of this account makes the call.");
 const accepted: SharedProposalDecision["revisions"] = [];
 for (let index = 0; index < writes.length; index++) {
  const write = writes[index]!, expected = proposal.value.writes[index]!, revision = revisions[index]!;
  if (!same(write.layer, expected.layer) || write.artifactId !== expected.artifactId || write.type !== expected.type || write.baseRevision !== expected.baseRevision
   || (write.remove === true) !== ("remove" in expected) || revision.parentRevision !== expected.baseRevision || revision.baseDigest !== expected.baseDigest
   || revision.digest !== ("remove" in expected ? removedDigest : expected.after)
   || revision.artifactId !== expected.artifactId || revision.type !== expected.type || revision.revision !== (expected.baseRevision ?? 0) + 1
   || revision.proposalId !== proposalId || !same(write.author, actor) || !same(revision.author, actor)) throw new SharedProposalWriteRefused("view_changed", "The proposed batch changed.");
  accepted.push({ layer: write.layer, artifactId: revision.artifactId, revision: revision.revision, digest: revision.digest });
 }
 const indexPath = `${root}/assetNoteIndex/${Buffer.from(`${asset.type}/${asset.key}`, "utf8").toString("base64url")}`;
 const index = await tx.get<Json>(indexPath);
 if (index !== null && (typeof index !== "object" || Array.isArray(index) || !Array.isArray(index.noteIds) || Object.keys(index).length !== 1 || !index.noteIds.every((id) => typeof id === "string" && /^note_[A-Za-z0-9_-]{1,123}$/.test(id)) || new Set(index.noteIds).size !== index.noteIds.length)) throw new StateValueIntegrityError("invalid shared asset note index");
 const ids = index === null ? [] : (index.noteIds as string[]);
 for (const noteId of ids) {
  const [raw, answerRaw, withdrawalRaw] = await Promise.all([
   tx.get(`${root}/assetNotes/${noteId}`), tx.get(`${root}/assetNoteAnswers/${noteId}`), tx.get(`${root}/assetNoteWithdrawals/${noteId}`),
  ]);
  const note = validateAssetNote(raw);
  if (!note.valid || note.value.id !== noteId || !same(note.value.asset, asset)) throw new StateValueIntegrityError("invalid shared asset note");
  const answer = answerRaw === null ? null : validateAssetNoteAnswer(answerRaw);
  const withdrawal = withdrawalRaw === null ? null : validateAssetNoteWithdrawal(withdrawalRaw);
  if (answer !== null && (!answer.valid || answer.value.noteId !== noteId) || withdrawal !== null && (!withdrawal.valid || withdrawal.value.noteId !== noteId || withdrawal.value.by.accountId !== note.value.author.accountId)) throw new StateValueIntegrityError("invalid shared asset note response");
  if (answer === null && withdrawal === null) throw new SharedProposalWriteRefused("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
 }
 const value: SharedProposalDecision = { schemaVersion: 1, proposalId, outcome: "accepted", actor, at: revisions[0]!.createdAt, revisions: accepted, noteIds: [] };
 return { path: decisionPath, value };
}
