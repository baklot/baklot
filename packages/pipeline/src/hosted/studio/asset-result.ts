import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore } from "../../../../core/src/ports.ts";
import type { StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import { validateCast, type Cast } from "../../../../core/src/studio/documents/cast.ts";
import { hostedArtifactPath, prepareArtifactLayerGrant } from "../artifact-grants.ts";
import type { OwnedArtifact } from "../artifact-registry-v2.ts";
import { hostedActionPath, type Action, type Json, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { abandonStudioAssetGenerationMake, markStudioAssetGenerationMadeInTransaction, readStudioAssetGenerationRequest, recordStudioAssetProposalRefusal, type StudioAssetGenerationRequest } from "./asset-generation-request.ts";
import { readStudioAssetGenerationSlot } from "./asset-generation-slot.ts";
import type { StudioMediaOutcome, StudioRuntime } from "./contract.ts";
import { asJson } from "./controller-core.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { readStudioLayerArtifact } from "./scope-store.ts";
import { proposeStudioSharedChange, StudioSharedRefused } from "./shared-change.ts";

export type StudioAssetResultRefusalCode = "not_found" | "request_changed" | "not_finished" | "result_mismatch" | "cast_changed" | "proposal_refused";

/** A refusal. `abandoned` is true once it is recorded: the make is abandoned and its action has settled as failed. */
export class StudioAssetResultRefused extends Error {
 constructor(readonly code: StudioAssetResultRefusalCode, message: string, readonly abandoned = false) {
  super(message);
  this.name = "StudioAssetResultRefused";
 }
}

/** True for a refusal the module has recorded. A caller treats it as settled, not as a failure to retry. */
export function isRecordedMadeAssetRefusal(error: unknown): boolean {
 return error instanceof StudioAssetResultRefused && error.abandoned;
}

/** The database and the clock: the only parts of the runtime the proposal and its marking read. */
export type StudioMadeAssetRuntime = Pick<StudioRuntime, "db" | "clock">;

export interface StudioAssetResultInput {
 /** The make's request and library action, as the make record names them. */
 readonly requestId: string;
 readonly actionId: string;
 /** The store the result is kept in, to re-check its bytes. Null when the caller has none: the owned record is checked instead. */
 readonly artifacts: ArtifactStore | null;
}

type ResultOutcome = Extract<StudioMediaOutcome, { readonly outcome: "result" }>;

/** The members a cast document holds. A cast with no document yet has none. */
function membersOf(content: Json | null): Cast["members"] {
 if (content === null) return [];
 const checked = validateCast(content);
 if (!checked.valid) throw new StudioAssetResultRefused("cast_changed", "The cast does not validate.");
 return checked.value.members;
}

/**
 * The checks a result passes before it is proposed, then the proposal, which marks the make made in the same transaction.
 * A refusal here is an integrity refusal: the make cannot be proposed.
 */
async function proposeChecked(rt: StudioMadeAssetRuntime, accountId: string, input: StudioAssetResultInput, request: StudioAssetGenerationRequest, asset: StudioAssetRef, outcome: ResultOutcome, nowMs: number): Promise<string> {
 if (outcome.artifactId !== request.resultArtifactId) throw new StudioAssetResultRefused("result_mismatch", "The job's result is not this make's result.");
 const recorded = await readStudioArtifact(rt.db, { accountId, productionId: STUDIO_LIBRARY_PRODUCTION_ID, artifactId: outcome.artifactId });
 if (recorded === null || recorded.revision.digest !== outcome.digest || recorded.revision.operationId !== outcome.operationId) throw new StudioAssetResultRefused("result_mismatch", "The result record does not match its job.");
 const owned = await rt.db.get<OwnedArtifact>(hostedArtifactPath(accountId, outcome.digest));
 if (owned === null || owned.mediaType !== outcome.mediaType) throw new StudioAssetResultRefused("result_mismatch", "The result is not an owned artifact of its job.");
 if (input.artifacts !== null && !(await input.artifacts.verify(outcome.digest as ArtifactDigest))) throw new StudioAssetResultRefused("result_mismatch", "The stored bytes do not match the result's digest.");

 const character = request.content.character;
 const layer = { kind: "project", projectId: asset.projectId } as const;
 const base = request.base === null ? null : await readStudioLayerArtifact(rt.db, accountId, layer, "cast", request.base.revision);
 if (request.base !== null && (base === null || base.revision.digest !== request.base.digest)) throw new StudioAssetResultRefused("cast_changed", "The cast changed after the make was requested.");
 const made = { ...character, referenceImages: [{ digest: outcome.digest, view: request.content.view }] };
 const members = [...membersOf(base?.content ?? null).filter((member) => member.id !== character.id), made];
 const proposal = await proposeStudioSharedChange(rt, accountId, {
  asset,
  maker: { kind: "agent", role: "casting", executor: "hosted", model: outcome.model, clientId: null },
  summary: `Made ${character.name} from the words and the reference image.`,
  writes: [{ layer, artifactId: "cast", type: "cast", baseRevision: request.base?.revision ?? null, content: asJson({ schemaVersion: 1, members }) }],
  request: { words: character.visualIdentity, operations: [] },
  within: async (tx, proposalId) => {
   // The finished picture is the library production's. The owner sees it, before and after the call, through the exact project layer the asset lives in, and no other.
   const grant = await prepareArtifactLayerGrant(tx, accountId, outcome.digest, layer, request.requestId);
   await markStudioAssetGenerationMadeInTransaction(tx, accountId, request.requestId, nowMs, proposalId);
   grant();
  },
 });
 return proposal.proposalId;
}

/**
 * Records a refusal of the result or the cast before it is thrown: the make is abandoned, its slot released and its action
 * settled as failed, with the refusal's code and message, in one transaction. Any other error passes through unchanged. When
 * the recording cannot land, the original refusal is returned, so the next attempt refuses again.
 */
async function refusalRecorded(rt: StudioMadeAssetRuntime, accountId: string, requestId: string, error: unknown): Promise<unknown> {
 if (!(error instanceof StudioAssetResultRefused) || (error.code !== "result_mismatch" && error.code !== "cast_changed")) return error;
 try {
  await abandonStudioAssetGenerationMake(rt.db, accountId, requestId, { code: error.code, message: error.message }, (rt.clock ?? Date.now)());
 } catch {
  return error;
 }
 return new StudioAssetResultRefused(error.code, error.message, true);
}

/**
 * Counts a refusal of the proposal writer. The refusal that reaches the limit ends the make as abandoned, and that refusal
 * is recorded. An earlier one passes through unchanged: the advance throws and the next attempt tries again. When the count
 * cannot be recorded, the original refusal is returned.
 */
async function proposalRefusalRecorded(rt: StudioMadeAssetRuntime, accountId: string, requestId: string, error: StudioSharedRefused): Promise<unknown> {
 let ended: boolean;
 try {
  ended = await recordStudioAssetProposalRefusal(rt.db, accountId, requestId, error.message, (rt.clock ?? Date.now)());
 } catch {
  return error;
 }
 return ended ? new StudioAssetResultRefused("proposal_refused", error.message, true) : error;
}

/**
 * A finished freeform make becomes the made version of its character: one pending shared proposal for the holder's cast,
 * with the made image as the character's reference. The proposal and the make's marking commit in one transaction, so a make
 * is proposed once, and the owner accepts exactly the version the page showed. A made make answers with the proposal it made.
 * A result or cast refused for integrity ends the make as abandoned. A definitive proposal refusal counts, and the third
 * in a row ends the make. A transient view_changed does not count. Any other failure throws and leaves the make active for
 * the next attempt. Nothing here writes a revision.
 */
export async function proposeStudioMadeAsset(rt: StudioMadeAssetRuntime, accountId: string, input: StudioAssetResultInput): Promise<{ readonly proposalId: string; readonly asset: StudioAssetRef; readonly digest: string }> {
 const request = await readStudioAssetGenerationRequest(rt.db, accountId, input.requestId);
 if (request === null) throw new StudioAssetResultRefused("not_found", "The make was not found.");
 if (request.actionId !== input.actionId) throw new StudioAssetResultRefused("request_changed", "The make's job changed.");
 const action = await rt.db.get<Action>(hostedActionPath(accountId, input.actionId));
 const outcome = action?.result as unknown as StudioMediaOutcome | null | undefined;
 if (action?.status !== "succeeded" || outcome?.outcome !== "result") throw new StudioAssetResultRefused("not_finished", "The make has no finished result.");
 const asset: StudioAssetRef = { projectId: request.assetRef.projectId, type: "cast", key: request.content.character.id };
 if (request.status === "made" && request.proposalId !== undefined) return { proposalId: request.proposalId, asset, digest: outcome.digest };
 if (request.status !== "active") throw new StudioAssetResultRefused("request_changed", "The make is no longer waiting to be proposed.");
 try {
  const proposalId = await proposeChecked(rt, accountId, input, request, asset, outcome, (rt.clock ?? Date.now)());
  return { proposalId, asset, digest: outcome.digest };
 } catch (error) {
  // A concurrent call marked this make made in its own transaction. Its proposal is this make's proposal.
  const current = await readStudioAssetGenerationRequest(rt.db, accountId, input.requestId);
  if (current?.status === "made" && current.proposalId !== undefined) return { proposalId: current.proposalId, asset, digest: outcome.digest };
  // A transient view_changed (a placement or document that moved) is not a refusal of the make: the next attempt proposes again.
  if (error instanceof StudioSharedRefused && error.code !== "view_changed") throw await proposalRefusalRecorded(rt, accountId, input.requestId, error);
  throw await refusalRecorded(rt, accountId, input.requestId, error);
 }
}

/**
 * The asset page's read for a make that finished but was never proposed, because the process stopped between the result and
 * the proposal. The cast slot names the make: when it is an active make of this asset whose action succeeded with a result,
 * the make is proposed. Returns the proposal's id, or null when there is nothing to propose or the make was refused and
 * abandoned. It checks the owned record of the result rather than its bytes, because it takes no store.
 */
export async function recoverStudioMadeAsset(db: StateDatabase, accountId: string, asset: StudioAssetRef, clock: () => number): Promise<string | null> {
 if (asset.type !== "cast") return null;
 const slot = await readStudioAssetGenerationSlot(db, accountId, { kind: "project", projectId: asset.projectId }, "cast");
 if (slot === null) return null;
 const request = await readStudioAssetGenerationRequest(db, accountId, slot.requestId);
 if (request === null || request.status !== "active" || request.content.character.id !== asset.key) return null;
 const action = await db.get<Action>(hostedActionPath(accountId, request.actionId));
 const outcome = action?.result as unknown as StudioMediaOutcome | null | undefined;
 if (action?.status !== "succeeded" || outcome?.outcome !== "result") return null;
 try {
  return (await proposeStudioMadeAsset({ db, clock }, accountId, { requestId: request.requestId, actionId: request.actionId, artifacts: null })).proposalId;
 } catch (error) {
  if (isRecordedMadeAssetRefusal(error)) return null;
  throw error;
 }
}
