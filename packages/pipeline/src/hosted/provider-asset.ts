import { createHash } from "node:crypto";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import { hostedProductionPath, StateConflict, type Json, type Lease, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { hasArtifactProductionGrant, hostedArtifactPath, hostedArtifactProductionGrantPath, type ArtifactProductionGrant, type OwnedArtifact } from "./artifact-registry-v2.ts";
import { prepareHostedControllerSnapshot, verifyPreparedHostedControllerInTransaction, type PreparedHostedControllerSnapshot } from "./controller-paged.ts";
import { hostedContentDigest } from "./intent.ts";
import { publishJsonValue, verifyPublishedJsonValue, type JsonValueRef, type StateScope } from "./state-values.ts";

/** A signed provider URL is a credential. Values remain private account-scoped
 * state and never enter client-facing projections or logs. */
export interface HostedProviderAssetBinding { accountId: string; productionId: string; actionId: string; inputDigest: string; artifactDigest: string; url: string; expiresAtMs: number }
export interface HostedProviderAssetOptions { db: StateDatabase; accountId: string; productionId: string; lease: Lease; expectedRevision: number; maxClockSkewMs: number; minValidityMs: number; allowedHosts: readonly string[]; clock?: () => number; assertLeaseActive?: () => void; currentLease?: () => Lease }
interface BindingHead { bindingId: string }
interface ProviderAssetBundleValue { schema: 1; accountId: string; productionId: string; actionId: string; inputDigest: string; bindings: HostedProviderAssetBinding[] }
export interface PreparedProviderAssetBundle { readonly ref: JsonValueRef; readonly bindings: readonly HostedProviderAssetBinding[]; readonly accountId: string; readonly productionId: string; readonly actionId: string; readonly inputDigest: string; readonly policyDigest: string; readonly minExpiryMs: number | null }
const preparedBundles = new WeakSet<PreparedProviderAssetBundle>();
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const bindingId = (value: HostedProviderAssetBinding) => hostedContentDigest(value).slice(7);
const assetPolicyDigest = (options: HostedProviderAssetOptions) => hostedContentDigest({ allowedHosts: options.allowedHosts, minValidityMs: options.minValidityMs, maxClockSkewMs: options.maxClockSkewMs });
const scope = (options: HostedProviderAssetOptions): StateScope => ({ kind: "production", accountId: options.accountId, productionId: options.productionId });
function root(options: HostedProviderAssetOptions): string { return hostedProductionPath(options.accountId, options.productionId); }
function headPath(options: HostedProviderAssetOptions, digest: string): string { return `${root(options)}/providerAssets/${sha([options.lease.actionId, digest])}`; }
function versionPath(options: HostedProviderAssetOptions, id: string): string { return `${root(options)}/providerAssetVersions/${id}`; }
function currentLease(options: HostedProviderAssetOptions): Lease {
 const current = options.currentLease?.() ?? options.lease, original = options.lease;
 if (current.actionId !== original.actionId || current.productionId !== original.productionId || current.owner !== original.owner || current.claimId !== original.claimId || current.epoch !== original.epoch) throw new StateConflict("provider asset lease changed");
 return current;
}
/** A provider asset URL is usable when it is https on an allowed host and outlives the minimum validity plus clock skew. */
export function assertProviderAssetUrl(value: { readonly url: string; readonly expiresAtMs: number }, policy: { readonly allowedHosts: readonly string[]; readonly minValidityMs: number; readonly maxClockSkewMs: number; readonly now: number }): void {
 let url: URL;
 try { url = new URL(value.url); } catch { throw new StateConflict("invalid provider asset URL"); }
 if (url.protocol !== "https:" || url.username || url.password || url.hash || !policy.allowedHosts.includes(url.host) || !Number.isSafeInteger(value.expiresAtMs) || value.expiresAtMs <= policy.now + policy.minValidityMs + policy.maxClockSkewMs) throw new StateConflict("provider asset URL expired or not authorized");
}
function validateUrl(options: HostedProviderAssetOptions, value: HostedProviderAssetBinding): void {
 assertProviderAssetUrl(value, { allowedHosts: options.allowedHosts, minValidityMs: options.minValidityMs, maxClockSkewMs: options.maxClockSkewMs, now: (options.clock ?? Date.now)() });
}
function references(prepared: PreparedHostedControllerSnapshot): { inputDigest: string; values: string[] } {
 const decision = prepared.decision;
 if (decision.kind !== "action" || decision.payload.unit.type !== "shot-generation") throw new StateConflict("provider asset action not authorized");
 const shot = decision.payload.unit.shot;
 const values = [...shot.generator.referenceImages, ...(shot.generator.elements ?? []).flatMap(element => [...element.images, ...(element.video ? [element.video] : [])])];
 // Conditioned audio needs separately verified rights/qualification authority.
 if (shot.performance.audio.mode === "audio_conditioned_performance") throw new StateConflict("conditioned audio authority unavailable");
 if (values.some(value => !/^sha256:[a-f0-9]{64}$/.test(value))) throw new StateConflict("invalid provider asset digest");
 return { inputDigest: decision.payload.inputDigest, values };
}
async function authorize(tx: StateTransaction, options: HostedProviderAssetOptions, prepared: PreparedHostedControllerSnapshot): Promise<void> {
 if (options.productionId !== options.lease.productionId || !Number.isSafeInteger(options.minValidityMs) || options.minValidityMs < 1 || !options.allowedHosts.length) throw new StateConflict("invalid provider asset configuration");
 await verifyPreparedHostedControllerInTransaction(tx, { accountId: options.accountId, productionId: options.productionId, lease: currentLease(options), expectedRevision: options.expectedRevision, maxClockSkewMs: options.maxClockSkewMs, ...(options.clock ? { clock: options.clock } : {}) }, prepared);
 options.assertLeaseActive?.();
}
/** Publish a single generation-pinned URL only for a current approved reference.
 * Immutable versions are create-only; an expired lookup head may advance. */
export async function publishHostedProviderAsset(options: HostedProviderAssetOptions, digest: string, store: ArtifactStore, publish: (artifact: StoredArtifact) => Promise<{ url: string; expiresAtMs: number }>): Promise<HostedProviderAssetBinding> {
 const prepared = await prepareHostedControllerSnapshot(options.db, options.accountId, options.productionId, options.lease.actionId);
 const declared = references(prepared);
 if (!declared.values.includes(digest)) throw new StateConflict("artifact is not an authorized provider reference");
 const existing = await options.db.transaction(async tx => {
  await authorize(tx, options, prepared);
  const metadata = await tx.get<OwnedArtifact>(hostedArtifactPath(options.accountId, digest));
  const grant = await hasArtifactProductionGrant(tx, options.accountId, digest, options.productionId);
  const head = await tx.get<BindingHead>(headPath(options, digest));
  const binding = head ? await tx.get<HostedProviderAssetBinding>(versionPath(options, head.bindingId)) : null;
  if (!metadata || metadata.digest !== digest || metadata.bytes < 1 || !grant) throw new StateConflict("provider asset is not owned by this production");
  if (binding && head && bindingId(binding) === head.bindingId && binding.accountId === options.accountId && binding.productionId === options.productionId && binding.actionId === options.lease.actionId && binding.inputDigest === declared.inputDigest && binding.artifactDigest === digest) { try { validateUrl(options, binding); return binding; } catch { /* replace expired head */ } }
  return null;
 });
 if (existing) return existing;
 const artifact = await store.get(digest as ArtifactDigest);
 if (!artifact || !await store.verify(digest as ArtifactDigest)) throw new StateConflict("provider asset bytes unavailable");
 options.assertLeaseActive?.();
 const published = await publish(artifact);
 const binding: HostedProviderAssetBinding = { accountId: options.accountId, productionId: options.productionId, actionId: options.lease.actionId, inputDigest: declared.inputDigest, artifactDigest: digest, ...published };
 validateUrl(options, binding);
 const id = bindingId(binding), key = versionPath(options, id), headKey = headPath(options, digest);
 return options.db.transaction(async tx => {
  await authorize(tx, options, prepared);
  const metadata = await tx.get<OwnedArtifact>(hostedArtifactPath(options.accountId, digest));
  const grant = await hasArtifactProductionGrant(tx, options.accountId, digest, options.productionId);
  const old = await tx.get<BindingHead>(headKey);
  const oldValue = old ? await tx.get<HostedProviderAssetBinding>(versionPath(options, old.bindingId)) : null;
  const version = await tx.get<HostedProviderAssetBinding>(key);
  if (!metadata || !grant) throw new StateConflict("provider asset grant unavailable");
  if (old && oldValue && bindingId(oldValue) === old.bindingId && oldValue.accountId === options.accountId && oldValue.productionId === options.productionId && oldValue.actionId === options.lease.actionId && oldValue.inputDigest === declared.inputDigest && oldValue.artifactDigest === digest) { try { validateUrl(options, oldValue); return oldValue; } catch { /* expired */ } }
  if (version && hostedContentDigest(version) !== hostedContentDigest(binding)) throw new StateConflict("provider asset immutable conflict");
  options.assertLeaseActive?.();
  if (!version) tx.create(key, binding);
  if (old) tx.set(headKey, { bindingId: id }); else tx.create(headKey, { bindingId: id });
  return binding;
 });
}
/** Hydrate and verify all ordered references outside the quote transaction.
 * Publishing this private bundle is harmless until its manifest is CAS-checked. */
export async function prepareHostedProviderAssetBundle(options: HostedProviderAssetOptions, controller: PreparedHostedControllerSnapshot): Promise<PreparedProviderAssetBundle> {
 if (controller.accountId !== options.accountId || controller.productionId !== options.productionId || controller.actionId !== options.lease.actionId) throw new StateConflict("provider asset controller mismatch");
 const declared = references(controller), cache = new Map<string, HostedProviderAssetBinding>();
 for (const digest of new Set(declared.values)) {
  const head = await options.db.get<BindingHead>(headPath(options, digest));
  const binding = head ? await options.db.get<HostedProviderAssetBinding>(versionPath(options, head.bindingId)) : null;
  const metadata = await options.db.get<OwnedArtifact>(hostedArtifactPath(options.accountId, digest));
  const grant = await options.db.get<ArtifactProductionGrant>(hostedArtifactProductionGrantPath(options.accountId, digest, options.productionId));
  if (!head || !binding || bindingId(binding) !== head.bindingId || binding.accountId !== options.accountId || binding.productionId !== options.productionId || binding.actionId !== options.lease.actionId || binding.inputDigest !== declared.inputDigest || binding.artifactDigest !== digest || !metadata || metadata.digest !== digest || !Number.isSafeInteger(metadata.bytes) || metadata.bytes < 1 || !grant || grant.digest !== digest || grant.productionId !== options.productionId) throw new StateConflict("provider asset binding unavailable");
  validateUrl(options, binding); cache.set(digest, binding);
 }
 const bindings = declared.values.map(digest => Object.freeze({ ...cache.get(digest)! }));
 const value: ProviderAssetBundleValue = { schema: 1, accountId: options.accountId, productionId: options.productionId, actionId: options.lease.actionId, inputDigest: declared.inputDigest, bindings };
 const ref = await publishJsonValue(options.db, scope(options), "provider-assets", value as unknown as Json);
 const minExpiryMs = bindings.length ? bindings.reduce((minimum, binding) => Math.min(minimum, binding.expiresAtMs), Number.MAX_SAFE_INTEGER) : null;
 const result: PreparedProviderAssetBundle = Object.freeze({ ref: Object.freeze({ ...ref }), bindings: Object.freeze(bindings), accountId: options.accountId, productionId: options.productionId, actionId: options.lease.actionId, inputDigest: declared.inputDigest, policyDigest: assetPolicyDigest(options), minExpiryMs });
 preparedBundles.add(result); return result;
}
/** Only a process-bound hydrated bundle is accepted; transaction cost is bounded
 * independent of reference count and rechecks current controller authority. */
export async function verifyPreparedProviderAssetBundleInTransaction(tx: StateTransaction, options: HostedProviderAssetOptions, controller: PreparedHostedControllerSnapshot, bundle: PreparedProviderAssetBundle): Promise<readonly HostedProviderAssetBinding[]> {
 if (!preparedBundles.has(bundle) || bundle.accountId !== options.accountId || bundle.productionId !== options.productionId || bundle.actionId !== options.lease.actionId || controller.decision.kind !== "action" || bundle.inputDigest !== controller.decision.payload.inputDigest || bundle.ref.kind !== "provider-assets" || bundle.policyDigest !== assetPolicyDigest(options)) throw new StateConflict("provider asset bundle was not prepared for this action");
 await authorize(tx, options, controller);
 await verifyPublishedJsonValue(tx, scope(options), bundle.ref);
 if (bundle.minExpiryMs !== null && bundle.minExpiryMs <= (options.clock ?? Date.now)() + options.minValidityMs + options.maxClockSkewMs) throw new StateConflict("provider asset URL expired");
 return bundle.bindings;
}
