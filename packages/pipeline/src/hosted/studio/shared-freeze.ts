import { validateReviewDecision, type StudioReviewDecision } from "../../../../core/src/studio/review.ts";
import { validateSharedFreeze, type StudioSharedFreeze } from "../../../../core/src/studio/shared-freeze.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hostedProductionPath, StateConflict, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson, StateValueIntegrityError } from "../state-values.ts";
import { loadStudioArtifacts } from "./artifact-store.ts";
import { studioReviewDecisionPath, studioReviewHeadPath, studioSubjectKey, type StudioArtifactIndex } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { effectiveStudioArtifacts, loadStudioLayers, type StudioLayerSnapshot } from "./effective.ts";
import { sharedLayerTypes, studioLayerArtifactIndexPath as sharedLayerIndexPath, studioLayerArtifactPointerPath as sharedLayerPointerPath, type StudioLayer } from "./scope-store.ts";
import { STUDIO_REVIEW_HEAD_FORMAT } from "./kind.ts";
import { readStudioReviewVersion, type StudioReviewHead } from "./review.ts";
import { studioScopesPath } from "./scopes.ts";

export interface StudioSharedFreezePrepared {
  readonly address: StudioAddress;
  readonly layers: StudioSharedFreeze["layers"];
  readonly scopes: unknown | null;
  readonly indexes: readonly { readonly path: string; readonly value: StudioArtifactIndex | null }[];
}

export function studioSharedFreezePath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioSharedFreeze/current`;
}

/** Reads every current source and the indexes that fence additions as well as changed pointers. */
export async function prepareStudioSharedFreeze(db: StateDatabase, address: StudioAddress): Promise<StudioSharedFreezePrepared> {
  const scopePath = studioScopesPath(address.accountId);
  const scopes = await db.get<unknown>(scopePath);
  const layers = await loadStudioLayers(db, address);
  const own = await loadStudioArtifacts(db, address);
  effectiveStudioArtifacts(own, layers);
  const sources: StudioLayerSnapshot[] = [...layers.shared];
  if (layers.series !== null) {
    const layer: StudioLayer = { kind: "series", seriesId: layers.series.seriesId };
    sources.push(...layers.seriesState.map((snapshot) => ({ ...snapshot, layer })));
  }
  const layerKinds: { layer: StudioLayer; kind: "client" | "series" | "campaign" }[] = [];
  if (layers.client !== null) layerKinds.push({ layer: { kind: "client", clientId: layers.client.clientId }, kind: "client" });
  if (layers.series !== null) layerKinds.push({ layer: { kind: "series", seriesId: layers.series.seriesId }, kind: layers.series.kind });
  const indexes: { path: string; value: StudioArtifactIndex | null }[] = [];
  for (const item of layerKinds) {
    for (const type of sharedLayerTypes(item.kind)) {
      const path = sharedLayerIndexPath(address.accountId, item.layer, type);
      const value = await db.get<StudioArtifactIndex>(path);
      const expected = sources.filter((source) => source.type === type && JSON.stringify(source.layer) === JSON.stringify(item.layer));
      const entries = value?.entries ?? {};
      if (Object.keys(entries).length !== expected.length || expected.some((source) => entries[source.artifactId]?.revision !== source.revision || entries[source.artifactId]?.digest !== source.digest)) {
        throw new StateConflict("shared artifacts moved while preparing the freeze");
      }
      indexes.push({ path, value });
    }
  }
  if (canonicalStateJson(await db.get<unknown>(scopePath)) !== canonicalStateJson(scopes)) throw new StateConflict("placement moved while preparing the freeze");
  const frozen = sources.map(({ layer, artifactId, type, revision, digest }) => ({ layer, artifactId, type, revision, digest }));
  frozen.sort((a, b) => {
    const aId = a.layer.kind === "client" ? a.layer.clientId : a.layer.seriesId;
    const bId = b.layer.kind === "client" ? b.layer.clientId : b.layer.seriesId;
    return a.layer.kind < b.layer.kind ? -1 : a.layer.kind > b.layer.kind ? 1 : aId < bId ? -1 : aId > bId ? 1 : a.artifactId < b.artifactId ? -1 : a.artifactId > b.artifactId ? 1 : 0;
  });
  return { address, layers: frozen, scopes, indexes };
}

/** Called before any writes in the release decision transaction. A changed source refuses the entire decision. */
export async function writeStudioSharedFreeze(tx: StateTransaction, prepared: StudioSharedFreezePrepared, decisionId: string, at: string): Promise<void> {
  const candidate = { schemaVersion: 1, productionId: prepared.address.productionId, decisionId, frozenAt: at, layers: prepared.layers };
  const checked = validateSharedFreeze(candidate);
  if (!checked.valid) throw new StateValueIntegrityError(`invalid shared freeze: ${JSON.stringify(checked.failures)}`);
  const scopes = await tx.get<unknown>(studioScopesPath(prepared.address.accountId));
  if (canonicalStateJson(scopes) !== canonicalStateJson(prepared.scopes)) throw new StateConflict("placement moved before the release");
  for (const index of prepared.indexes) {
    const current = await tx.get<StudioArtifactIndex>(index.path);
    if (canonicalStateJson(current) !== canonicalStateJson(index.value)) throw new StateConflict("shared artifact index moved before the release");
  }
  for (const item of prepared.layers) {
    const pointer = await tx.get<StudioPointer>(sharedLayerPointerPath(prepared.address.accountId, item.layer, item.artifactId));
    if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== item.artifactId || pointer.type !== item.type || pointer.revision !== item.revision || pointer.digest !== item.digest) {
      throw new StateConflict("shared artifact moved before the release");
    }
  }
  tx.set(studioSharedFreezePath(prepared.address), checked.value);
}

/** A freeze is current only while its approval remains the latest decision of the current package review. */
export async function readCurrentStudioSharedFreeze(db: StateDatabase, address: StudioAddress): Promise<StudioSharedFreeze | null> {
  return db.transaction(async (reader) => {
    const stored = await reader.get<unknown>(studioSharedFreezePath(address));
    if (stored === null) return null;
    const checked = validateSharedFreeze(stored);
    if (!checked.valid || checked.value.productionId !== address.productionId) throw new StateValueIntegrityError("invalid shared freeze");
    const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
    if (head === null) return null;
    if (head.format !== STUDIO_REVIEW_HEAD_FORMAT || head.productionId !== address.productionId) throw new StateValueIntegrityError("invalid studio review head");
    const versionNumber = head.current[studioSubjectKey("package", { kind: "production" })];
    if (versionNumber === undefined) return null;
    const version = await readStudioReviewVersion(reader, address, versionNumber);
    if (version === null) return null;
    if (version.version.version !== versionNumber || version.version.productionId !== address.productionId || version.version.stage !== "package" || version.version.subject.kind !== "production" || version.state.version !== versionNumber) throw new StateValueIntegrityError("invalid current package review");
    let latest: StudioReviewDecision | null = null;
    for (const id of version.state.decisionIds) {
      const raw = await reader.get<unknown>(studioReviewDecisionPath(address.accountId, address.productionId, id));
      if (raw === null) throw new StateValueIntegrityError("package review decision is missing");
      const decision = validateReviewDecision(raw);
      if (!decision.valid || decision.value.id !== id || decision.value.version !== versionNumber || decision.value.stage !== "package" || decision.value.subject.kind !== "production") throw new StateValueIntegrityError("invalid package review decision");
      if (latest === null || decision.value.committedSequence > latest.committedSequence) latest = decision.value;
    }
    return latest?.id === checked.value.decisionId && latest.decision === "approve" ? checked.value : null;
  });
}
