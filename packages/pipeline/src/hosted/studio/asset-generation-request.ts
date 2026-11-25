import { createHash } from "node:crypto";
import { z } from "zod";
import { studioAssetRefSchema, studioAssetVersionRefSchema, type StudioAssetRef, type StudioAssetVersionRef } from "../../../../core/src/studio/asset-ref.ts";
import { artifactIdSchema, artifactRefSchema, digestSchema, localIdSchema, modelCapabilitySchema, opaqueAccountIdSchema, positiveIntegerSchema, type Principal } from "../../../../core/src/studio/common.ts";
import { validateCast, type Cast } from "../../../../core/src/studio/documents/cast.ts";
import { studioProjectChain } from "../../../../core/src/studio/projects.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { sharedProposalIdSchema } from "../../../../core/src/studio/shared-proposal.ts";
import { reservationPath, type Reservation } from "../budget-state.ts";
import { hostedActionId } from "../controller.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { hostedActionOperationIndexPath, prepareActionOperationMembership, verifyPreparedActionOperationMembershipInTransaction, type ActionOperationIndex, type PreparedActionOperationMembership } from "../operation-index.ts";
import { hostedOperationPath } from "../operation-paths.ts";
import type { ProviderOperation } from "../operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, verifyPublishedJsonValueByDigest } from "../state-values.ts";
import { readStudioAssetFee, verifyStudioAssetFeeDeclineInTransaction, type StudioAssetFee } from "./asset-fee-record.ts";
import { studioDigest, type StudioArtifactIndex } from "./contract.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { readStudioProjects } from "./projects.ts";
import { studioLayerArtifactIndexPath, studioLayerArtifactPointerPath, studioLayerArtifactRevisionPath, studioLayerStateScope, type StudioLayer } from "./scope-store.ts";
import { readStudioAssetGenerationSlot, studioAssetGenerationRequestIdSchema, studioAssetGenerationSlotPath } from "./asset-generation-slot.ts";
export { assertStudioAssetGenerationSlotFree, studioAssetGenerationSlotPath } from "./asset-generation-slot.ts";

/** The server supplies a session/standing fence, never a boolean from the request body. */
export type StudioAssetGenerationOwnerFence = (tx: StateTransaction, accountId: string, actor: Extract<Principal, { kind: "person" }>) => Promise<boolean>;

const text = (max: number) => z.string().min(1).max(max).refine((value) => /\S/.test(value));
const inputRef = z.object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema, mediaType: text(200).refine((value) => value.startsWith("image/")), durationSeconds: z.number().finite().positive().nullable() }).strict();
const area = z.object({ x: z.number().finite().min(0).max(1), y: z.number().finite().min(0).max(1), width: z.number().finite().positive().max(1), height: z.number().finite().positive().max(1) }).strict().refine((value) => value.x + value.width <= 1 && value.y + value.height <= 1).nullable();
const contentSchema = z.object({
 character: z.unknown(),
 view: z.enum(["front", "three_quarter", "profile"]),
 draft: z.object({ kind: z.literal("image_edit"), base: inputRef, instruction: text(1000), area }).strict(),
 pin: z.object({ provider: text(200), model: text(500) }).strict().nullable(),
 requiredCapabilities: z.array(modelCapabilitySchema).refine((items) => !items.includes("textToVideo") && !items.includes("textTo3d")),
 result: z.object({ summary: text(2000), inputs: z.array(artifactRefSchema) }).strict(),
}).strict();
const baseSchema = z.object({ revision: positiveIntegerSchema, digest: digestSchema }).strict();
const ownerSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const requestIdSchema = studioAssetGenerationRequestIdSchema;
const actionFields: Readonly<Record<string, true>> = {
 format: true, assetGenerationRequestId: true, assetRef: true, scope: true, unit: true, stationId: true,
 operationClass: true, logicalStepId: true, inputDigest: true, attempt: true, technique: true, draft: true,
 pin: true, requiredCapabilities: true, result: true, expectedOrdinal: true,
};
const requestSchema = z.object({
 format: z.literal("studio-asset-generation-request-v1"),
 requestId: requestIdSchema,
 accountId: opaqueAccountIdSchema,
 actor: ownerSchema,
 assetRef: studioAssetVersionRefSchema,
 mode: z.enum(["create", "revise"]),
 base: baseSchema.nullable(),
 layerArtifactId: z.literal("cast"),
 content: contentSchema,
 actionId: text(500),
 logicalStepId: text(500),
 inputDigest: digestSchema,
 resultArtifactId: artifactIdSchema,
 attempt: positiveIntegerSchema,
 createdAtMs: z.number().int().nonnegative().safe(),
 status: z.enum(["active", "declined", "abandoned", "made"]),
 endedAtMs: z.number().int().nonnegative().safe().nullable(),
 proposalId: sharedProposalIdSchema.optional(),
 proposalRefusals: z.number().int().nonnegative().safe().optional(),
}).strict();

type Character = Extract<Cast["members"][number], { role: "character" }>;
export type StudioCastGenerationContent = Omit<z.infer<typeof contentSchema>, "character"> & { readonly character: Character };
export type StudioAssetGenerationRequest = Omit<z.infer<typeof requestSchema>, "assetRef" | "content"> & { readonly assetRef: StudioAssetVersionRef; readonly content: StudioCastGenerationContent };
export interface StudioAssetGenerationRequestInput {
 readonly actor: Extract<Principal, { kind: "person" }>;
 readonly createToken: string;
 readonly asset: StudioAssetRef;
 readonly mode: "create" | "revise";
 /** The current layer-document pointer, or null for the first document revision. */
 readonly expectedBase: { readonly revision: number; readonly digest: string } | null;
 /** Hydrated outside the transaction; verified against the current immutable digest inside it. */
 readonly baseContent: Json | null;
 readonly content: StudioCastGenerationContent;
 readonly attempt: number;
 readonly nowMs: number;
}

const same = (a: unknown, b: unknown): boolean => a === undefined || b === undefined ? a === b : canonicalStateJson(a) === canonicalStateJson(b);
const requestIdOf = (accountId: string, token: string): string => `asset-request-${createHash("sha256").update(JSON.stringify([accountId, token])).digest("hex")}`;
const requestPath = (accountId: string, requestId: string): string => `hostedAccounts/${hostedAccountKey(accountId)}/studioAssetGenerationRequests/${Buffer.from(requestId, "utf8").toString("base64url")}`;

export function studioAssetGenerationRequestPath(accountId: string, requestId: string): string {
 if (!requestIdSchema.safeParse(requestId).success) throw new StateConflict("invalid asset generation request id");
 return requestPath(accountId, requestId);
}

/** The stored request, verified against its own binding, or null when no request exists under this id. */
export async function readStudioAssetGenerationRequest(reader: Pick<StateTransaction, "get">, accountId: string, requestId: string): Promise<StudioAssetGenerationRequest | null> {
 const raw = await reader.get<unknown>(studioAssetGenerationRequestPath(accountId, requestId));
 return raw === null ? null : checkedRequest(raw, accountId, requestId);
}

function characterOf(value: unknown, key: string): Character {
 const cast = validateCast({ schemaVersion: 1, members: [value] });
 const member = cast.valid ? cast.value.members[0] : undefined;
 if (!member || member.role !== "character" || member.id !== key) throw new StateConflict("generation content does not name a character");
 return member;
}
function contentOf(value: unknown, key: string): StudioCastGenerationContent {
 const parsed = contentSchema.safeParse(value);
 if (!parsed.success) throw new StateConflict("invalid character generation content");
 return { ...parsed.data, character: characterOf(parsed.data.character, key) };
}
function checkedRequest(value: unknown, accountId: string, requestId: string): StudioAssetGenerationRequest {
 const parsed = requestSchema.safeParse(value);
 if (!parsed.success || parsed.data.accountId !== accountId || parsed.data.actor.accountId !== accountId || parsed.data.requestId !== requestId || parsed.data.assetRef.type !== "cast" || !localIdSchema.safeParse(parsed.data.assetRef.key).success) throw new StateConflict("invalid asset generation request");
 const content = contentOf(parsed.data.content, parsed.data.assetRef.key);
 const request = { ...parsed.data, content } as StudioAssetGenerationRequest;
 const logicalStepId = `media/project/${request.assetRef.projectId}/asset/${request.requestId}/still-edit/${request.attempt}`;
 const actionId = hostedActionId(STUDIO_LIBRARY_PRODUCTION_ID, logicalStepId, studioDigest(logicalStepId));
 const resultArtifactId = `project/${request.assetRef.projectId}/shot-still/${request.requestId}/${request.attempt}`;
 if ((request.status === "active") !== (request.endedAtMs === null) || (request.endedAtMs !== null && request.endedAtMs < request.createdAtMs) || request.assetRef.version !== (request.base?.revision ?? 0) + 1 || !Number.isSafeInteger(request.assetRef.version) || request.logicalStepId !== logicalStepId || request.actionId !== actionId || request.resultArtifactId !== resultArtifactId || request.inputDigest !== inputDigestOf(request)) throw new StateConflict("invalid asset generation request binding");
 if ((request.status === "made") !== (request.proposalId !== undefined)) throw new StateConflict("invalid asset generation request binding");
 return request;
}
function inputDigestOf(request: Pick<StudioAssetGenerationRequest, "requestId" | "assetRef" | "mode" | "base" | "content" | "logicalStepId" | "resultArtifactId" | "attempt">): string {
 return studioDigest({ requestId: request.requestId, assetRef: request.assetRef, mode: request.mode, base: request.base, content: request.content, logicalStepId: request.logicalStepId, resultArtifactId: request.resultArtifactId, attempt: request.attempt });
}
/**
 * What a create token binds for good is what the caller asked for: who, which asset in which project, whether to create or
 * revise it, the content and the attempt, with the ids those alone derive. The cast the request read when it was first made (its
 * base, the version that base binds, and the input digest over them) and the lifecycle (status, end, proposal, refusal count) move
 * after the token is spent. A replay builds its candidate from the cast as it stands now, so it never compares them: after the
 * character is accepted, the same input still names the same request, and the original base and action are reused.
 */
function askedOf(request: StudioAssetGenerationRequest) {
 return {
  format: request.format, accountId: request.accountId, actor: request.actor, requestId: request.requestId,
  asset: { projectId: request.assetRef.projectId, type: request.assetRef.type, key: request.assetRef.key }, mode: request.mode,
  layerArtifactId: request.layerArtifactId, content: request.content, actionId: request.actionId, logicalStepId: request.logicalStepId,
  resultArtifactId: request.resultArtifactId, attempt: request.attempt,
 };
}
async function requireOwner(tx: StateTransaction, accountId: string, actor: Extract<Principal, { kind: "person" }>, fence: StudioAssetGenerationOwnerFence): Promise<void> {
 if (!actor || !ownerSchema.safeParse(actor).success || actor.accountId !== accountId || typeof fence !== "function" || !(await fence(tx, accountId, actor))) throw new StateConflict("asset generation requires the account owner");
}
async function requireActiveLibrary(tx: StateTransaction, accountId: string): Promise<void> {
 const library = await tx.get<Production>(hostedProductionPath(accountId, STUDIO_LIBRARY_PRODUCTION_ID));
 if (!isStudioLibrary(library) || library?.status !== "active") throw new StateConflict("asset generation library is unavailable");
}
async function projectLayer(tx: StateTransaction, accountId: string, asset: StudioAssetRef): Promise<StudioLayer> {
 const projects = await readStudioProjects(tx, accountId);
 let project;
 try { project = studioProjectChain(projects, asset.projectId).at(-1); }
 catch { throw new StateConflict("asset project does not exist in this account"); }
 if (!project || asset.type !== "cast" || !sharedAssetDefinitionOf("cast")?.layers.includes(project.kind)) throw new StateConflict("asset cannot be generated in this project");
 return { kind: "project", projectId: project.projectId };
}
async function currentBase(tx: StateTransaction, accountId: string, layer: StudioLayer): Promise<{ readonly pointer: StudioPointer | null; readonly revision: StudioRevision | null }> {
 const raw = await tx.get<unknown>(studioLayerArtifactPointerPath(accountId, layer, "cast"));
 const index = await tx.get<StudioArtifactIndex>(studioLayerArtifactIndexPath(accountId, layer, "cast"));
 if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== "cast" || typeof index.entries !== "object" || index.entries === null || Array.isArray(index.entries))) throw new StateConflict("invalid cast artifact index");
 const indexed = index?.entries["cast"];
 if (raw === null) {
  if (indexed !== undefined) throw new StateConflict("cast index names an absent pointer");
  return { pointer: null, revision: null };
 }
 const pointer = validateStudioPointer(raw);
 if (!pointer.valid || pointer.value.artifactId !== "cast" || pointer.value.type !== "cast") throw new StateConflict("invalid cast pointer");
 if (indexed === undefined || indexed.revision !== pointer.value.revision || indexed.digest !== pointer.value.digest) throw new StateConflict("cast index does not match its pointer");
 const revision = validateStudioRevision(await tx.get<unknown>(studioLayerArtifactRevisionPath(accountId, layer, "cast", pointer.value.revision)));
 if (!revision.valid || revision.value.artifactId !== "cast" || revision.value.type !== "cast" || revision.value.revision !== pointer.value.revision || revision.value.digest !== pointer.value.digest) throw new StateConflict("cast revision does not match its pointer");
 await verifyPublishedJsonValueByDigest(tx, studioLayerStateScope(accountId, layer), "studio-document", pointer.value.digest);
 return { pointer: pointer.value, revision: revision.value };
}
function sameBase(pointer: StudioPointer | null, base: StudioAssetGenerationRequest["base"]): boolean {
 return pointer === null ? base === null : base !== null && pointer.revision === base.revision && pointer.digest === base.digest;
}
async function checkedSlot(tx: StateTransaction, accountId: string, request: StudioAssetGenerationRequest): Promise<void> {
 const layer: StudioLayer = { kind: "project", projectId: request.assetRef.projectId };
 const slot = await readStudioAssetGenerationSlot(tx, accountId, layer, request.layerArtifactId);
 if (slot === null || slot.requestId !== request.requestId) throw new StateConflict("asset generation slot is unavailable");
}
function boundAction(action: Action | null, request: StudioAssetGenerationRequest): void {
 if (!action || action.id !== request.actionId || action.productionId !== STUDIO_LIBRARY_PRODUCTION_ID || action.kind !== STUDIO_MEDIA_ACTION_KIND || action.paid || !action.payload || typeof action.payload !== "object" || Array.isArray(action.payload)) throw new StateConflict("asset generation action is unavailable");
 const payload = action.payload as Record<string, unknown>;
 const result = payload.result;
 if (Object.keys(payload).some((key) => !Object.hasOwn(actionFields, key)) || !Number.isSafeInteger(payload.expectedOrdinal) ||
  (payload.expectedOrdinal as number) < 0 || payload.format !== STUDIO_MEDIA_ACTION_FORMAT || payload.assetGenerationRequestId !== request.requestId ||
  !same(payload.assetRef, request.assetRef) || !same(payload.scope, { kind: "project", id: request.assetRef.projectId }) ||
  !same(payload.unit, { kind: "asset", id: request.requestId }) || payload.stationId !== null || payload.operationClass !== "still-edit" ||
  payload.logicalStepId !== request.logicalStepId || payload.inputDigest !== request.inputDigest || payload.attempt !== request.attempt ||
  payload.technique !== "edit-by-note" || !same(payload.draft, request.content.draft) || !same(payload.pin, request.content.pin) ||
  !same(payload.requiredCapabilities, request.content.requiredCapabilities) || !result || typeof result !== "object" ||
  Array.isArray(result) || !same(result, { artifactId: request.resultArtifactId, type: "shot-still", ...request.content.result })) throw new StateConflict("asset generation action binding changed");
}

/** Prepare the request and exclusive document slot. The caller must enqueue its bound action in the same transaction. */
export async function prepareStudioAssetGenerationRequestInTransaction(tx: StateTransaction, accountId: string, input: StudioAssetGenerationRequestInput, ownerFence: StudioAssetGenerationOwnerFence): Promise<{ readonly request: StudioAssetGenerationRequest; readonly created: boolean; commit(): void }> {
 if (!input || typeof input !== "object" || Object.keys(input).some((key) => !["actor", "createToken", "asset", "mode", "expectedBase", "baseContent", "content", "attempt", "nowMs"].includes(key))) throw new StateConflict("invalid asset generation request input");
 await requireOwner(tx, accountId, input.actor, ownerFence);
 await requireActiveLibrary(tx, accountId);
 if (!studioAssetRefSchema.safeParse(input.asset).success || input.asset.type !== "cast" || !localIdSchema.safeParse(input.asset.key).success || !["create", "revise"].includes(input.mode) || typeof input.createToken !== "string" || !input.createToken.trim() || Buffer.byteLength(input.createToken, "utf8") > 200 || !Number.isSafeInteger(input.attempt) || input.attempt < 1 || !Number.isSafeInteger(input.nowMs) || input.nowMs < 0 || !(input.expectedBase === null || baseSchema.safeParse(input.expectedBase).success)) throw new StateConflict("invalid asset generation request input");
 const content = contentOf(input.content, input.asset.key);
 const requestId = requestIdOf(accountId, input.createToken);
 const path = requestPath(accountId, requestId);
 const previousRaw = await tx.get<unknown>(path);
 const layer = await projectLayer(tx, accountId, input.asset);
 const targetVersion = (input.expectedBase?.revision ?? 0) + 1;
 if (!Number.isSafeInteger(targetVersion)) throw new StateConflict("asset version overflow");
 const assetRef: StudioAssetVersionRef = { ...input.asset, version: targetVersion };
 const logicalStepId = `media/project/${input.asset.projectId}/asset/${requestId}/still-edit/${input.attempt}`;
 const actionId = hostedActionId(STUDIO_LIBRARY_PRODUCTION_ID, logicalStepId, studioDigest(logicalStepId));
 const resultArtifactId = `project/${input.asset.projectId}/shot-still/${requestId}/${input.attempt}`;
 const binding = { requestId, assetRef, mode: input.mode, base: input.expectedBase, content, logicalStepId, resultArtifactId, attempt: input.attempt };
 const candidate: StudioAssetGenerationRequest = { format: "studio-asset-generation-request-v1", accountId, actor: input.actor, ...binding, layerArtifactId: "cast", actionId, inputDigest: inputDigestOf(binding), createdAtMs: input.nowMs, status: "active", endedAtMs: null };
 if (previousRaw !== null) {
  const previous = checkedRequest(previousRaw, accountId, requestId);
  if (!same(askedOf(previous), askedOf(candidate))) throw new StateConflict("asset generation token names a different request");
  if (previous.status === "active") await checkedSlot(tx, accountId, previous);
  return { request: previous, created: false, commit() {} };
 }
 const current = await currentBase(tx, accountId, layer);
 if (!sameBase(current.pointer, input.expectedBase)) throw new StateConflict("asset base changed");
 if (current.pointer === null ? input.baseContent !== null : input.baseContent === null || studioDigest(input.baseContent) !== current.pointer.digest) throw new StateConflict("asset base content does not match its pointer");
 const cast = input.baseContent === null ? null : validateCast(input.baseContent);
 if (cast !== null && !cast.valid) throw new StateConflict("invalid cast base content");
 const prior = cast?.valid ? cast.value.members.find((member) => member.id === input.asset.key) : undefined;
 if (input.mode === "create" ? prior !== undefined : prior === undefined || prior.role !== "character") throw new StateConflict("asset create or revise target does not match the base");
 const slotPath = studioAssetGenerationSlotPath(accountId, layer, "cast");
 if (await tx.get(slotPath) !== null) throw new StateConflict("another asset generation owns this document slot");
 if (await tx.get(hostedActionPath(accountId, actionId)) !== null) throw new StateConflict("asset generation action already exists");
 const slot = { format: "studio-asset-generation-slot-v1" as const, requestId, projectId: input.asset.projectId, layerArtifactId: "cast" as const };
 assertStateMutationBudget([candidate, slot]);
 return { request: candidate, created: true, commit() { tx.create(path, candidate); tx.create(slotPath, slot); } };
}

/** Assert the stored request, active document slot, project, unchanged base and exact enqueued action. */
export async function assertStudioAssetGenerationRequestCurrent(tx: StateTransaction, accountId: string, requestId: string): Promise<StudioAssetGenerationRequest> {
 const request = checkedRequest(await tx.get(studioAssetGenerationRequestPath(accountId, requestId)), accountId, requestId);
 if (request.status !== "active") throw new StateConflict("asset generation request is not active");
 await requireActiveLibrary(tx, accountId);
 const layer = await projectLayer(tx, accountId, request.assetRef);
 await checkedSlot(tx, accountId, request);
 if (!sameBase((await currentBase(tx, accountId, layer)).pointer, request.base)) throw new StateConflict("asset base changed");
 const action = await tx.get<Action>(hostedActionPath(accountId, request.actionId));
 boundAction(action, request);
 if (action!.status !== "pending" && action!.status !== "running") throw new StateConflict("asset generation action is terminal");
 return request;
}


interface RequestCloseInput {
 readonly requestId: string;
 readonly reason: "declined" | "abandoned";
 readonly nowMs: number;
 readonly membership?: PreparedActionOperationMembership;
}
interface PreparedRequestClose {
 readonly request: StudioAssetGenerationRequest;
 commit(): void;
}

/** All terminal release paths re-read the same action, complete operation index and accounting. */
async function prepareTerminalClose(tx: StateTransaction, accountId: string, request: StudioAssetGenerationRequest, input: RequestCloseInput, fee?: StudioAssetFee): Promise<PreparedRequestClose> {
 if (!Number.isSafeInteger(input.nowMs) || input.nowMs < request.createdAtMs) throw new StateConflict("invalid asset generation close time");
 if (request.status !== "active") throw new StateConflict("asset generation request is not active");
 await checkedSlot(tx, accountId, request);
 const action = await tx.get<Action>(hostedActionPath(accountId, request.actionId));
 boundAction(action, request);
 if (action!.status !== "succeeded" && action!.status !== "failed") throw new StateConflict("asset generation action is not terminal");
 const index = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, request.actionId));
 if (index === null) {
  if (input.membership !== undefined || !action!.result || typeof action!.result !== "object" || Array.isArray(action!.result) || action!.result.outcome !== "not_submitted") throw new StateConflict("asset generation operation history is unavailable");
  if (fee !== undefined && fee.historyOperationIds.length !== 0) throw new StateConflict("asset fee operation history moved");
 } else {
  const membership = input.membership;
  if (membership === undefined || membership.head.actionId !== request.actionId || membership.head.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) throw new StateConflict("asset generation operation history is unavailable");
  const head = await verifyPreparedActionOperationMembershipInTransaction(tx, accountId, membership);
  if (fee !== undefined && !same(membership.operationIds, fee.historyOperationIds)) throw new StateConflict("asset fee operation history moved");
  const counts = { reserved: 0, dispatching: 0, acknowledged: 0, result_ready: 0, settled: 0, unknown: 0, not_submitted: 0 };
  for (const [ordinal, id] of membership.operationIds.entries()) {
   const operation = await tx.get<ProviderOperation>(hostedOperationPath(accountId, id));
   const reservation = await tx.get<Reservation>(reservationPath(accountId, id));
   const approval = reservation?.feeApproval;
   if (!operation || operation.id !== id || operation.indexOrdinal !== ordinal || operation.productionId !== STUDIO_LIBRARY_PRODUCTION_ID ||
    operation.parentActionId !== request.actionId || operation.logicalStepId !== request.logicalStepId ||
    !reservation || reservation.actionId !== id || reservation.productionId !== STUDIO_LIBRARY_PRODUCTION_ID ||
    !approval || approval.actionId !== request.actionId || !Number.isSafeInteger(approval.revision) ||
    approval.revision < 1 || Object.hasOwn(reservation, "productionOnly") || Object.hasOwn(reservation, "accountOnly") ||
    reservation.stationId !== undefined || reservation.maximumMicros !== operation.maximumMicros || reservation.status !== "settled" ||
    (operation.state !== "settled" && operation.state !== "not_submitted") || operation.accounting === undefined ||
    operation.accounting.basis === "metered_list_price") throw new StateConflict("asset generation has unsettled liability");
   counts[operation.state]++;
   if (fee !== undefined && (approval.revision > fee.revision || (approval.revision === fee.revision) !== (fee.approval?.operationIds.includes(id) ?? false))) throw new StateConflict("asset fee reservation mismatch");
   validateAccountedOperation(operation, reservation);
   if (input.reason === "declined" && (operation.state !== "not_submitted" || operation.actualMicros !== 0)) throw new StateConflict("submitted work cannot be declined");
  }
  if (!same(counts, head.stateCounts)) throw new StateConflict("asset generation operation history moved");
 }
 const next: StudioAssetGenerationRequest = { ...request, status: input.reason, endedAtMs: input.nowMs };
 const slotPath = studioAssetGenerationSlotPath(accountId, { kind: "project", projectId: request.assetRef.projectId }, request.layerArtifactId);
 return { request: next, commit() { tx.set(requestPath(accountId, request.requestId), next); tx.delete(slotPath); } };
}

/** Owner-close is available only to a caller holding the server's live owner fence. */
export async function prepareStudioAssetGenerationRequestCloseInTransaction(tx: StateTransaction, accountId: string, input: RequestCloseInput & { readonly actor: Extract<Principal, { kind: "person" }> }, ownerFence: StudioAssetGenerationOwnerFence): Promise<PreparedRequestClose> {
 await requireOwner(tx, accountId, input.actor, ownerFence);
 if (input.reason !== "declined" && input.reason !== "abandoned") throw new StateConflict("invalid asset generation close");
 const request = checkedRequest(await tx.get(studioAssetGenerationRequestPath(accountId, input.requestId)), accountId, input.requestId);
 return prepareTerminalClose(tx, accountId, request, input);
}

/** A worker can close only the exact signed decline and its fully settled, zero-charge action history. */
export async function prepareDeclinedStudioAssetGenerationCloseInTransaction(tx: StateTransaction, accountId: string, input: { readonly requestId: string; readonly nowMs: number; readonly membership?: PreparedActionOperationMembership }): Promise<PreparedRequestClose> {
 const request = checkedRequest(await tx.get(studioAssetGenerationRequestPath(accountId, input.requestId)), accountId, input.requestId);
 const fee = await verifyStudioAssetFeeDeclineInTransaction(tx, accountId, { actionId: request.actionId, requestId: request.requestId });
 const identity = { requestId: request.requestId, actionId: request.actionId, logicalStepId: request.logicalStepId, inputDigest: request.inputDigest, scope: { kind: "project", id: request.assetRef.projectId }, resultArtifactId: request.resultArtifactId, attempt: request.attempt, assetRef: request.assetRef };
 if (!same(fee.identity, identity)) throw new StateConflict("asset fee request moved");
 if (request.status === "declined") return { request, commit() {} };
 return prepareTerminalClose(tx, accountId, request, { ...input, reason: "declined" }, fee);
}

/**
 * Closes the declined request of a finished action, reading the decline from its fee record. A finish with no fee, or
 * with an undeclined fee, changes nothing, and a request that is already closed is a no-op, so the after-work sweep and
 * a worker may both call it.
 */
export async function recoverDeclinedStudioAssetGeneration(db: StateDatabase, accountId: string, actionId: string, nowMs: number): Promise<void> {
 const fee = await readStudioAssetFee(db, accountId, actionId);
 if (fee === null || fee.declined === null) return;
 const index = await db.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, actionId));
 const membership = index === null ? undefined : await prepareActionOperationMembership(db, accountId, STUDIO_LIBRARY_PRODUCTION_ID, actionId);
 await db.transaction(async (tx) => {
  const close = await prepareDeclinedStudioAssetGenerationCloseInTransaction(tx, accountId, { requestId: fee.identity.requestId, nowMs, ...(membership === undefined ? {} : { membership }) });
  if (close.request.actionId !== actionId) throw new StateConflict("asset generation action changed");
  close.commit();
 });
}

/** A worker can close only a finished action that kept no result, and only once every operation it reserved is settled. A request already closed is left as it is. */
export async function prepareFinishedStudioAssetGenerationCloseInTransaction(tx: StateTransaction, accountId: string, input: { readonly requestId: string; readonly nowMs: number; readonly membership?: PreparedActionOperationMembership }): Promise<PreparedRequestClose> {
 const request = checkedRequest(await tx.get(studioAssetGenerationRequestPath(accountId, input.requestId)), accountId, input.requestId);
 if (request.status !== "active") return { request, commit() {} };
 const action = await tx.get<Action>(hostedActionPath(accountId, request.actionId));
 boundAction(action, request);
 const outcome = action!.result as { readonly outcome?: unknown } | null;
 if (outcome === null || typeof outcome !== "object" || outcome.outcome === "result") throw new StateConflict("a finished result is proposed, not abandoned");
 return prepareTerminalClose(tx, accountId, request, { ...input, reason: "abandoned" });
}

/**
 * Closes the request of a finished action, from the action alone. A signed decline closes through its own record. Any other
 * end without a result (a definitive provider failure, a hold that finished the action, a send that was never made) ends the
 * make as abandoned and frees its cast slot, once every operation it reserved is settled. While a liability is open this
 * throws, so the after-work sweep comes back to it, and the owner's write-off or the provider's bill releases the slot. A
 * finished result is proposed by its own path, and a request that is already closed is a no-op.
 */
export async function recoverFinishedStudioAssetGeneration(db: StateDatabase, accountId: string, actionId: string, nowMs: number): Promise<void> {
 const fee = await readStudioAssetFee(db, accountId, actionId);
 if (fee !== null && fee.declined !== null) return recoverDeclinedStudioAssetGeneration(db, accountId, actionId, nowMs);
 const action = await db.get<Action>(hostedActionPath(accountId, actionId));
 const payload = action?.payload;
 const requestId = typeof payload === "object" && payload !== null && !Array.isArray(payload) ? payload.assetGenerationRequestId : undefined;
 if (action === null || (action.status !== "succeeded" && action.status !== "failed") || typeof requestId !== "string") return;
 const outcome = action.result as { readonly outcome?: unknown } | null;
 if (outcome === null || typeof outcome !== "object" || outcome.outcome === "result") return;
 const index = await db.get<ActionOperationIndex>(hostedActionOperationIndexPath(accountId, actionId));
 const membership = index === null ? undefined : await prepareActionOperationMembership(db, accountId, STUDIO_LIBRARY_PRODUCTION_ID, actionId);
 await db.transaction(async (tx) => {
  const close = await prepareFinishedStudioAssetGenerationCloseInTransaction(tx, accountId, { requestId, nowMs, ...(membership === undefined ? {} : { membership }) });
  if (close.request.actionId !== actionId) throw new StateConflict("asset generation action changed");
  close.commit();
 });
}

/** A make's proposal may be refused this many times in a row. The refusal that reaches the limit ends the make. */
export const STUDIO_PROPOSAL_REFUSAL_LIMIT = 3;

/** An active make, read inside a transaction: its request, bound to its slot and its action. */
interface ActiveStudioMake {
  readonly raw: Record<string, unknown>;
  readonly request: StudioAssetGenerationRequest;
  readonly action: Action;
}

async function activeMakeInTransaction(tx: StateTransaction, accountId: string, requestId: string, nowMs: number): Promise<ActiveStudioMake> {
  const raw = await tx.get<Record<string, unknown>>(studioAssetGenerationRequestPath(accountId, requestId));
  const request = checkedRequest(raw, accountId, requestId);
  if (request.status !== "active") throw new StateConflict("asset generation request is not active");
  if (!Number.isSafeInteger(nowMs) || nowMs < request.createdAtMs) throw new StateConflict("invalid asset generation close time");
  await checkedSlot(tx, accountId, request);
  const action = await tx.get<Action>(hostedActionPath(accountId, request.actionId));
  boundAction(action, request);
  return { raw: raw as Record<string, unknown>, request, action: action! };
}

/**
 * The made marker, written in the proposal's own transaction: the request ends as made with the proposal it produced, its
 * refusal count is cleared, and its document slot is released. It reads before it writes, and the proposal calls it after
 * its own reads.
 */
export async function markStudioAssetGenerationMadeInTransaction(tx: StateTransaction, accountId: string, requestId: string, nowMs: number, proposalId: string): Promise<void> {
  const made = await activeMakeInTransaction(tx, accountId, requestId, nowMs);
  if (made.action.status !== "succeeded") throw new StateConflict("asset generation action is not finished");
  const settled: Record<string, unknown> = { ...made.raw, status: "made", endedAtMs: nowMs, proposalId };
  delete settled.proposalRefusals;
  tx.set(studioAssetGenerationRequestPath(accountId, requestId), settled);
  tx.delete(studioAssetGenerationSlotPath(accountId, { kind: "project", projectId: made.request.assetRef.projectId }, made.request.layerArtifactId));
}

/** Ends an active make as abandoned: its action settles as failed with the failure, and its slot is released. Call after the reads. */
function abandonInTransaction(tx: StateTransaction, accountId: string, made: ActiveStudioMake, failure: { readonly code: string; readonly message: string }, nowMs: number, patch: Record<string, unknown> = {}): void {
  const { raw, request, action } = made;
  const result = action.result as unknown as { readonly outcome?: string; readonly operationId?: string } | null;
  if (action.status !== "succeeded" || result?.outcome !== "result") throw new StateConflict("asset generation result is not recorded");
  tx.set(hostedActionPath(accountId, request.actionId), { ...action, status: "failed", result: { outcome: "failed", reason: failure.message, code: failure.code, operationId: result.operationId ?? null }, owner: null, claimId: null, expiresAtMs: null, updatedAtMs: nowMs });
  tx.set(studioAssetGenerationRequestPath(accountId, request.requestId), { ...raw, status: "abandoned", endedAtMs: nowMs, ...patch });
  tx.delete(studioAssetGenerationSlotPath(accountId, { kind: "project", projectId: request.assetRef.projectId }, request.layerArtifactId));
}

/**
 * A make whose result or cast a refusal names ends as abandoned. The request, its document slot and its action's outcome
 * change in one transaction: the cast is free for another make, and the action settles as failed, with the refusal's code
 * and message.
 */
export async function abandonStudioAssetGenerationMake(db: StateDatabase, accountId: string, requestId: string, failure: { readonly code: string; readonly message: string }, nowMs: number): Promise<void> {
  await db.transaction(async (tx) => abandonInTransaction(tx, accountId, await activeMakeInTransaction(tx, accountId, requestId, nowMs), failure, nowMs));
}

/**
 * Counts a proposal the writer refused, in one transaction. The count is stored with the request and cleared when the make
 * is proposed. The refusal that reaches the limit ends the make as abandoned, with the code "proposal_refused", and frees its
 * slot. Returns true when the make ended.
 */
export async function recordStudioAssetProposalRefusal(db: StateDatabase, accountId: string, requestId: string, message: string, nowMs: number): Promise<boolean> {
  return db.transaction(async (tx) => {
    const made = await activeMakeInTransaction(tx, accountId, requestId, nowMs);
    const refusals = (made.request.proposalRefusals ?? 0) + 1;
    if (refusals < STUDIO_PROPOSAL_REFUSAL_LIMIT) {
      tx.set(studioAssetGenerationRequestPath(accountId, requestId), { ...made.raw, proposalRefusals: refusals });
      return false;
    }
    abandonInTransaction(tx, accountId, made, { code: "proposal_refused", message }, nowMs, { proposalRefusals: refusals });
    return true;
  });
}
