import { createHash } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hasArtifactProductionGrant } from "../artifact-grants.ts";
import { hostedArtifactPath, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { assertProviderAssetUrl } from "../provider-asset.ts";
import { type Action, hostedActionPath, hostedProductionPath, StateConflict, type Production, type StateDatabase } from "../production-state.ts";
import { approvedStartFrame } from "./admission.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioBindingState, StudioInputRef, StudioMediaActionPayload, StudioStartFrame } from "./contract.ts";
import { studioArtifactPointerPath, studioDigest } from "./contract.ts";
import { assertStudioLease, outstandingStudioActions, type StudioAddress, type StudioClockOptions } from "./controller-core.ts";
import type { StudioGenerationClaim } from "./generation.ts";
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
 readonly url: string;
 readonly expiresAtMs: number;
}

export interface StudioProviderInputOptions extends StudioClockOptions {
 readonly maxClockSkewMs: number;
 readonly minValidityMs: number;
 readonly maxValidityMs: number;
 readonly allowedHosts: readonly string[];
}

export interface StudioStartFrameOptions extends StudioProviderInputOptions {
 /** The production's state, read as the take reads it. Its approved stills are the only start frames. */
 readonly readState: () => Promise<{ readonly state: StudioBindingState }>;
}

/** Signs one stored artifact into a provider-readable URL. The process injects it; the engine never imports the signer. */
export type StudioArtifactSigner = (artifact: StoredArtifact) => Promise<{ readonly url: string; readonly expiresAtMs: number }>;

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
 store: ArtifactStore,
 sign: StudioArtifactSigner,
 options: StudioStartFrameOptions,
): Promise<StudioStartFrameBinding> {
 const action = await claimedTakeOf(db, address, claim, options);
 const approved = approvedStartFrame((await options.readState()).state, takeShotOf(action));
 if ("unavailable" in approved || approved.artifactId !== startFrame.artifactId || approved.digest !== startFrame.digest) {
  throw new StateConflict("start frame is not the take's approved still");
 }
 return publishOwnedInput(db, address, claim, action.id, startFrame.digest, null, null, store, sign, options);
}

/** Publish only an input named by the claimed media action and still current at its address. */
export async function publishStudioProviderInput(
 db: StateDatabase,
 address: StudioAddress,
 claim: StudioGenerationClaim,
 input: StudioInputRef,
 store: ArtifactStore,
 sign: StudioArtifactSigner,
 options: StudioProviderInputOptions,
): Promise<StudioStartFrameBinding> {
 const action = (await outstandingStudioActions(db, address)).find((candidate) => candidate.id === claim.lease.actionId) ?? null;
 assertStudioLease(action, claim.lease, address.productionId, (options.clock ?? Date.now)(), options.maxClockSkewMs);
 assertInputNamedBy(action, input);
 const current = await readStudioArtifact(db, { ...address, artifactId: input.artifactId });
 if (current === null || current.pointer.revision !== input.revision || current.pointer.digest !== input.digest || current.content !== null) throw new StateConflict("provider input is not the current media revision");
 return publishOwnedInput(db, address, claim, action.id, input.digest, input.mediaType, input, store, sign, options);
}

function assertInputNamedBy(action: Action, input: StudioInputRef): void {
 const payload = action.payload as unknown as StudioMediaActionPayload;
 if (action.kind !== STUDIO_MEDIA_ACTION_KIND || !payload || payload.format !== STUDIO_MEDIA_ACTION_FORMAT || !payload.draft) throw new StateConflict("provider input belongs to a media action");
 const draft = payload.draft;
 const refs = draft.kind === "image_edit" || draft.kind === "video_edit" ? [draft.base] : draft.kind === "mesh" ? draft.images : draft.kind === "lip_sync" ? [draft.video, draft.audio] : [];
 if (!Array.isArray(refs) || !refs.some((ref) => ref && ref.artifactId === input.artifactId && ref.revision === input.revision && ref.digest === input.digest && ref.mediaType === input.mediaType)) throw new StateConflict("provider input is not named by this action");
}

async function publishOwnedInput(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, actionId: string, digest: string, mediaType: string | null, input: StudioInputRef | null, store: ArtifactStore, sign: StudioArtifactSigner, options: StudioProviderInputOptions): Promise<StudioStartFrameBinding> {
 policyOf(options);
 const initial = await guardedBinding(db, address, claim, actionId, digest, mediaType, input, options, null);
 if (initial.binding !== null) return initial.binding;
 const artifact = await store.get(digest as ArtifactDigest);
 if (!artifact || artifact.digest !== digest || artifact.mediaType !== initial.metadata.mediaType || artifact.bytes !== initial.metadata.bytes || !(await store.verify(digest as ArtifactDigest))) throw new StateConflict("provider input bytes are unavailable");
 const signed = await sign(artifact);
 const binding: StudioStartFrameBinding = {
  accountId: address.accountId,
  productionId: address.productionId,
  actionId,
  artifactDigest: digest,
  url: signed.url,
  expiresAtMs: signed.expiresAtMs,
 };
 assertStudioAssetUrl(binding, options);
 const published = await guardedBinding(db, address, claim, actionId, digest, mediaType, input, options, binding);
 if (published.binding === null) throw new StateConflict("provider asset binding was not published");
 return published.binding;
}

/** The binding this action holds for one digest, when it is still usable. An expired or foreign binding reads as absent. */
export async function readStudioStartFrame(db: StateDatabase, address: StudioAddress, actionId: string, digest: string, options: StudioStartFrameOptions): Promise<StudioStartFrameBinding | null> {
 return currentBinding(db, address, actionId, digest, options);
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
 return { allowedHosts: options.allowedHosts, minValidityMs: options.minValidityMs, maxClockSkewMs: options.maxClockSkewMs, now };
}

function assertStudioAssetUrl(binding: StudioStartFrameBinding, options: StudioProviderInputOptions): void {
 const policy = policyOf(options);
 assertProviderAssetUrl(binding, policy);
 if (binding.expiresAtMs > policy.now + options.maxValidityMs) throw new StateConflict("provider asset URL exceeds maximum validity");
}

async function currentBinding(db: StateDatabase, address: StudioAddress, actionId: string, digest: string, options: StudioProviderInputOptions): Promise<StudioStartFrameBinding | null> {
 const head = await db.get<BindingHead>(headPath(address, actionId, digest));
 if (head === null) return null;
 const binding = await db.get<StudioStartFrameBinding>(versionPath(address, head.bindingId));
 if (!usable(binding, address, actionId, digest, head.bindingId, options)) return null;
 return binding;
}

/** Whether a stored binding is this action's, for this digest, content-addressed as its head names it, and still valid. */
function usable(binding: StudioStartFrameBinding | null, address: StudioAddress, actionId: string, digest: string, bindingId: string, options: StudioProviderInputOptions): binding is StudioStartFrameBinding {
 if (binding === null || studioDigest(binding).slice(7) !== bindingId) return false;
 if (binding.accountId !== address.accountId || binding.productionId !== address.productionId || binding.actionId !== actionId || binding.artifactDigest !== digest) return false;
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
 options: StudioProviderInputOptions,
 candidate: StudioStartFrameBinding | null,
): Promise<{ readonly metadata: OwnedArtifact; readonly binding: StudioStartFrameBinding | null }> {
 if (claim.lease.actionId !== actionId) throw new StateConflict("provider input claim does not match the action");
 const headKey = headPath(address, actionId, digest);
 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  const metadata = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, digest));
  const granted = await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId);
  const pointer = input === null ? null : await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, input.artifactId));
  if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
  assertStudioLease(action, claim.lease, address.productionId, (options.clock ?? Date.now)(), options.maxClockSkewMs);
  if (input !== null) {
   assertInputNamedBy(action, input);
   if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== input.artifactId || pointer.revision !== input.revision || pointer.digest !== input.digest || studioDocumentValidator(pointer.type) !== undefined) throw new StateConflict("provider input is not the current media revision");
  } else if (action.kind !== STUDIO_GENERATE_ACTION_KIND) {
   throw new StateConflict("a start frame belongs to a take action");
  } else {
   takeShotOf(action);
  }
  if (metadata === null || metadata.digest !== digest || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 1 || (mediaType !== null && metadata.mediaType !== mediaType) || !granted) throw new StateConflict("provider input is not owned by this production");
  const head = await tx.get<BindingHead>(headKey);
  const existing = head === null ? null : await tx.get<StudioStartFrameBinding>(versionPath(address, head.bindingId));
  if (head !== null && usable(existing, address, actionId, digest, head.bindingId, options)) return { metadata, binding: existing };
  if (candidate === null) return { metadata, binding: null };
  assertStudioAssetUrl(candidate, options);
  const id = studioDigest(candidate).slice(7);
  const versionKey = versionPath(address, id);
  const version = await tx.get<StudioStartFrameBinding>(versionKey);
  if (version !== null && studioDigest(version) !== studioDigest(candidate)) throw new StateConflict("provider asset binding conflict");
  if (version === null) tx.create(versionKey, candidate);
  if (head === null) tx.create(headKey, { bindingId: id });
  else tx.set(headKey, { bindingId: id });
  return { metadata, binding: candidate };
 });
}

function headPath(address: StudioAddress, actionId: string, digest: string): string {
 const key = createHash("sha256").update(JSON.stringify([actionId, digest])).digest("hex");
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioProviderAssets/${key}`;
}

function versionPath(address: StudioAddress, id: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioProviderAssetVersions/${id}`;
}
