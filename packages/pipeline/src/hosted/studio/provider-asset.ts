import { createHash } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { hasArtifactProductionGrant } from "../artifact-grants.ts";
import { hostedArtifactPath, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { assertProviderAssetUrl } from "../provider-asset.ts";
import { type Action, hostedActionPath, hostedProductionPath, StateConflict, type Production, type StateDatabase } from "../production-state.ts";
import { approvedStartFrame } from "./admission.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import type { StudioBindingState, StudioInputRef, StudioMediaActionPayload, StudioStartFrame } from "./contract.ts";
import { studioDigest } from "./contract.ts";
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
 return publishOwnedInput(db, address, claim, action.id, startFrame.digest, null, store, sign, options);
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
 const payload = action.payload as unknown as StudioMediaActionPayload;
 if (action.kind !== STUDIO_MEDIA_ACTION_KIND || !payload || payload.format !== STUDIO_MEDIA_ACTION_FORMAT) throw new StateConflict("provider input belongs to a media action");
 const draft = payload.draft;
 const refs = draft.kind === "image_edit" || draft.kind === "video_edit" ? [draft.base] : draft.kind === "mesh" ? draft.images : draft.kind === "lip_sync" ? [draft.video, draft.audio] : [];
 if (!refs.some((ref) => ref.artifactId === input.artifactId && ref.revision === input.revision && ref.digest === input.digest && ref.mediaType === input.mediaType)) throw new StateConflict("provider input is not named by this action");
 const current = await readStudioArtifact(db, { ...address, artifactId: input.artifactId });
 if (current === null || current.pointer.revision !== input.revision || current.pointer.digest !== input.digest || current.content !== null) throw new StateConflict("provider input is not the current media revision");
 return publishOwnedInput(db, address, claim, action.id, input.digest, input.mediaType, store, sign, options);
}

async function publishOwnedInput(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, actionId: string, digest: string, mediaType: string | null, store: ArtifactStore, sign: StudioArtifactSigner, options: StudioProviderInputOptions): Promise<StudioStartFrameBinding> {
 const metadata = await db.transaction(async (tx) => {
  const record = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, digest));
  return record !== null && record.digest === digest && record.bytes >= 1 && (mediaType === null || record.mediaType === mediaType) && (await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId)) ? record : null;
 });
 if (metadata === null) throw new StateConflict("provider input is not owned by this production");
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
 assertStudioLease(await db.get<Action>(hostedActionPath(address.accountId, actionId)), claim.lease, address.productionId, (options.clock ?? Date.now)(), options.maxClockSkewMs);
 const current = await currentBinding(db, address, actionId, digest, options);
 if (current !== null) return current;
 const artifact = await store.get(digest as ArtifactDigest);
 if (!artifact || artifact.digest !== digest || artifact.mediaType !== metadata.mediaType || artifact.bytes !== metadata.bytes || !(await store.verify(digest as ArtifactDigest))) throw new StateConflict("provider input bytes are unavailable");
 const signed = await sign(artifact);
 const binding: StudioStartFrameBinding = {
  accountId: address.accountId,
  productionId: address.productionId,
  actionId,
  artifactDigest: digest,
  url: signed.url,
  expiresAtMs: signed.expiresAtMs,
 };
 assertProviderAssetUrl(binding, policyOf(options));
 return writeBinding(db, address, claim, binding, options);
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
 return { allowedHosts: options.allowedHosts, minValidityMs: options.minValidityMs, maxClockSkewMs: options.maxClockSkewMs, now: (options.clock ?? Date.now)() };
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
  assertProviderAssetUrl(binding, policyOf(options));
  return true;
 } catch {
  return false;
 }
}

/** Writes the binding once. A binding another signer wrote first and that is still usable wins, so one action holds one URL. */
async function writeBinding(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, binding: StudioStartFrameBinding, options: StudioProviderInputOptions): Promise<StudioStartFrameBinding> {
 const id = studioDigest(binding).slice(7);
 const headKey = headPath(address, binding.actionId, binding.artifactDigest);
 const versionKey = versionPath(address, id);
 return db.transaction(async (tx) => {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  const action = await tx.get<Action>(hostedActionPath(address.accountId, claim.lease.actionId));
  if (production === null || production.revision !== claim.expectedRevision) throw new StateConflict("production revision moved since the claim");
  assertStudioLease(action, claim.lease, address.productionId, (options.clock ?? Date.now)(), options.maxClockSkewMs);
  const head = await tx.get<BindingHead>(headKey);
  if (head !== null) {
   const existing = await tx.get<StudioStartFrameBinding>(versionPath(address, head.bindingId));
   if (usable(existing, address, binding.actionId, binding.artifactDigest, head.bindingId, options)) return existing;
  }
  if ((await tx.get<StudioStartFrameBinding>(versionKey)) === null) tx.create(versionKey, binding);
  if (head === null) tx.create(headKey, { bindingId: id });
  else tx.set(headKey, { bindingId: id });
  return binding;
 });
}

function headPath(address: StudioAddress, actionId: string, digest: string): string {
 const key = createHash("sha256").update(JSON.stringify([actionId, digest])).digest("hex");
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioProviderAssets/${key}`;
}

function versionPath(address: StudioAddress, id: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/studioProviderAssetVersions/${id}`;
}
