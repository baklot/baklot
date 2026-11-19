import type { ArtifactType } from "../../../../core/src/studio/common.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { studioProjectChain, type StudioProjectKind, type StudioProjectNode } from "../../../../core/src/studio/projects.ts";
import type { StudioAssetVersionRef } from "../../../../core/src/studio/asset-ref.ts";
import type { StudioSharedFreeze } from "../../../../core/src/studio/shared-freeze.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import type { Json, StateDatabase } from "../production-state.ts";
import { loadJsonValueByDigest, StateValueIntegrityError } from "../state-values.ts";
import { loadStudioArtifacts, readStudioArtifact, STUDIO_REMOVED_DIGEST, studioPointerRemoved, type StudioFailure } from "./artifact-store.ts";
import { studioDigest, type StudioArtifactIndex, type StudioArtifactSnapshot, type StudioEffectiveSource } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "./kind.ts";
import { readStudioProjects, studioNearestSeries, studioPlacementOf, type StudioPlacementEntry } from "./projects.ts";
import { sharedLayerTypes, studioLayerArtifactIndexPath as sharedLayerIndexPath, studioLayerArtifactPointerPath as sharedLayerPointerPath, studioLayerArtifactRevisionPath, studioLayerStateScope as sharedLayerScope, type StudioLayer, type StudioWriteLayer } from "./scope-store.ts";
import { readCurrentStudioSharedFreeze } from "./shared-freeze.ts";

export type { StudioLayer, StudioWriteLayer } from "./scope-store.ts";
export type { StudioEffectiveSource } from "./contract.ts";
export interface StudioLayerSnapshot extends StudioArtifactSnapshot { readonly layer: StudioLayer }
export interface StudioLayers {
  readonly placement: StudioPlacementEntry | null;
  readonly chain: readonly StudioProjectNode[];
  readonly series: { readonly seriesId: string; readonly kind: "series"; readonly title: string } | null;
  readonly freeze: StudioSharedFreeze | null;
  readonly shared: readonly StudioLayerSnapshot[];
  readonly seriesState: readonly StudioArtifactSnapshot[];
}
export type StudioLayerOverride = { readonly writes: readonly (
  | { readonly layer: StudioWriteLayer; readonly artifactId: string; readonly type: ArtifactType; readonly content: Json; readonly remove?: never }
  | { readonly layer: { readonly kind: "production"; readonly productionId: string }; readonly artifactId: string; readonly type: ArtifactType; readonly remove: true; readonly content?: never }
)[] };
export type StudioLayerTitles = ReadonlyMap<string, string>;

function sameLayer(a: StudioWriteLayer, b: StudioWriteLayer): boolean {
  if (a.kind === "project" && b.kind === "project") return a.projectId === b.projectId;
  return a.kind === "production" && b.kind === "production" && a.productionId === b.productionId;
}
function object(value: Json | null): value is { [key: string]: Json } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function loadLayer(db: StateDatabase, accountId: string, layer: StudioLayer, kind: StudioProjectKind, freeze: StudioSharedFreeze | null, includeSeriesState: boolean): Promise<StudioLayerSnapshot[]> {
  const snapshots: StudioLayerSnapshot[] = [];
  for (const type of sharedLayerTypes(kind).filter((type) => type !== "series-state" || includeSeriesState)) {
    const index = await db.get<StudioArtifactIndex>(sharedLayerIndexPath(accountId, layer, type));
    if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type || typeof index.entries !== "object" || index.entries === null || Array.isArray(index.entries))) {
      throw new StateValueIntegrityError("invalid shared artifact index");
    }
    const frozen = freeze?.layers.filter((entry) => sameLayer(entry.layer, layer) && entry.type === type);
    const ids = frozen === undefined ? Object.keys(index?.entries ?? {}).sort() : frozen.map((entry) => entry.artifactId);
    for (const artifactId of ids) {
      const entry = index?.entries[artifactId];
      const fixed = frozen?.find((item) => item.artifactId === artifactId);
      if (entry === undefined) throw new StateValueIntegrityError("shared artifact index entry missing");
      const pointerPath = sharedLayerPointerPath(accountId, layer, artifactId);
      const pointer = await db.get<StudioPointer>(pointerPath);
      if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId || pointer.type !== type || pointer.revision !== entry.revision || pointer.digest !== entry.digest) {
        throw new StateValueIntegrityError("shared artifact index is out of step with its pointer");
      }
      const revision = fixed?.revision ?? entry.revision;
      if (revision > pointer.revision) throw new StateValueIntegrityError("frozen revision is newer than its pointer");
      const record = await db.get<StudioRevision>(studioLayerArtifactRevisionPath(accountId, layer, artifactId, revision));
      if (record === null || !validateStudioRevision(record).valid || record.artifactId !== artifactId || record.type !== type || record.revision !== revision || record.digest !== (fixed?.digest ?? entry.digest)) {
        throw new StateValueIntegrityError("shared artifact revision is missing or mismatched");
      }
      const content = await loadJsonValueByDigest(db, sharedLayerScope(accountId, layer), "studio-document", record.digest);
      snapshots.push({ layer, artifactId, type, revision, digest: record.digest, content, inputDigest: record.inputDigest ?? null });
    }
  }
  return snapshots;
}

function overrideShared(shared: readonly StudioLayerSnapshot[], layers: StudioLayers, override?: StudioLayerOverride): StudioLayerSnapshot[] {
  const result = [...shared];
  if (override === undefined || layers.freeze !== null) return result;
  const seen = new Set<string>();
  for (const write of override.writes) {
    if (write.remove === true || write.layer.kind === "production") continue;
    const projectId = write.layer.projectId;
    const project = layers.chain.find((item) => item.projectId === projectId);
    if (project === undefined || !sharedLayerTypes(project.kind).includes(write.type) || (write.type === "series-state" && layers.series?.seriesId !== project.projectId) || write.artifactId.split("/", 1)[0] !== write.type) throw new StateValueIntegrityError("override names a layer or artifact the production does not inherit");
    const identity = JSON.stringify([write.layer.kind, projectId, write.artifactId]);
    if (seen.has(identity)) throw new StateValueIntegrityError("duplicate layer override");
    seen.add(identity);
    const index = result.findIndex((item) => sameLayer(item.layer, write.layer) && item.artifactId === write.artifactId);
    const before = index < 0 ? undefined : result[index];
    if (before !== undefined && before.type !== write.type) throw new StateValueIntegrityError("override changes artifact type");
    const digest = studioDigest(write.content);
    if (before?.digest === digest) continue;
    const next: StudioLayerSnapshot = { layer: write.layer, artifactId: write.artifactId, type: write.type, revision: (before?.revision ?? 0) + 1, digest, content: write.content, inputDigest: before?.inputDigest ?? null };
    if (index < 0) result.push(next); else result[index] = next;
  }
  result.sort((a, b) => layers.chain.findIndex((item) => item.projectId === a.layer.projectId) - layers.chain.findIndex((item) => item.projectId === b.layer.projectId) || a.artifactId.localeCompare(b.artifactId));
  return result;
}

/** Unplaced productions retain their own documents until the scope migration places them. */
export async function loadStudioLayers(db: StateDatabase, address: StudioAddress, override?: StudioLayerOverride): Promise<StudioLayers> {
  const projects = await readStudioProjects(db, address.accountId);
  const placement = studioPlacementOf(projects, address.productionId);
  if (placement === null) return { placement: null, chain: [], series: null, freeze: null, shared: [], seriesState: [] };
  const chain = studioProjectChain(projects, placement.projectId);
  const nearestSeries = studioNearestSeries(chain);
  const series = nearestSeries === null ? null : { seriesId: nearestSeries.projectId, kind: "series" as const, title: nearestSeries.title };
  const freeze = await readCurrentStudioSharedFreeze(db, address);
  if (freeze !== null) {
    for (const entry of freeze.layers) {
      const project = chain.find((node) => node.projectId === entry.layer.projectId);
      const allowed = project !== undefined && sharedLayerTypes(project.kind).includes(entry.type) && (entry.type !== "series-state" || project.projectId === series?.seriesId);
      if (!allowed) throw new StateValueIntegrityError("freeze names a layer or type the production does not inherit");
    }
  }
  const inherited: StudioLayerSnapshot[] = [];
  for (const project of chain) {
    inherited.push(...await loadLayer(db, address.accountId, { kind: "project", projectId: project.projectId }, project.kind, freeze, project.projectId === series?.seriesId));
  }
  const base: StudioLayers = { placement, chain, series, freeze, shared: inherited.filter((item) => item.type !== "series-state"), seriesState: inherited.filter((item) => item.type === "series-state") };
  const overridden = overrideShared(inherited, base, override);
  return { ...base, shared: overridden.filter((item) => item.type !== "series-state"), seriesState: overridden.filter((item) => item.type === "series-state") };
}

function entriesOf(content: Json | null, collection: string, key: string): { readonly key: string; readonly value: Json }[] {
  const field = collection.slice(1);
  if (!object(content) || !Array.isArray(content[field])) throw new StateValueIntegrityError("shared document has no collection");
  return (content[field] as Json[]).map((value) => {
    if (!object(value) || typeof value[key] !== "string" || value[key] === "") throw new StateValueIntegrityError("shared document has an invalid key");
    return { key: value[key] as string, value };
  });
}
function overrideOwn(own: readonly StudioArtifactSnapshot[], productionId: string | null, override?: StudioLayerOverride): StudioArtifactSnapshot[] {
  const result = [...own];
  if (override === undefined) return result;
  const seen = new Set<string>();
  for (const write of override.writes) {
    if (write.layer.kind !== "production") continue;
    if (productionId !== null && write.layer.productionId !== productionId) throw new StateValueIntegrityError("override names another production");
    if (seen.has(write.artifactId)) throw new StateValueIntegrityError("duplicate production override");
    seen.add(write.artifactId);
    if (write.artifactId.split("/", 1)[0] !== write.type) throw new StateValueIntegrityError("override changes artifact type");
    const index = result.findIndex((item) => item.artifactId === write.artifactId);
    const before = index < 0 ? undefined : result[index];
    if (before !== undefined && before.type !== write.type) throw new StateValueIntegrityError("override changes artifact type");
    if (write.remove === true) {
      if (before === undefined || sharedAssetDefinitionOf(write.type)?.merge !== "one_layer" || !studioPointerRemoved({ type: write.type, digest: STUDIO_REMOVED_DIGEST })) throw new StateValueIntegrityError("invalid production removal override");
      result.splice(index, 1);
      continue;
    }
    const next: StudioArtifactSnapshot = { artifactId: write.artifactId, type: write.type, revision: (before?.revision ?? 0) + 1, digest: studioDigest(write.content), content: write.content, inputDigest: before?.inputDigest ?? null };
    if (index < 0) result.push(next); else result[index] = next;
  }
  return result;
}

export function effectiveStudioArtifacts(own: readonly StudioArtifactSnapshot[], layers: StudioLayers, override?: StudioLayerOverride): { readonly artifacts: StudioArtifactSnapshot[]; readonly sources: ReadonlyMap<string, readonly StudioEffectiveSource[]> } {
  const productionId = layers.placement?.productionId ?? null;
  const ownArtifacts = overrideOwn(own, productionId, override);
  const sources = new Map<string, readonly StudioEffectiveSource[]>();
  if (layers.placement === null) return { artifacts: ownArtifacts, sources };
  const sharedOverride = override === undefined ? undefined : { writes: override.writes.filter((write) => write.type !== "series-state") };
  const shared = overrideShared(layers.shared, layers, sharedOverride);
  const keysByType = new Map<ArtifactType, Set<string>>();
  const singletons = new Set<string>();
  for (const snapshot of [...shared, ...ownArtifacts]) {
    const definition = sharedAssetDefinitionOf(snapshot.type);
    if (definition === undefined) continue;
    if (definition.merge === "keyed_union") {
      if (definition.collection === undefined || definition.key === undefined) throw new StateValueIntegrityError("shared registry has no collection or key");
      const seen = keysByType.get(snapshot.type) ?? new Set<string>();
      for (const entry of entriesOf(snapshot.content, definition.collection, definition.key)) {
        if (seen.has(entry.key)) throw new StateValueIntegrityError(`shared key ${entry.key} is held at more than one layer`);
        seen.add(entry.key);
      }
      keysByType.set(snapshot.type, seen);
    } else {
      const key = snapshot.type === "product" || snapshot.type === "ident" ? `${snapshot.type}/${snapshot.artifactId}` : snapshot.type;
      if (singletons.has(key)) throw new StateValueIntegrityError("shared artifact is held at more than one layer");
      singletons.add(key);
    }
  }
  const groups = new Map<string, { snapshot: StudioArtifactSnapshot; layer: StudioWriteLayer }[]>();
  for (const snapshot of shared) {
    const id = sharedAssetDefinitionOf(snapshot.type)?.merge === "keyed_union" ? snapshot.type : snapshot.artifactId;
    const list = groups.get(id) ?? [];
    list.push({ snapshot, layer: snapshot.layer });
    groups.set(id, list);
  }
  const untouched: StudioArtifactSnapshot[] = [];
  for (const snapshot of ownArtifacts) {
    if (sharedAssetDefinitionOf(snapshot.type) === undefined) { untouched.push(snapshot); continue; }
    const id = sharedAssetDefinitionOf(snapshot.type)?.merge === "keyed_union" ? snapshot.type : snapshot.artifactId;
    const list = groups.get(id) ?? [];
    list.push({ snapshot, layer: { kind: "production", productionId: layers.placement.productionId } });
    groups.set(id, list);
  }
  for (const [artifactId, holders] of groups) {
    const first = holders[0]!;
    const def = sharedAssetDefinitionOf(first.snapshot.type);
    if (def === undefined || holders.some((holder) => holder.snapshot.type !== first.snapshot.type)) throw new StateValueIntegrityError("shared artifact id has conflicting types");
    if (def.merge === "one_layer" && holders.length !== 1) throw new StateValueIntegrityError("shared artifact is held at more than one layer");
    const last = holders[holders.length - 1]!;
    if (!object(last.snapshot.content)) throw new StateValueIntegrityError("shared artifact is not a document");
    const content: { [key: string]: Json } = { ...last.snapshot.content };
    const sourceRows: StudioEffectiveSource[] = [];
    if (def.merge === "keyed_union") {
      if (def.collection === undefined || def.key === undefined) throw new StateValueIntegrityError("shared registry has no collection or key");
      const seen = new Set<string>();
      const entries: { readonly key: string; readonly value: Json }[] = [];
      for (const holder of holders) {
        const values = entriesOf(holder.snapshot.content, def.collection, def.key);
        for (const entry of values) {
          if (seen.has(entry.key)) throw new StateValueIntegrityError(`shared key ${entry.key} is held at more than one layer`);
          seen.add(entry.key);
          entries.push(entry);
        }
        const domains = def.assets === "domain" ? [...new Set(values.map(({ value }) => {
          if (!object(value) || typeof value.domain !== "string" || def.domains === undefined || !Object.hasOwn(def.domains, value.domain)) throw new StateValueIntegrityError("shared entry has an invalid asset domain");
          return value.domain;
        }))].sort() : undefined;
        sourceRows.push({ layer: holder.layer, artifactId: holder.snapshot.artifactId, revision: holder.snapshot.revision, digest: holder.snapshot.digest, keys: values.map((item) => item.key).sort(), ...(domains === undefined ? {} : { domains }) });
      }
      entries.sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
      content[def.collection.slice(1)] = entries.map((entry) => entry.value);
    } else {
      sourceRows.push({ layer: first.layer, artifactId, revision: first.snapshot.revision, digest: first.snapshot.digest, keys: "whole" });
    }
    if (first.snapshot.type === "canon" || first.snapshot.type === "references" || first.snapshot.type === "direction-book" || first.snapshot.type === "product") content.scope = "production";
    if (first.snapshot.type === "references") delete content.seriesId;
    const ownHolder = holders.find((holder) => holder.layer.kind === "production");
    untouched.push({ artifactId, type: first.snapshot.type, revision: last.snapshot.revision, digest: studioDigest(content), content, inputDigest: ownHolder?.snapshot.inputDigest ?? null });
    sources.set(artifactId, sourceRows);
  }
  return { artifacts: untouched, sources };
}

/** Exact owned versions, never inferred from matching content digests. */
export function studioAssetVersionRefs(source: StudioEffectiveSource, type: ArtifactType): readonly StudioAssetVersionRef[] {
  if (source.layer.kind !== "project" || !Number.isSafeInteger(source.revision) || source.revision < 1) return [];
  if (type === "series-state") {
    return source.artifactId === "series-state" && source.keys !== "whole" && source.keys.includes("intro")
      ? [{ projectId: source.layer.projectId, type: "series-state", key: "intro", version: source.revision }]
      : [];
  }
  const definition = sharedAssetDefinitionOf(type);
  if (definition === undefined) return [];
  let keys: readonly string[];
  if (definition.assets === "entry") {
    if (source.artifactId !== type || source.keys === "whole") return [];
    keys = source.keys;
  } else if (definition.assets === "domain") {
    if (source.artifactId !== type || source.keys === "whole" || source.domains === undefined) return [];
    keys = source.domains.filter((domain) => definition.domains !== undefined && Object.hasOwn(definition.domains, domain));
  } else if (type === "product" || type === "ident") {
    const prefix = `${type}/`;
    if (!source.artifactId.startsWith(prefix) || source.artifactId.length === prefix.length || source.keys !== "whole") return [];
    keys = [source.artifactId.slice(prefix.length)];
  } else {
    if (source.artifactId !== type) return [];
    keys = [type];
  }
  const projectId = source.layer.projectId;
  return [...new Set(keys)].sort().map((key) => ({ projectId, type: type as StudioAssetVersionRef["type"], key, version: source.revision }));
}

/** Names the inherited entries that would conflict with a write. Enforcement belongs to the layer store. */
export function studioLayerConflicts(type: ArtifactType, content: Json, at: StudioWriteLayer, others: readonly StudioLayerSnapshot[], titles: StudioLayerTitles): StudioFailure[] {
  const def = sharedAssetDefinitionOf(type);
  if (def === undefined) return [];
  const failures: StudioFailure[] = [];
  const conflicts = others.filter((item) => item.type === type && !sameLayer(at, item.layer));
  const title = (layer: StudioLayer) => titles.get(layer.projectId) ?? layer.projectId;
  if (def.merge === "keyed_union" && def.collection !== undefined && def.key !== undefined) {
    const values = entriesOf(content, def.collection, def.key);
    for (const other of conflicts) {
      const keys = new Set(entriesOf(other.content, def.collection, def.key).map((entry) => entry.key));
      for (const entry of values) {
        if (!keys.has(entry.key)) continue;
        const name = type === "cast" && object(entry.value) && typeof entry.value.name === "string" ? entry.value.name : entry.key;
        failures.push({ field: `${def.collection}/${entry.key}`, reason: `${name} is set by ${title(other.layer)}. Change it there.` });
      }
    }
  } else {
    for (const other of conflicts) {
      if ((type === "product" || type === "ident") && object(content) && other.artifactId !== `${type}/${String(content.id)}`) continue;
      const name = (type === "product" || type === "ident") && object(content) && typeof content.name === "string" ? content.name : (def.name ?? type);
      failures.push({ field: "artifact", reason: `${name} is set by ${title(other.layer)}. Change it there.` });
    }
  }
  return failures;
}

export async function readStudioEffectiveDocument(db: StateDatabase, address: StudioAddress, artifactId: string): Promise<{ readonly content: Json; readonly digest: string; readonly revision: number; readonly sources: readonly StudioEffectiveSource[] } | null> {
  const own = await readStudioArtifact(db, { ...address, artifactId });
  const layers = await loadStudioLayers(db, address);
  const inherited = layers.shared.find((item) => item.artifactId === artifactId);
  const canonicalType = sharedAssetDefinitionOf(artifactId as ArtifactType) === undefined ? null : artifactId as ArtifactType;
  const type = own?.revision.type ?? inherited?.type ?? canonicalType;
  if (own === null && inherited === undefined && canonicalType === null) return null;
  const definition = type === null ? undefined : sharedAssetDefinitionOf(type);
  const snapshots: StudioArtifactSnapshot[] = definition !== undefined && type !== null
    ? await loadStudioArtifacts(db, address, [type])
    : own === null ? [] : [{ artifactId, type: own.revision.type, revision: own.revision.revision, digest: own.revision.digest, content: own.content, inputDigest: own.revision.inputDigest ?? null }];
  const effective = effectiveStudioArtifacts(snapshots, layers);
  const effectiveId = layers.placement !== null && definition?.merge === "keyed_union" && type !== null ? type : artifactId;
  const found = effective.artifacts.find((artifact) => artifact.artifactId === effectiveId);
  if (found === undefined || found.content === null) return null;
  return { content: found.content, digest: found.digest, revision: found.revision, sources: effective.sources.get(effectiveId) ?? [{ layer: { kind: "production", productionId: address.productionId }, artifactId: found.artifactId, revision: found.revision, digest: found.digest, keys: "whole" }] };
}
