import { createHash } from "node:crypto";
import { Storage } from "@google-cloud/storage";
import type { ArtifactStore, StoredArtifact } from "../../core/src/ports.ts";
import type { ArtifactDigest } from "../../core/src/domain.ts";
import { createOwnedArtifactStore } from "../../pipeline/src/hosted/artifact-registry-v2.ts";
import { publishHostedProviderAsset } from "../../pipeline/src/hosted/provider-asset.ts";
import type { Lease, StateDatabase } from "../../pipeline/src/hosted/production-state.ts";

/** Byte/signature primitive only. Caller must first prove account ownership and
 * bind the artifact to the current authorized action. */
export async function signHostedProviderArtifact(input: { artifact: Pick<StoredArtifact, "digest" | "bytes" | "mediaType">; bucket: string; storage: Storage; clock: () => number; ttlMs: number; assertLeaseActive: () => void }): Promise<{ url: string; expiresAtMs: number }> {
 const { artifact, bucket, storage, clock, ttlMs, assertLeaseActive } = input;
 if (!bucket || !/^sha256:[a-f0-9]{64}$/.test(artifact.digest) || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || !Number.isSafeInteger(ttlMs) || ttlMs < 1) throw new Error("Invalid provider artifact");
 const hex = artifact.digest.slice(7);
 const path = `store-v2/sha256/${hex.slice(0, 2)}/${hex}`;
 assertLeaseActive();
 const [head] = await storage.bucket(bucket).file(path).getMetadata();
 const generation = String(head.generation ?? "");
 if (!/^\d+$/.test(generation)) throw new Error("Provider asset metadata mismatch");
 assertLeaseActive();
 const file = storage.bucket(bucket).file(path, { generation });
 const [metadata] = await file.getMetadata();
 if (String(metadata.generation ?? "") !== generation) throw new Error("Provider asset metadata mismatch");
 if (metadata.contentType !== artifact.mediaType) throw new Error("Provider asset content type mismatch");
 const expected = { digest: artifact.digest, mediaType: artifact.mediaType, bytes: String(artifact.bytes) };
 if (!metadata.metadata || Object.keys(metadata.metadata).length !== 3 || Object.entries(expected).some(([key, value]) => metadata.metadata?.[key] !== value)) throw new Error("Provider asset metadata mismatch");
 if (Number(metadata.size) !== artifact.bytes) throw new Error("Provider asset metadata mismatch");
 assertLeaseActive();
 const hash = createHash("sha256"); let bytes = 0;
 for await (const chunk of file.createReadStream()) {
  assertLeaseActive(); bytes += (chunk as Buffer).length;
  if (bytes > artifact.bytes) throw new Error("Provider asset size mismatch");
  hash.update(chunk as Buffer);
 }
 if (bytes !== artifact.bytes || `sha256:${hash.digest("hex")}` !== artifact.digest) throw new Error("Provider asset digest mismatch");
 assertLeaseActive();
 const expiresAtMs = clock() + ttlMs;
 if (!Number.isSafeInteger(expiresAtMs)) throw new Error("Provider asset expiry overflow");
 const [url] = await file.getSignedUrl({ version: "v4", action: "read", expires: expiresAtMs, queryParams: { generation } });
 assertLeaseActive();
 return { url, expiresAtMs };
}

/** Publish only controller-authorized account-owned inputs as generation-pinned
 * GCS URLs. Never expose the URL outside the provider-bound request. */
export function createHostedAssetPublisher(input: {
 db: StateDatabase; accountId: string; productionId: string; lease: Lease; expectedRevision: number;
 maxClockSkewMs: number; minValidityMs: number; ttlMs: number; bucket: string; store: ArtifactStore;
 clock: () => number; assertLeaseActive: () => void; currentLease?: () => Lease; storage?: Storage;
}) {
 const allowedHosts = ["storage.googleapis.com"];
 if (!input.bucket || !Number.isSafeInteger(input.minValidityMs) || input.minValidityMs < 1 || !Number.isSafeInteger(input.ttlMs) || input.ttlMs <= input.minValidityMs + input.maxClockSkewMs) throw new Error("Invalid hosted provider asset configuration");
 const storage = input.storage ?? new Storage();
 const owned = createOwnedArtifactStore({ accountId: input.accountId, state: input.db, store: input.store, source: { productionId: input.productionId, unitId: input.lease.actionId, operation: "provider-asset" } });
 const publish = (artifact: StoredArtifact) => signHostedProviderArtifact({ artifact, bucket: input.bucket, storage, clock: input.clock, ttlMs: input.ttlMs, assertLeaseActive: input.assertLeaseActive });
 return async (artifact: StoredArtifact) => {
  const binding = await publishHostedProviderAsset({ db: input.db, accountId: input.accountId, productionId: input.productionId, lease: input.lease, expectedRevision: input.expectedRevision, maxClockSkewMs: input.maxClockSkewMs, minValidityMs: input.minValidityMs, allowedHosts, clock: input.clock, assertLeaseActive: input.assertLeaseActive, ...(input.currentLease ? { currentLease: input.currentLease } : {}) }, artifact.digest as ArtifactDigest, owned, publish);
  return binding.url;
 };
}
