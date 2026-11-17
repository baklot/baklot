import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { ArtifactStore, StoredArtifact } from "../../../core/src/ports.ts";
import { hostedAccountKey, StateConflict, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath, hasArtifactProductionGrant, type ArtifactSource, type ArtifactProductionGrant, type ArtifactSourceGrant } from "./artifact-grants.ts";
export { hostedArtifactPath, hostedArtifactProductionGrantPath, hostedArtifactSourceGrantPath, hasArtifactProductionGrant, hasArtifactSourceGrant } from "./artifact-grants.ts";
export type { ArtifactSource, ArtifactProductionGrant, ArtifactSourceGrant } from "./artifact-grants.ts";
export interface OwnedArtifact { digest: string; mediaType: string; bytes: number; verifiedAtMs: number }
/** Runs before registry writes in the transaction that creates the grants. */
export type ArtifactWriteGuard = (tx: StateTransaction) => Promise<void>;
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 500;
function validSource(source: ArtifactSource): boolean {
 return !!source && text(source.productionId) && text(source.unitId) && text(source.operation) && (source.sourceDigest === undefined || digestPattern.test(source.sourceDigest));
}
function validRecord(record: OwnedArtifact | null, digest: string): record is OwnedArtifact {
 return !!record && record.digest === digest && text(record.mediaType) && Number.isSafeInteger(record.bytes) && record.bytes > 0 && Number.isSafeInteger(record.verifiedAtMs) && record.verifiedAtMs > 0;
}
/** Account metadata alone is not a production grant. */
export async function readOwnedArtifact(state: StateDatabase, accountId: string, digest: string): Promise<OwnedArtifact | null> {
 if (!digestPattern.test(digest)) return null;
 const record = await state.get<OwnedArtifact>(hostedArtifactPath(accountId, digest));
 return validRecord(record, digest) ? record : null;
}
/** Writes immutable production/source grants only after content was persisted
 * and verified. Same bytes in another production do not grant access there. */
export function createOwnedArtifactStore(options: { accountId: string; source: ArtifactSource; state: StateDatabase; store: ArtifactStore; guard?: ArtifactWriteGuard }): ArtifactStore {
 const { accountId, source, state, store, guard } = options;
 if (!validSource(source)) throw new Error("Invalid artifact source");
 hostedAccountKey(accountId);
 return {
  async put(input: Uint8Array | string, mediaType: string): Promise<StoredArtifact> {
   if (!text(mediaType)) throw new Error("Invalid artifact media type");
   const artifact = await store.put(input, mediaType);
   if (!digestPattern.test(artifact.digest) || artifact.mediaType !== mediaType || !Number.isSafeInteger(artifact.bytes) || artifact.bytes < 1 || !(await store.verify(artifact.digest))) throw new Error("Artifact persistence verification failed");
   const path = hostedArtifactPath(accountId, artifact.digest), productionGrantPath = hostedArtifactProductionGrantPath(accountId, artifact.digest, source.productionId), sourceGrantPath = hostedArtifactSourceGrantPath(accountId, artifact.digest, source);
   await state.transaction(async (tx) => {
    const existing = await tx.get<OwnedArtifact>(path), productionGrant = await tx.get<ArtifactProductionGrant>(productionGrantPath), sourceGrant = await tx.get<ArtifactSourceGrant>(sourceGrantPath);
    if (guard) await guard(tx);
    if (existing && (!validRecord(existing, artifact.digest) || existing.bytes !== artifact.bytes || existing.mediaType !== artifact.mediaType)) throw new StateConflict("artifact registry conflict");
    if (productionGrant && (productionGrant.digest !== artifact.digest || productionGrant.productionId !== source.productionId)) throw new StateConflict("artifact production grant conflict");
    if (sourceGrant && (sourceGrant.digest !== artifact.digest || sourceGrant.productionId !== source.productionId || sourceGrant.unitId !== source.unitId || sourceGrant.operation !== source.operation || sourceGrant.sourceDigest !== source.sourceDigest)) throw new StateConflict("artifact source grant conflict");
    if (!existing) tx.create(path, { digest: artifact.digest, mediaType, bytes: artifact.bytes, verifiedAtMs: Date.now() } satisfies OwnedArtifact);
    if (!productionGrant) tx.create(productionGrantPath, { digest: artifact.digest, productionId: source.productionId } satisfies ArtifactProductionGrant);
    if (!sourceGrant) tx.create(sourceGrantPath, { digest: artifact.digest, ...source } satisfies ArtifactSourceGrant);
   });
   return artifact;
  },
  async get(digest: ArtifactDigest): Promise<StoredArtifact | null> {
   if (!digestPattern.test(digest)) return null;
   const allowed = await state.transaction(async (tx) => {
    const record = await tx.get<OwnedArtifact>(hostedArtifactPath(accountId, digest));
    const grant = await hasArtifactProductionGrant(tx, accountId, digest, source.productionId);
    return validRecord(record, digest) && grant ? record : null;
   });
   if (!allowed) return null;
   const artifact = await store.get(digest);
   if (!artifact || artifact.digest !== digest || artifact.bytes !== allowed.bytes || artifact.mediaType !== allowed.mediaType || !(await store.verify(digest))) return null;
   return artifact;
  },
  async verify(digest: ArtifactDigest): Promise<boolean> { return (await this.get(digest)) !== null; },
 };
}
