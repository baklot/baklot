import { createHash } from "node:crypto";
import { studioLayerSchema, type StudioLayer } from "../../../core/src/studio/shared-freeze.ts";
import { hostedAccountKey, type StateTransaction } from "./production-state.ts";

export interface ArtifactSource { productionId: string; unitId: string; operation: string; sourceDigest?: string }
export interface ArtifactProductionGrant { digest: string; productionId: string }
export interface ArtifactSourceGrant extends ArtifactProductionGrant { unitId: string; operation: string; sourceDigest?: string }
export interface ArtifactLayerGrant { digest: string; layer: StudioLayer }
export interface ArtifactLayerSourceGrant extends ArtifactLayerGrant { requestId: string }
const digestPattern = /^sha256:[a-f0-9]{64}$/;
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && Buffer.byteLength(value, "utf8") <= 500;
export function hostedArtifactPath(accountId: string, digest: string): string {
 if (!digestPattern.test(digest)) throw new Error("Invalid artifact digest");
 return `hostedAccounts/${hostedAccountKey(accountId)}/artifacts/${digest.slice(7)}`;
}
function tupleKey(values: string[]): string { return createHash("sha256").update(JSON.stringify(values)).digest("hex"); }
export function hostedArtifactProductionGrantPath(accountId: string, digest: string, productionId: string): string {
 if (!text(productionId)) throw new Error("Invalid artifact production");
 return `${hostedArtifactPath(accountId, digest)}/productionGrants/${tupleKey([productionId])}`;
}
export function hostedArtifactSourceGrantPath(accountId: string, digest: string, source: Pick<ArtifactSource, "productionId" | "unitId" | "operation">): string {
 if (!text(source.productionId) || !text(source.unitId) || !text(source.operation)) throw new Error("Invalid artifact source");
 return `${hostedArtifactPath(accountId, digest)}/sourceGrants/${tupleKey([source.productionId, source.unitId, source.operation])}`;
}
export function hostedArtifactLayerGrantPath(accountId: string, digest: string, layer: StudioLayer): string {
 if (!studioLayerSchema.safeParse(layer).success) throw new Error("Invalid artifact layer");
 return `${hostedArtifactPath(accountId, digest)}/layerGrants/${tupleKey([layer.kind, layer.projectId])}`;
}
export function hostedArtifactLayerSourceGrantPath(accountId: string, digest: string, layer: StudioLayer, requestId: string): string {
 if (!studioLayerSchema.safeParse(layer).success || !text(requestId)) throw new Error("Invalid artifact layer source");
 return `${hostedArtifactPath(accountId, digest)}/layerSourceGrants/${tupleKey([layer.kind, layer.projectId, requestId])}`;
}
export async function hasArtifactLayerGrant(tx: Pick<StateTransaction, "get">, accountId: string, digest: string, layer: StudioLayer): Promise<boolean> {
 const grant = await tx.get<ArtifactLayerGrant>(hostedArtifactLayerGrantPath(accountId, digest, layer));
 return !!grant && grant.digest === digest && grant.layer?.kind === layer.kind && grant.layer.projectId === layer.projectId;
}
export async function hasArtifactProductionGrant(tx: Pick<StateTransaction, "get">, accountId: string, digest: string, productionId: string): Promise<boolean> {
 const grant = await tx.get<ArtifactProductionGrant>(hostedArtifactProductionGrantPath(accountId, digest, productionId));
 return !!grant && grant.digest === digest && grant.productionId === productionId;
}
export async function hasArtifactSourceGrant(tx: StateTransaction, accountId: string, digest: string, source: Pick<ArtifactSource, "productionId" | "unitId" | "operation">): Promise<boolean> {
 const grant = await tx.get<ArtifactSourceGrant>(hostedArtifactSourceGrantPath(accountId, digest, source));
 return !!grant && grant.digest === digest && grant.productionId === source.productionId && grant.unitId === source.unitId && grant.operation === source.operation;
}
