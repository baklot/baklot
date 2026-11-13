import { createHash } from "node:crypto";
import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../../core/src/ports.ts";
import { hasArtifactProductionGrant } from "../artifact-grants.ts";
import { hostedArtifactPath, type OwnedArtifact } from "../artifact-registry-v2.ts";
import { assertProviderAssetUrl } from "../provider-asset.ts";
import { type Action, hostedProductionPath, StateConflict, type StateDatabase } from "../production-state.ts";
import { approvedStartFrame } from "./admission.ts";
import type { StudioBindingState, StudioStartFrame } from "./contract.ts";
import { studioDigest } from "./contract.ts";
import { assertStudioLease, outstandingStudioActions, type StudioAddress, type StudioClockOptions } from "./controller-core.ts";
import type { StudioGenerationClaim } from "./generation.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "./kind.ts";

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

export interface StudioStartFrameOptions extends StudioClockOptions {
 readonly maxClockSkewMs: number;
 readonly minValidityMs: number;
 readonly allowedHosts: readonly string[];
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
 const digest = startFrame.digest;
 const owned = await db.transaction(async (tx) => {
  const metadata = await tx.get<OwnedArtifact>(hostedArtifactPath(address.accountId, digest));
  return metadata !== null && metadata.digest === digest && metadata.bytes >= 1 && (await hasArtifactProductionGrant(tx, address.accountId, digest, address.productionId));
 });
 if (!owned) throw new StateConflict("start frame is not owned by this production");
 const current = await currentBinding(db, address, action.id, digest, options);
 if (current !== null) return current;
 const artifact = await store.get(digest as ArtifactDigest);
 if (!artifact || !(await store.verify(digest as ArtifactDigest))) throw new StateConflict("start frame bytes are unavailable");
 const signed = await sign(artifact);
 const binding: StudioStartFrameBinding = {
  accountId: address.accountId,
  productionId: address.productionId,
  actionId: action.id,
  artifactDigest: digest,
  url: signed.url,
  expiresAtMs: signed.expiresAtMs,
 };
 assertProviderAssetUrl(binding, policyOf(options));
 return writeBinding(db, address, binding, options);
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

function policyOf(options: StudioStartFrameOptions) {
 return { allowedHosts: options.allowedHosts, minValidityMs: options.minValidityMs, maxClockSkewMs: options.maxClockSkewMs, now: (options.clock ?? Date.now)() };
}

async function currentBinding(db: StateDatabase, address: StudioAddress, actionId: string, digest: string, options: StudioStartFrameOptions): Promise<StudioStartFrameBinding | null> {
 const head = await db.get<BindingHead>(headPath(address, actionId, digest));
 if (head === null) return null;
 const binding = await db.get<StudioStartFrameBinding>(versionPath(address, head.bindingId));
 if (!usable(binding, address, actionId, digest, head.bindingId, options)) return null;
 return binding;
}

/** Whether a stored binding is this action's, for this digest, content-addressed as its head names it, and still valid. */
function usable(binding: StudioStartFrameBinding | null, address: StudioAddress, actionId: string, digest: string, bindingId: string, options: StudioStartFrameOptions): binding is StudioStartFrameBinding {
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
async function writeBinding(db: StateDatabase, address: StudioAddress, binding: StudioStartFrameBinding, options: StudioStartFrameOptions): Promise<StudioStartFrameBinding> {
 const id = studioDigest(binding).slice(7);
 const headKey = headPath(address, binding.actionId, binding.artifactDigest);
 const versionKey = versionPath(address, id);
 return db.transaction(async (tx) => {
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
