import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioEditorialRuntime, StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { isLoopbackHost, type StudioConfig, type StudioProofEnvironment } from "./config.ts";
import type { StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { ArtifactStore, StoredArtifact } from "../../../packages/core/src/ports.ts";
import type { StudioPricing } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { AffiliateLink } from "../../../packages/core/src/affiliate-links.ts";
import type { StudioChecksRuntime } from "./checks-store.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { studioLiveInner } from "../../../packages/pipeline/src/hosted/studio/live-inner.ts";
import { studioFetchPolicy } from "./fetch-policy.ts";

/** The fetch vendor clients use. Locally it is the guard below; deployed it is the platform fetch. */
export type VendorFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

export interface StudioClock {
  now(): number;
}

/** Reads one Secret Manager version. Deployed it is the platform client; tests inject a fake (L68, L72). */
export interface StudioSecretReader {
  access(name: string): Promise<Uint8Array>;
}

/** Outbound sign-in mail. Present only when STUDIO_MAIL_FROM is set (L101). The key stays in this process. */
export interface StudioMail {
  readonly from: string;
  readonly apiKey: string;
}

export interface StudioProviderIo {
  sign(artifact: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">, ttlMs: number, assertLeaseActive: () => void): Promise<{ readonly url: string; readonly expiresAtMs: number }>;
  fetch(policy: string, url: string, allowedMediaTypes: readonly string[], assertLeaseActive: () => void): Promise<{ readonly bytes: Uint8Array; readonly mediaType: string }>;
  readonly content: ArtifactStore;
}

export interface StudioServerDeps {
  readonly config: StudioConfig;
  /** The one store every studio record lives in (L68). */
  readonly db: StateDatabase;
  /** The canonical name of that store (studioDatabaseIdentity). The hold attestation is bound to it. Absent in a bare test deps. */
  readonly databaseIdentity?: string;
  /** The verified Firestore database UID for auth artifacts, distinct from the hold's project/name identity. */
  readonly databaseUid?: string;
  /** In-memory test simulation only; never evidence of a deployed writer cutover. */
  readonly testOnlySimulatedHoldWriterCutover?: NonNullable<StudioRuntime["testOnlySimulatedHoldWriterCutover"]>;
  /** The operator's Ed25519 public key (SPKI PEM) a hold attestation must be signed with. Without it no attestation is accepted. */
  readonly holdAttestationPublicKey?: string;
  readonly holdWriterInventory?: NonNullable<StudioRuntime["identity"]>["holdWriterInventory"];
  readonly holdAttestationSecretName?: string;
  readonly clock: StudioClock;
  /** The only fetch a vendor client may use. */
  readonly vendorFetch: VendorFetch;
  /** The vault master key, 32 bytes (L68). */
  readonly vaultMaster: Uint8Array;
  /** Outbound sign-in mail, present only when STUDIO_MAIL_FROM is set (L101). */
  readonly mail?: StudioMail;
  /** The one configured proof account (L75). It never receives a sign-in code. */
  readonly proof?: StudioProofEnvironment;
  readonly catalog?: StudioRuntime["catalog"];
  readonly measure?: StudioRuntime["measure"];
  readonly media?: StudioMediaRuntime;
  readonly checks?: StudioChecksRuntime;
  /** The editorial renders: the worker they read through and the job that runs them. Absent where none is configured. */
  readonly editorial?: StudioEditorialRuntime;
  /** Delivery: the master tool, the jobs that run masters and the package, and the signer for links. Absent where none is configured. */
  readonly delivery?: StudioRuntime["delivery"];
  readonly sweeperEmail?: string;
  readonly pricing?: StudioPricing;
  readonly workDispatcher?: StudioRuntime["workDispatcher"];
  readonly renderUrl?: string;
  /** A local stack's own client of the render tool port `renderUrl` configures: it replaces the worker client, never removes the port. */
  readonly renderTool?: StudioRuntime["tools"];
  readonly providerIo?: StudioProviderIo;
  /**
   * The hosts a provider input URL may name, in place of the signed-storage host the deployed studio fixes. Only the in-process
   * paid proof sets it, from the sourced result hosts of its fetch policies, so a vendor's own result URL can feed the next
   * route. The deployed entries never set it.
   */
  readonly providerInputHosts?: readonly string[];
  /** Optional in-process registry for local proof; production uses the catalog's affiliate registry. */
  readonly providerAffiliates?: Readonly<Record<string, AffiliateLink | null>>;
  /** Reads one bounded page of persisted studio account document IDs. */
  readonly studioAccountsPage?: (after: string | null, limit: number) => Promise<readonly string[]>;
}

/** A local proof may admit only these fake Atlas routes; deployed dependencies never carry this scope. */
const localAtlasProofs = new WeakSet<object>();
export function attachLocalAtlasProof(deps: StudioServerDeps): void {
  if (process.env.NODE_ENV === "production" || !(studioLiveInner(deps.db) instanceof MemoryStateDatabase)
    || !isLoopbackHost(new URL(deps.config.publicOrigin).hostname)) {
    throw new Error("the Atlas proof policy requires a non-production loopback stack with an in-memory store");
  }
  localAtlasProofs.add(deps);
}
export function localAtlasProofPolicy(deps: object): typeof studioFetchPolicy | undefined {
  if (process.env.NODE_ENV === "production" || !localAtlasProofs.has(deps)) return undefined;
  return (binding, endpointId) => {
    if (binding.provider === "atlasCloud" && endpointId === "atlas.image" && ["board-study", "shot-still"].includes(binding.operationClass)
      && (binding.model === "" || binding.model === "atlas:black-forest-labs/flux-dev")) return { name: "proof.atlas.image", types: ["image/png"] };
    if (binding.provider === "atlasCloud" && endpointId === "atlas.video" && binding.operationClass === "shot-video"
      && (binding.model === "" || binding.model === "kwaivgi/kling-v3.0-pro/image-to-video")) return { name: "proof.atlas.video", types: ["video/mp4"] };
    return studioFetchPolicy(binding, endpointId);
  };
}

export interface VendorFetchMount {
  /** The exact hostname this in-process fake answers for. */
  readonly host: string;
  readonly fetch: VendorFetch;
}

export class EgressRefused extends Error {
  constructor(host: string) {
    super(`egress refused for host ${host}`);
    this.name = "EgressRefused";
  }
}

export interface VendorFetchGuard {
  readonly fetch: VendorFetch;
  /** Requests answered by an in-process wire fake. */
  served(): number;
  /** Requests refused because the host was neither loopback nor a fake. */
  refused(): number;
}

const defaultNetwork: VendorFetch = (input, init) => fetch(input, init);

/**
 * The local fetch guard (L74). A URL on a loopback host goes to the network. A URL whose host an in-process fake
 * serves goes to that fake. Every other URL is refused and never reaches the network.
 */
export function createVendorFetchGuard(mounts: readonly VendorFetchMount[], network: VendorFetch = defaultNetwork): VendorFetchGuard {
  const byHost = new Map<string, VendorFetch>();
  for (const mount of mounts) {
    const host = mount.host.toLowerCase();
    if (isLoopbackHost(host)) throw new Error("a wire fake may not serve a loopback host");
    if (byHost.has(host)) throw new Error(`duplicate wire fake for host ${host}`);
    byHost.set(host, mount.fetch);
  }
  let served = 0;
  let refused = 0;
  const guarded: VendorFetch = async (input, init) => {
    const hostname = hostnameOf(input);
    if (hostname === undefined) {
      refused++;
      throw new EgressRefused("unparsable");
    }
    const fake = byHost.get(hostname);
    if (fake !== undefined) {
      served++;
      return fake(input, init);
    }
    if (isLoopbackHost(hostname)) return network(input, init);
    refused++;
    throw new EgressRefused(hostname);
  };
  return { fetch: guarded, served: () => served, refused: () => refused };
}

function hostnameOf(input: string | URL | Request): string | undefined {
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}
