import { createHash } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { StoredArtifact } from "../../../../core/src/ports.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hasArtifactProductionGrant } from "../artifact-grants.ts";
import { hostedArtifactPath, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { assertProviderAssetUrl } from "../provider-asset.ts";
import { type Action, hostedActionPath, hostedProductionPath, StateConflict, type Production, type StateDatabase } from "../production-state.ts";
import { approvedStartFrame } from "./admission.ts";
import { studioProviderInputHasRecording } from "./audio/consent.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioBindingState, StudioInputRef, StudioMediaActionPayload, StudioStartFrame } from "./contract.ts";
import { studioArtifactPointerPath, studioDigest } from "./contract.ts";
import { assertStudioLease, outstandingStudioActions, sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioClockOptions, type StudioCommitFence } from "./controller-core.ts";
import type { StudioGenerationClaim } from "./generation-claim.ts";
import { STUDIO_MEDIA_MAX_BYTES } from "./media-store.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";

/**
 * A signed start-frame URL, bound to one take action and one digest (L49). A signed URL is a credential: it is stored here
 * and never enters a projection or a log.
 */
export interface StudioStartFrameBinding {
 readonly accountId: string;
 readonly productionId: string;
 readonly actionId: string;
 readonly artifactDigest: string;
 readonly routeDigest?: string;
 readonly url: string;
 readonly expiresAtMs: number;
}

export interface StudioProviderInputOptions extends StudioClockOptions {
 readonly maxClockSkewMs: number;
 readonly minValidityMs: number;
 readonly maxValidityMs: number;
 readonly allowedHosts: readonly string[];
 /** Distinguishes candidate routes that publish the same input during one admission. */
 readonly routeDigest?: string;
 /** Reuse an older unscoped URL only while rebuilding a previously admitted transport. */
 readonly reuseLegacyBinding?: boolean;
}

export interface StudioStartFrameOptions extends StudioProviderInputOptions {
 /** The production's state, read as the take reads it. Its approved stills are the only start frames. */
 readonly readState: () => Promise<{ readonly state: StudioBindingState }>;
}

/** Signs one stored artifact into a provider-readable URL. The process injects it; the engine never imports the signer. */
export type StudioArtifactSigner = (artifact: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">) => Promise<{ readonly url: string; readonly expiresAtMs: number }>;

interface BindingHead {
 readonly bindingId: string;
}

/**
 * Publishes the take's approved still as a signed URL under the take's claim. The digest must be the take's approved
 * start frame, and the artifact must be owned by and granted to this production, both checked before the signer runs.
 * One URL is signed per action and digest; a current binding is reused with no signer call, and an expired one is replaced.
 */
export async function publishStudioStartFrame(
 db: StateDatabase,
 address: StudioAddress,
 claim: StudioGenerationClaim,
 startFrame: StudioStartFrame,
 sign: StudioArtifactSigner,
 options: StudioStartFrameOptions,
): Promise<StudioStartFrameBinding> {
 const fence = await studioCommitFence(db, address);
 const action = await claimedTakeOf(db, address, claim, options);
 const approved = approvedStartFrame((await options.readState()).state, takeShotOf(action));
 if ("unavailable" in approved || approved.artifactId !== startFrame.artifactId || approved.digest !== startFrame.digest) {
  throw new StateConflict("start frame is not the take's approved still");
 }
 return publishOwnedInput(db, address, claim, action.id, startFrame.digest, null, null, startFrame, fence, sign, options);
}

/** Publish only an input named by the claimed media action and still current at its address. */
export async function publishStudioProviderInput(
 db: StateDatabase,
 address: StudioAddress,
 claim: StudioGenerationClaim,
 input: StudioInputRef,
 sign: StudioArtifactSigner,
 options: StudioProviderInputOptions,
): Promise<StudioStartFrameBinding> {
 const action = (await outstandingStudioActions(db, address)).find((candidate) => candidate.id === claim.lease.actionId) ?? null;
 assertStudioLease(action, claim.lease, address.productionId, (options.clock ?? Date.now)(), options.maxClockSkewMs);
 assertInputNamedBy(action, input);
 const current = await readStudioArtifact(db, { ...address, artifactId: input.artifactId });
 if (current === null || current.pointer.revision !== input.revision || current.pointer.digest !== input.digest || current.content !== null) throw new StateConflict("provider input is not the current media revision");
 return publishOwnedInput(db, address, claim, action.id, input.digest, input.mediaType, input, null, null, sign, options);
}

function assertInputNamedBy(action: Action, input: StudioInputRef): void {
 const payload = action.payload as unknown as StudioMediaActionPayload;
 if (action.kind !== STUDIO_MEDIA_ACTION_KIND || !payload || payload.format !== STUDIO_MEDIA_ACTION_FORMAT || !payload.draft) throw new StateConflict("provider input belongs to a media action");
 const draft = payload.draft;
 const refs = draft.kind === "image_edit" || draft.kind === "video_edit" ? [draft.base] : draft.kind === "mesh" ? draft.images : draft.kind === "lip_sync" ? [draft.video, draft.audio] : [];
 if (!Array.isArray(refs) || !refs.some((ref) => ref && ref.artifactId === input.artifactId && ref.revision === input.revision && ref.digest === input.digest && ref.mediaType === input.mediaType)) throw new StateConflict("provider input is not named by this action");
}

async function publishOwnedInput(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, actionId: string, digest: string, mediaType: string | null, input: StudioInputRef | null, startFrame: StudioStartFrame | null, fence: StudioCommitFence | null, sign: StudioArtifactSigner, options: StudioProviderInputOptions): Promise<StudioStartFrameBinding> {
 policyOf(options);
 const initial = await guardedBinding(db, address, claim, actionId, digest, mediaType, input, startFrame, fence, options, null);
 if (initial.binding !== null) return initial.binding;
 const artifact = await db.transaction(async (tx): Promise<Pick<StoredArtifact, "digest" | "bytes" | "mediaType">> => {
  const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, digest));
  const granted = await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId);
  if (owned === null || owned.digest !== digest || !/^sha256:[a-f0-9]{64}$/.test(digest) || typeof owned.mediaType !== "string" || !owned.mediaType.trim() || Buffer.byteLength(owned.mediaType, "utf8") > 500 || !Number.isSafeInteger(owned.bytes) || owned.bytes < 1 || owned.bytes > STUDIO_MEDIA_MAX_BYTES || !Number.isSafeInteger(owned.verifiedAtMs) || owned.verifiedAtMs < 1 || owned.bytes !== initial.metadata.bytes || owned.mediaType !== initial.metadata.mediaType || !granted) throw new StateConflict("provider input bytes are unavailable");
  return { digest: digest as ArtifactDigest, bytes: owned.bytes, mediaType: owned.mediaType };
 });
 const signed = await sign(artifact);
 const binding: StudioStartFrameBinding = {
  accountId: address.accountId,
  productionId: address.productionId,
  actionId,
  artifactDigest: digest,
  url: signed.url,
  expiresAtMs: signed.expiresAtMs,
  ...(options.routeDigest === undefined ? {} : { routeDigest: options.routeDigest }),
 };
 assertStudioAssetUrl(binding, options);
 const published = await guardedBinding(db, address, claim, actionId, digest, mediaType, input, startFrame, fence, options, binding);
 if (published.binding === null) throw new StateConflict("provider asset binding was not published");
 return published.binding;
}

async function claimedTakeOf(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, options: StudioStartFrameOptions): Promise<Action> {
 const now = (options.clock ?? Date.now)();
 const action = (await outstandingStudioActions(db, address)).find((candidate) => candidate.id === claim.lease.actionId) ?? null;
 assertStudioLease(action, claim.lease, address.productionId, now, options.maxClockSkewMs);
 if (action.kind !== STUDIO_GENERATE_ACTION_KIND) throw new StateConflict("a start frame belongs to a take action");
 return action;
}

/** The shot a take action names. The payload is checked as a take's before its shot id is read. */
function takeShotOf(action: Action): string {
 const payload = action.payload;
 if (typeof payload !== "object" || payload === null || Array.isArray(payload)) throw new StateConflict("a start frame belongs to a take action");
 if (!("format" in payload) || payload.format !== STUDIO_GENERATE_ACTION_FORMAT) throw new StateConflict("a start frame belongs to a take action");
 if (!("artifact" in payload) || payload.artifact !== "take") throw new StateConflict("a start frame belongs to a take action");
 if (!("shotId" in payload) || typeof payload.shotId !== "string") throw new StateConflict("a start frame belongs to a take action");
 return payload.shotId;
}

function policyOf(options: StudioProviderInputOptions) {
 const now = (options.clock ?? Date.now)();
 if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(options.minValidityMs) || options.minValidityMs < 0 || !Number.isSafeInteger(options.maxClockSkewMs) || options.maxClockSkewMs < 0 || !Number.isSafeInteger(options.maxValidityMs) || options.maxValidityMs <= options.minValidityMs + options.maxClockSkewMs || !Number.isSafeInteger(now + options.maxValidityMs) || !Array.isArray(options.allowedHosts) || options.allowedHosts.length === 0) throw new StateConflict("invalid provider asset validity policy");
 if (options.routeDigest !== undefined && !/^sha256:[a-f0-9]{64}$/.test(options.routeDigest)) throw new StateConflict("invalid provider input route");
 return { allowedHosts: options.allowedHosts, minValidityMs: options.minValidityMs, maxClockSkewMs: options.maxClockSkewMs, now };
}

function assertStudioAssetUrl(binding: StudioStartFrameBinding, options: StudioProviderInputOptions): void {
 const policy = policyOf(options);
 assertProviderAssetUrl(binding, policy);
 if (binding.expiresAtMs > policy.now + options.maxValidityMs) throw new StateConflict("provider asset URL exceeds maximum validity");
}

/** Whether a stored binding is this action's, for this digest, content-addressed as its head names it, and still valid. */
function usable(binding: StudioStartFrameBinding | null, address: StudioAddress, actionId: string, digest: string, bindingId: string, options: StudioProviderInputOptions): binding is StudioStartFrameBinding {
 if (binding === null || studioDigest(binding).slice(7) !== bindingId) return false;
 if (binding.accountId !== address.accountId || binding.productionId !== address.productionId || binding.actionId !== actionId || binding.artifactDigest !== digest || binding.routeDigest !== options.routeDigest) return false;
 try {
  assertStudioAssetUrl(binding, options);
  return true;
 } catch {
  return false;
 }
}

/** Every reuse or publication checks the lease, current input, ownership and grant in one transaction. */
async function guardedBinding(
 db: StateDatabase,
 address: StudioAddress,
 claim: StudioGenerationClaim,
 actionId: string,
 digest: string,
 mediaType: string | null,
 input: StudioInputRef | null,
 startFrame: StudioStartFrame | null,
 fence: StudioCommitFence | null,
 options: StudioProviderInputOptions,
 candidate: StudioStartFrameBinding | null,
): Promise<{ readonly metadata: OwnedArtifact; readonly binding: StudioStartFrameBinding | null }> {
 if (claim.lease.actionId !== actionId) throw new StateConflict("provider input claim does not match the action");
 const headKey = headPath(address, actionId, digest, options.routeDigest);
 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  const metadata = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, digest));
  const granted = await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId);
  const artifactId = input?.artifactId ?? startFrame?.artifactId;
  const pointer = artifactId === undefined ? null : await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, artifactId));
  const refs = pointer === null ? [] : [{ artifactId: pointer.artifactId, revision: pointer.revision, digest: pointer.digest }];
  if (await studioProviderInputHasRecording(tx, address, { refs, digests: [digest] })) throw new StateConflict("recording-derived provider input is prohibited");
  if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
  assertStudioLease(action, claim.lease, address.productionId, (options.clock ?? Date.now)(), options.maxClockSkewMs);
  if (input !== null) {
   assertInputNamedBy(action, input);
   if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== input.artifactId || pointer.revision !== input.revision || pointer.digest !== input.digest || studioDocumentValidator(pointer.type) !== undefined) throw new StateConflict("provider input is not the current media revision");
  } else if (action.kind !== STUDIO_GENERATE_ACTION_KIND) {
   throw new StateConflict("a start frame belongs to a take action");
  } else {
   if (startFrame === null || fence === null || !sameStudioCommitFence(fence, await studioCommitFence(tx, address))) throw new StateConflict("the approved still moved");
   takeShotOf(action);
   if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== startFrame.artifactId || pointer.digest !== startFrame.digest || pointer.type !== "shot-still") throw new StateConflict("start frame is not the current still");
  }
  if (metadata === null || metadata.digest !== digest || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 1 || (mediaType !== null && metadata.mediaType !== mediaType) || (startFrame !== null && !metadata.mediaType.startsWith("image/")) || !granted) throw new StateConflict("provider input is not owned by this production");
  const head = await tx.get<BindingHead>(headKey);
  const existing = head === null ? null : await tx.get<StudioStartFrameBinding>(versionPath(address, head.bindingId));
  if (head !== null && usable(existing, address, actionId, digest, head.bindingId, options)) return { metadata, binding: existing };
  let next = candidate;
  const scope = options.routeDigest;
  if (next === null && scope !== undefined && options.reuseLegacyBinding === true) {
   const legacyHead = await tx.get<BindingHead>(headPath(address, actionId, digest));
   const legacy = legacyHead === null ? null : await tx.get<StudioStartFrameBinding>(versionPath(address, legacyHead.bindingId));
   const { routeDigest: _routeDigest, ...legacyOptions } = options;
   if (legacyHead !== null && usable(legacy, address, actionId, digest, legacyHead.bindingId, legacyOptions)) next = { ...legacy, routeDigest: scope };
  }
  if (next === null) return { metadata, binding: null };
  assertStudioAssetUrl(next, options);
  const id = studioDigest(next).slice(7);
  const versionKey = versionPath(address, id);
  const version = await tx.get<StudioStartFrameBinding>(versionKey);
  if (version !== null && studioDigest(version) !== studioDigest(next)) throw new StateConflict("provider asset binding conflict");
  if (version === null) tx.create(versionKey, next);
  if (head === null) tx.create(headKey, { bindingId: id });
  else tx.set(headKey, { bindingId: id });
  return { metadata, binding: next };
 });
}

function headPath(address: StudioAddress, actionId: string, digest: string, routeDigest?: string): string {
 const key = createHash("sha256").update(JSON.stringify(routeDigest === undefined ? [actionId, digest] : [actionId, digest, routeDigest])).digest("hex");
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioProviderAssets/${key}`;
}

function versionPath(address: StudioAddress, id: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioProviderAssetVersions/${id}`;
}
