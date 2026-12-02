import type { ArtifactRef, ArtifactType, ChangeOrigin, Principal } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { validateSeriesState } from "../../../../core/src/studio/documents/series-state.ts";
import { studioProjectChain, studioProjectSubtree, type StudioProjectKind, type StudioProjectNode, type StudioProjects } from "../../../../core/src/studio/projects.ts";
import { sharedAssetDefinitionOf, STUDIO_SHARED_ASSETS } from "../../../../core/src/studio/shared-assets.ts";
import type { StudioAssetRef } from "../../../../core/src/studio/asset-ref.ts";
import type { StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision, type StudioRevisionCopySource } from "../../../../core/src/studio/revision.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson, loadJsonValueByDigest, publishJsonValue, stateScopePath, studioProjectStateScope, StateValueIntegrityError, verifyPublishedJsonValueByDigest, type StateScope } from "../state-values.ts";
import { assertStudioAssetGenerationSlotFree } from "./asset-generation-slot.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, sealStudioArtifactRevision, STUDIO_REMOVED_DIGEST, studioPointerRemoved, studioWriteMedium, StudioArtifactConflict, StudioArtifactRefused, writePreparedStudioArtifactRevisions, type StudioArtifactRead, type StudioFailure, type StudioPreparedArtifactRevision, type StudioPreparedArtifactWrite } from "./artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioDigest, type StudioArtifactIndex, type StudioArtifactSnapshot } from "./contract.ts";
import { matchStudioArtifactId } from "./graph.ts";
import { isImportedState } from "./imported-kind.ts";
import { isStudioState, STUDIO_ARTIFACT_INDEX_FORMAT } from "./kind.ts";
import { calculateStudioPlacement, checkedStudioProjects, legacyStudioScopesPath, studioNearestSeries, studioPlacementOf, studioProjectUsers, studioProjectsPath, StudioProjectUnplaced, type StudioPlacementEntry } from "./projects.ts";
import { prepareStudioSharedWriteAuthorization } from "./shared-proposal-write.ts";
import { STUDIO_STARTER } from "./starter.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";
import type { StudioAddress } from "./controller-core.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { readCurrentStudioSharedFreeze, studioSharedFreezeHoldsWrites } from "./shared-freeze.ts";
import type { StudioArtifactLineage } from "./audio/lineage-classes.ts";
import { studioRecordingRefsIn } from "./audio/lineage.ts";

export type { StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
export type StudioWriteLayer = StudioLayer | { readonly kind: "production"; readonly productionId: string };
export const SERIES_BIBLE_ID = "series-state";

export type StudioLayerWrite = {
  readonly layer: StudioWriteLayer;
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly baseRevision: number | null;
  readonly content: Json;
  readonly author: Principal;
  readonly origin: ChangeOrigin;
  readonly summary: string;
  readonly lineage: StudioArtifactLineage;
  readonly proposalId?: string;
  readonly inputs?: readonly ArtifactRef[];
  readonly inputDigest?: string;
  readonly remove?: never;
} | {
  readonly layer: { readonly kind: "production"; readonly productionId: string };
  readonly artifactId: string;
  readonly type: ArtifactType;
  readonly baseRevision: number;
  readonly author: Principal;
  readonly lineage: StudioArtifactLineage;
  readonly proposalId: string;
  readonly remove: true;
  readonly content?: never;
};

export function studioLayerStateScope(accountId: string, layer: StudioLayer): StateScope {
  return studioProjectStateScope(accountId, layer.projectId);
}
export function studioLayerRoot(accountId: string, layer: StudioLayer): string {
  return stateScopePath(studioLayerStateScope(accountId, layer));
}
export function studioLayerArtifactPointerPath(accountId: string, layer: StudioLayer, artifactId: string): string {
  return `${studioLayerRoot(accountId, layer)}/studioArtifacts/${Buffer.from(artifactId, "utf8").toString("base64url")}`;
}
export function studioLayerArtifactRevisionPath(accountId: string, layer: StudioLayer, artifactId: string, revision: number): string {
  return `${studioLayerArtifactPointerPath(accountId, layer, artifactId)}/revisions/${String(revision).padStart(20, "0")}`;
}
export function studioLayerArtifactIndexPath(accountId: string, layer: StudioLayer, type: ArtifactType): string {
  return `${studioLayerRoot(accountId, layer)}/studioArtifactIndex/${type}`;
}
export function sharedLayerTypes(kind: StudioProjectKind): ArtifactType[] {
  const types = (Object.keys(STUDIO_SHARED_ASSETS.types) as ArtifactType[]).filter((type) => sharedAssetDefinitionOf(type)?.layers.includes(kind));
  return kind === "series" ? [...types, "series-state"] : types;
}

function refuse(message: string, failures: readonly StudioFailure[] = [{ field: "artifact", reason: message }]): never {
  throw new StudioArtifactRefused(message, failures);
}
function object(value: Json | null): value is { [key: string]: Json } {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function sameLayer(a: StudioWriteLayer, b: StudioWriteLayer): boolean {
  if (a.kind === "project" && b.kind === "project") return a.projectId === b.projectId;
  return a.kind === "production" && b.kind === "production" && a.productionId === b.productionId;
}
function layerIdentity(layer: StudioWriteLayer): string {
  return JSON.stringify([layer.kind, layer.kind === "project" ? layer.projectId : layer.productionId]);
}
function seriesIdOf(artifactId: string): { readonly bible: true } | { readonly bible: false; readonly episodeNumber: number } | null {
  if (artifactId === SERIES_BIBLE_ID) return { bible: true };
  const match = /^series-state\/([1-9][0-9]*)$/.exec(artifactId);
  if (match === null) return null;
  const episodeNumber = Number(match[1]);
  return Number.isSafeInteger(episodeNumber) ? { bible: false, episodeNumber } : null;
}

export async function readStudioLayerArtifact(db: StateDatabase, accountId: string, layer: StudioLayer, artifactId: string, revision?: number): Promise<StudioArtifactRead | null> {
  const pointer = await db.get<StudioPointer>(studioLayerArtifactPointerPath(accountId, layer, artifactId));
  if (pointer === null) return null;
  if (!validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId) throw new StateValueIntegrityError("invalid artifact pointer");
  if (revision === undefined && studioPointerRemoved(pointer)) return null;
  const wanted = revision ?? pointer.revision;
  if (!Number.isSafeInteger(wanted) || wanted < 1 || wanted > pointer.revision) return null;
  const record = await db.get<StudioRevision>(studioLayerArtifactRevisionPath(accountId, layer, artifactId, wanted));
  if (record === null || !validateStudioRevision(record).valid || record.artifactId !== artifactId || record.type !== pointer.type || record.revision !== wanted || (wanted === pointer.revision && record.digest !== pointer.digest)) {
    throw new StateValueIntegrityError("artifact revision record does not match its pointer");
  }
  if (studioPointerRemoved(record)) return null;
  const content = await loadJsonValueByDigest(db, studioLayerStateScope(accountId, layer), "studio-document", record.digest);
  return { pointer, revision: record, content };
}

export async function loadStudioLayerArtifacts(db: StateDatabase, accountId: string, layer: StudioLayer, types: readonly ArtifactType[]): Promise<StudioArtifactSnapshot[]> {
  const snapshots: StudioArtifactSnapshot[] = [];
  for (const type of types) {
    const index = await db.get<StudioArtifactIndex>(studioLayerArtifactIndexPath(accountId, layer, type));
    if (index === null) continue;
    if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type || typeof index.entries !== "object" || index.entries === null || Array.isArray(index.entries)) throw new StateValueIntegrityError("invalid artifact index");
    for (const artifactId of Object.keys(index.entries).sort()) {
      const entry = index.entries[artifactId];
      if (entry === undefined) throw new StateValueIntegrityError("artifact index entry missing");
      const current = await readStudioLayerArtifact(db, accountId, layer, artifactId);
      if (current === null || current.pointer.type !== type || current.pointer.revision !== entry.revision || current.pointer.digest !== entry.digest) throw new StateValueIntegrityError("artifact index is out of step with its pointer");
      snapshots.push({ artifactId, type, revision: entry.revision, digest: entry.digest, content: current.content, inputDigest: current.revision.inputDigest ?? null });
    }
  }
  return snapshots;
}

/** Temporary link used by the existing controller until S4 binds placement and effective layers. */
export async function loadStudioSeriesLink(db: StateDatabase, accountId: string, artifacts: readonly StudioArtifactSnapshot[]): Promise<{ readonly seriesId: string; readonly artifacts: StudioArtifactSnapshot[] } | null> {
  const own = artifacts.find((artifact) => artifact.artifactId === SERIES_BIBLE_ID);
  if (own === undefined || own.content === null) return null;
  const checked = validateSeriesState(own.content);
  if (!checked.valid) throw new StateValueIntegrityError("the production's series-state does not validate");
  if (checked.value.scope !== "episode") return null;
  const seriesId = checked.value.seriesId;
  return { seriesId, artifacts: await loadStudioLayerArtifacts(db, accountId, { kind: "project", projectId: seriesId }, ["series-state"]) };
}



type LayerFence = { readonly path: string; readonly value: unknown };
export interface StudioLayerRefusalsPrepared {
  readonly fences: readonly LayerFence[];
  readonly failures: readonly StudioFailure[];
}

type Peer = { readonly layer: StudioWriteLayer; readonly content: Json; readonly title: string; readonly lower: boolean };
function conflicts(type: ArtifactType, content: Json, other: Json, describe: (name: string) => string): StudioFailure[] {
  const def = sharedAssetDefinitionOf(type);
  if (def === undefined) return [];
  if (def.merge === "one_layer") {
    const name = (type === "product" || type === "ident") && object(content) && typeof content.name === "string" ? content.name : (def.name ?? type);
    return [{ field: "artifact", reason: describe(name) }];
  }
  if (def.collection === undefined || def.key === undefined || !object(content) || !object(other)) throw new StateValueIntegrityError("invalid shared document");
  const field = def.collection.slice(1), key = def.key;
  const values = content[field], otherValues = other[field];
  if (!Array.isArray(values) || !Array.isArray(otherValues)) throw new StateValueIntegrityError("shared document has no collection");
  const keys = new Set(otherValues.map((value) => {
    if (!object(value) || typeof value[key] !== "string") throw new StateValueIntegrityError("shared document has an invalid key");
    return value[key] as string;
  }));
  const result: StudioFailure[] = [];
  for (const value of values) {
    if (!object(value) || typeof value[key] !== "string") throw new StateValueIntegrityError("shared document has an invalid key");
    const id = value[key] as string;
    if (keys.has(id)) {
      const name = type === "cast" && typeof value.name === "string" ? value.name : id;
      result.push({ field: `${def.collection}/${id}`, reason: describe(name) });
    }
  }
  return result;
}

/** Read conflict inputs outside the transaction; all of these records are re-read before committing. */
export async function prepareStudioLayerRefusals(db: StateDatabase, accountId: string, writes: readonly StudioLayerWrite[]): Promise<StudioLayerRefusalsPrepared> {
  return prepareLayerRefusals(db, accountId, writes);
}

async function prepareLayerRefusals(db: StateDatabase, accountId: string, writes: readonly StudioLayerWrite[], prospective?: StudioProjects, fenceTargets = false): Promise<StudioLayerRefusalsPrepared> {
  const relevant = writes.filter((write): write is Extract<StudioLayerWrite, { readonly content: Json }> => write.remove !== true && (write.type === "series-state" || sharedAssetDefinitionOf(write.type) !== undefined));
  if (relevant.length === 0 && !fenceTargets) return { fences: [], failures: [] };
  const scopePath = studioProjectsPath(accountId);
  const raw = await db.get<unknown>(scopePath);
  const projects: StudioProjects = prospective ?? (raw === null ? { schemaVersion: 1, projects: [], placements: [] } : checkedStudioProjects(raw));
  const fences = new Map<string, unknown>([[scopePath, raw]]);
  const failures: StudioFailure[] = [];
  const identities = new Set<string>();
  for (const write of writes) {
    const identity = `${layerIdentity(write.layer)}:${write.artifactId}`;
    if (identities.has(identity)) throw new StateValueIntegrityError("duplicate artifact write");
    identities.add(identity);
  }
  const capture = async (path: string): Promise<unknown> => {
    if (fences.has(path)) return fences.get(path);
    const value = await db.get<unknown>(path);
    fences.set(path, value);
    return value;
  };
  const freezeReader: StateDatabase = {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
      get: async <V>(path: string) => {
        const value = await tx.get<V>(path);
        if (fences.has(path) && canonicalStateJson(fences.get(path)) !== canonicalStateJson(value)) throw new StateConflict("freeze moved while checking layers");
        fences.set(path, value);
        return value;
      },
      create: () => { throw new StateValueIntegrityError("freeze reader cannot write"); },
      set: () => { throw new StateValueIntegrityError("freeze reader cannot write"); },
      delete: () => { throw new StateValueIntegrityError("freeze reader cannot write"); },
    })),
  };
  const targets = new Set(fenceTargets ? writes.flatMap((write) => write.layer.kind === "production" ? [write.layer.productionId] : []) : []);
  for (const productionId of targets) {
    await capture(hostedProductionPath(accountId, productionId));
    if (await studioSharedFreezeHoldsWrites(freezeReader, { accountId, productionId })) {
      failures.push({ field: "artifact", reason: "A released production keeps its existing documents." });
    }
  }
  const peerContents = async (layer: StudioWriteLayer, write: StudioLayerWrite): Promise<Json[]> => {
    const indexPath = layer.kind === "production" ? studioArtifactIndexPath(accountId, layer.productionId, write.type) : studioLayerArtifactIndexPath(accountId, layer, write.type);
    const index = await capture(indexPath) as StudioArtifactIndex | null;
    if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== write.type || typeof index.entries !== "object" || index.entries === null || Array.isArray(index.entries))) throw new StateValueIntegrityError("invalid artifact index");
    const ids = new Set(Object.keys(index?.entries ?? {}));
    for (const item of writes) if (sameLayer(item.layer, layer) && item.type === write.type) ids.add(item.artifactId);
    const values: Json[] = [];
    for (const artifactId of ids) {
      if (sameLayer(write.layer, layer) && artifactId === write.artifactId) continue;
      if ((write.type === "product" || write.type === "ident") && artifactId !== write.artifactId) continue;
      const path = layer.kind === "production" ? studioArtifactPointerPath(accountId, layer.productionId, artifactId) : studioLayerArtifactPointerPath(accountId, layer, artifactId);
      const pointer = await capture(path) as StudioPointer | null;
      if (pointer !== null && (!validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId || pointer.type !== write.type)) throw new StateValueIntegrityError("invalid artifact pointer");
      const entry = index?.entries[artifactId];
      if (pointer === null || studioPointerRemoved(pointer)) {
        if (entry !== undefined) throw new StateValueIntegrityError("artifact index names an absent artifact");
      } else if (!validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId || pointer.type !== write.type || entry === undefined || entry.revision !== pointer.revision || entry.digest !== pointer.digest) {
        throw new StateValueIntegrityError("artifact index is out of step with its pointer");
      }
      const replacement = writes.find((item) => sameLayer(item.layer, layer) && item.artifactId === artifactId);
      if (replacement !== undefined) { if (replacement.remove !== true) values.push(replacement.content); continue; }
      if (pointer === null || studioPointerRemoved(pointer)) continue;
      const read = layer.kind === "production"
        ? await readStudioArtifact(db, { accountId, productionId: layer.productionId, artifactId })
        : await readStudioLayerArtifact(db, accountId, layer, artifactId);
      if (read === null || canonicalStateJson(read.pointer) !== canonicalStateJson(pointer)) throw new StateConflict("artifact moved while checking layers");
      if (read.content === null) throw new StateValueIntegrityError("shared artifact has no content");
      values.push(read.content);
    }
    return values;
  };
  for (const write of relevant) {
    const placement = write.layer.kind === "production" ? studioPlacementOf(projects, write.layer.productionId) : null;
    if (write.layer.kind === "production" && placement === null) throw new StudioProjectUnplaced();
    const projectId = write.layer.kind === "project" ? write.layer.projectId : placement!.projectId;
    let chain: StudioProjectNode[];
    try { chain = studioProjectChain(projects, projectId); }
    catch { refuse("This project does not exist."); }
    const project = chain[chain.length - 1]!;
    const series = studioNearestSeries(chain);
    if (write.type === "series-state") {
      if (write.layer.kind === "project" && project.kind !== "series") {
        failures.push({ field: "artifact", reason: "A series continuity document belongs to a series." });
      }
      if (write.layer.kind === "production" && object(write.content) && write.content.scope === "episode") {
        if (series !== null) await peerContents({ kind: "project", projectId: series.projectId }, write);
        if (series === null || write.content.seriesId !== series.projectId) {
          const reason = series === null ? "This production does not belong to a series." : `This episode belongs to ${series.title}. Its series continuity names that series.`;
          failures.push({ field: "seriesId", reason });
        } else {
          const number = write.content.episodeNumber;
          for (const user of studioProjectUsers(projects, series.projectId)) {
            if (user.productionId === write.layer.productionId) continue;
            const otherSeries = studioNearestSeries(studioProjectChain(projects, user.projectId));
            if (otherSeries === null || otherSeries.projectId !== series.projectId) continue;
            for (const content of await peerContents({ kind: "production", productionId: user.productionId }, write)) {
              if (object(content) && content.scope === "episode" && content.seriesId === series.projectId && content.episodeNumber === number) failures.push({ field: "episodeNumber", reason: `${series.title} already has episode ${number}.` });
            }
          }
        }
      }
      continue;
    }
    const definition = sharedAssetDefinitionOf(write.type)!;
    const kind = write.layer.kind === "production" ? "production" : project.kind;
    if (!definition.layers.includes(kind)) {
      const reason = write.type === "brand" && kind === "production" ? "A brand belongs to a client. Make it in the shared library."
        : write.type === "ident" && kind === "production" ? "An ident belongs to a client or a campaign. Make it in the shared library."
          : `This ${write.type} does not belong to this ${kind}.`;
      failures.push({ field: "artifact", reason });
      continue;
    }
    const expectedScope = write.layer.kind === "production" ? "production" : "project";
    if (object(write.content) && (("scope" in write.content && write.content.scope !== expectedScope) || (write.layer.kind !== "production" && write.type !== "cast" && !("scope" in write.content)))) {
      failures.push({ field: "scope", reason: `This document belongs to the ${expectedScope}, so its scope is ${expectedScope}.` });
      continue;
    }
    const peers: Peer[] = [];
    const addPeer = async (layer: StudioWriteLayer, title: string, lower: boolean): Promise<void> => {
      for (const content of await peerContents(layer, write)) peers.push({ layer, content, title, lower });
    };
    for (const content of await peerContents(write.layer, write)) {
      failures.push(...conflicts(write.type, write.content, content, (name) => `${name} is already set in this layer.`));
    }
    const ancestors = write.layer.kind === "project" ? chain.slice(0, -1) : chain;
    for (const ancestor of ancestors) await addPeer({ kind: "project", projectId: ancestor.projectId }, ancestor.projectId === "own" ? "your own work" : ancestor.title, false);
    if (write.layer.kind === "project") {
      for (const child of studioProjectSubtree(projects, projectId).slice(1)) await addPeer({ kind: "project", projectId: child.projectId }, child.title, true);
      for (const placement of studioProjectUsers(projects, projectId)) {
        const productionPath = hostedProductionPath(accountId, placement.productionId);
        const production = await capture(productionPath) as Production | null;
        if (production === null || (production.status !== "active" && production.status !== "awaiting_review")) continue;
        // Use the same captured freeze reader for both explicit targets and other consumers.
        // Only a current freeze justifies skipping a production: a corrupt release keeps it in peer validation (loadStudioLayers reads its live layers).
        if (await readCurrentStudioSharedFreeze(freezeReader, { accountId, productionId: placement.productionId }) !== null) continue;
        const layer: StudioWriteLayer = { kind: "production", productionId: placement.productionId };
        const contents = (await peerContents(layer, write)).filter((content) => conflicts(write.type, write.content, content, (name) => name).length > 0);
        if (contents.length === 0) continue;
        const titleValue = await capture(studioTitlePath(accountId, placement.productionId));
        if (titleValue === null) throw new StateValueIntegrityError("a production with shared conflicts has no title");
        for (const content of contents) peers.push({ layer, content, title: parseStudioTitle(titleValue), lower: true });
      }
    }
    for (const peer of peers) {
      failures.push(...conflicts(write.type, write.content, peer.content, peer.lower
        ? (name) => `${peer.title} sets ${name} itself. Change it there first.`
        : (name) => `${name} is set by ${peer.title}. Change it there.`));
    }
  }
  return { fences: [...fences].map(([path, value]) => ({ path, value })), failures };
}

export async function assertStudioLayerRefusalsCurrent(tx: StateTransaction, prepared: StudioLayerRefusalsPrepared): Promise<void> {
  for (const fence of prepared.fences) {
    if (canonicalStateJson(await tx.get<unknown>(fence.path)) !== canonicalStateJson(fence.value)) throw new StateConflict("a layer moved while the write was prepared");
  }
  if (prepared.failures.length > 0) refuse("the artifact conflicts with its layers", prepared.failures);
}

function checkSharedWrite(accountId: string, write: Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer }): void {
  if (write.type === "series-state") {
    if (write.layer.kind !== "project") refuse("a series-state belongs to a series");
    if (write.author.kind !== "person" || write.author.accountId !== accountId) refuse("a series-state is written by a person of the series' account");
    const id = seriesIdOf(write.artifactId);
    if (id === null) refuse(`${write.artifactId} is not a series-state id (series-state or series-state/<n>)`);
    const checked = validateSeriesState(write.content);
    if (!checked.valid) refuse("series-state does not match its schema", checked.failures);
    const value = checked.value;
    if (value.seriesId !== write.layer.projectId) refuse(`series-state names series ${value.seriesId}, not ${write.layer.projectId}`);
    if (id.bible) {
      if (value.scope !== "series") refuse(`${write.artifactId} holds an episode state; the series bible belongs at ${SERIES_BIBLE_ID}`);
    } else if (value.scope !== "episode") {
      refuse(`${write.artifactId} holds the series bible; an episode state belongs at series-state/<n>`);
    } else if (value.episodeNumber !== id.episodeNumber) {
      refuse(`${write.artifactId} holds episode ${value.episodeNumber}, not episode ${id.episodeNumber}`);
    }
  } else {
    if (sharedAssetDefinitionOf(write.type) === undefined) refuse(`${write.type} does not belong to a shared layer`);
    if (matchStudioArtifactId(write.type, write.artifactId) === null) refuse(`${write.artifactId} is not a ${write.type} id`);
    if ((write.type === "product" || write.type === "ident") && object(write.content) && write.artifactId !== `${write.type}/${String(write.content.id)}`) refuse(`${write.artifactId} does not name this ${write.type}`);
    const validator = studioDocumentValidator(write.type);
    if (validator === undefined) refuse(`no runtime schema for ${write.type}`);
    const checked = validator(write.content);
    if (!checked.valid) refuse(`${write.type} does not match its schema`, checked.failures);
  }
}

interface PreparedSharedWrite { readonly write: Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer }; readonly digest: string; readonly copiedFrom?: StudioRevisionCopySource }
async function prepareSharedRevision(tx: StateTransaction, accountId: string, prepared: PreparedSharedWrite, createdAt: string): Promise<StudioPreparedArtifactRevision> {
  const { write, digest } = prepared;
  const { layer, artifactId, type, content } = write;
  await assertStudioAssetGenerationSlotFree(tx, accountId, layer, artifactId);
  const pointerPath = studioLayerArtifactPointerPath(accountId, layer, artifactId);
  const indexPath = studioLayerArtifactIndexPath(accountId, layer, type);
  const pointer = await tx.get<StudioPointer>(pointerPath);
  const index = await tx.get<StudioArtifactIndex>(indexPath);
  if (pointer !== null && (!validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId)) throw new StateValueIntegrityError("invalid artifact pointer");
  if (pointer !== null && pointer.type !== type) refuse(`${artifactId} is a ${pointer.type}, not a ${type}`);
  if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type || typeof index.entries !== "object" || index.entries === null || Array.isArray(index.entries))) throw new StateValueIntegrityError("invalid artifact index");
  const currentRevision = pointer?.revision ?? null;
  if (write.baseRevision !== currentRevision) throw new StudioArtifactConflict(`base revision ${write.baseRevision ?? "none"} is not current (${currentRevision ?? "none"})`, pointer);
  const entry = index?.entries[artifactId];
  if (pointer === null ? entry !== undefined : entry === undefined || entry.revision !== pointer.revision || entry.digest !== pointer.digest) throw new StateValueIntegrityError("artifact index is out of step with its pointer");
  await verifyPublishedJsonValueByDigest(tx, studioLayerStateScope(accountId, layer), "studio-document", digest);
  const revision = (currentRevision ?? 0) + 1;
  const candidate: Record<string, unknown> = { artifactId, type, revision, digest, parentRevision: currentRevision, baseDigest: pointer?.digest ?? null, schemaVersion: object(content) ? content.schemaVersion : null, createdAt, author: write.author, origin: write.origin, summary: write.summary };
  if (write.proposalId !== undefined) candidate.proposalId = write.proposalId;
  const sources = write.lineage?.from === "sources" ? write.lineage.refs : [];
  if (prepared.copiedFrom !== undefined && write.origin === "change_request") {
    candidate.inputs = [{ artifactId: prepared.copiedFrom.artifactId, revision: prepared.copiedFrom.revision, digest: prepared.copiedFrom.digest }, ...sources.filter((ref) => ref.artifactId !== prepared.copiedFrom?.artifactId || ref.revision !== prepared.copiedFrom?.revision || ref.digest !== prepared.copiedFrom?.digest)];
  } else if (write.inputs !== undefined || sources.length > 0) candidate.inputs = [...(write.inputs ?? []), ...sources.filter((ref) => !write.inputs?.some((input) => input.artifactId === ref.artifactId && input.revision === ref.revision && input.digest === ref.digest))];
  if (write.inputDigest !== undefined) candidate.inputDigest = write.inputDigest;
  if (prepared.copiedFrom !== undefined) candidate.copiedFrom = prepared.copiedFrom;
  const checked = validateStudioRevision(candidate);
  if (!checked.valid) refuse("revision record is not valid", checked.failures);
  return sealStudioArtifactRevision(tx, { record: checked.value, lineage: write.lineage, revisionPath: studioLayerArtifactRevisionPath(accountId, layer, artifactId, revision), pointerPath, pointer: { schemaVersion: 1, artifactId, type, revision, digest }, previousPointer: pointer, indexPath, previousIndex: index }, studioRecordingRefsIn(content), null, null);
}

/** Publishes first, then checks every fence and writes the whole batch in one transaction. */
export async function writeStudioLayerArtifacts(db: StateDatabase, accountId: string, writes: readonly StudioLayerWrite[], options: { readonly clock?: () => number; readonly within?: (tx: StateTransaction) => Promise<void>; readonly sharedAsset?: StudioAssetRef } = {}): Promise<StudioRevision[]> {
  const authorization = await prepareStudioSharedWriteAuthorization(db, accountId, writes, options.sharedAsset, STUDIO_REMOVED_DIGEST);
  const productionIds = new Set(writes.flatMap((write) => write.layer.kind === "production" ? [write.layer.productionId] : []));
  if (authorization?.copiedFrom !== null && authorization?.copiedFrom !== undefined) productionIds.add(authorization.copiedFrom.productionId);
  const epochs = new Map<string, string | null>();
  for (const productionId of productionIds) epochs.set(productionId, (await assertStudioWorkActive(db, { accountId, productionId })).epoch);
  const guarded: StateDatabase = {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    transaction: (body) => db.transaction(async (tx) => {
      for (const [productionId, epoch] of epochs) await assertStudioWorkActive(tx, { accountId, productionId }, epoch);
      return body(tx);
    }),
  };
  const removals = writes.filter((write): write is Extract<StudioLayerWrite, { readonly remove: true }> => write.remove === true);
  if (removals.length > 0) {
    const raw = await db.get<unknown>(studioProjectsPath(accountId));
    if (raw === null) refuse("a shared removal needs a placed production");
    const projects = checkedStudioProjects(raw);
    for (const removal of removals) {
      if (options.sharedAsset === undefined || typeof removal.proposalId !== "string" || removal.layer.kind !== "production" || Object.hasOwn(removal, "content") || sharedAssetDefinitionOf(removal.type)?.merge !== "one_layer") refuse("only an authorized whole shared document can be removed");
      const placement = studioPlacementOf(projects, removal.layer.productionId);
      if (placement === null) refuse("a shared removal needs a placed production");
      const current = await readStudioArtifact(db, { accountId, productionId: removal.layer.productionId, artifactId: removal.artifactId });
      if (current === null || current.pointer.revision !== removal.baseRevision) throw new StudioArtifactConflict("the document to share moved", current?.pointer ?? null);
      const normalize = (content: Json): Json => object(content) && "scope" in content ? { ...content, scope: "production" } : content;
      const ancestors = new Set(studioProjectChain(projects, placement.projectId).map((project) => project.projectId));
      const destination = writes.find((write) => write.remove !== true && write.type === removal.type && write.artifactId === removal.artifactId && write.layer.kind === "project" && ancestors.has(write.layer.projectId));
      if (destination === undefined || destination.remove === true || current.content === null || canonicalStateJson(normalize(current.content)) !== canonicalStateJson(normalize(destination.content))) refuse("a shared removal needs an identical document at an inherited layer");
    }
  }
  for (const write of writes) {
    if (write.remove !== true && write.layer.kind !== "production") checkSharedWrite(accountId, write as Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer });
  }
  const prepared: ({ readonly kind: "production"; readonly value: StudioPreparedArtifactWrite } | { readonly kind: "shared"; readonly value: PreparedSharedWrite })[] = [];
  for (const write of writes) {
    if (write.remove === true) {
      const scope = { kind: "production" as const, accountId, productionId: write.layer.productionId };
      const published = await publishJsonValue(guarded, scope, "studio-document", null);
      if (published.digest !== STUDIO_REMOVED_DIGEST) throw new StateValueIntegrityError("removed document digest differs");
      prepared.push({
        kind: "production", value: {
          removed: true, digest: published.digest, schemaVersion: null,
          medium: await studioWriteMedium(guarded, { accountId, productionId: write.layer.productionId }, { type: write.type, content: null, lineage: write.lineage }),
          write: {
            accountId, productionId: write.layer.productionId, artifactId: write.artifactId, type: write.type, baseRevision: write.baseRevision,
            content: null, author: write.author, origin: "change_request", proposalId: write.proposalId, summary: "Shared with the project", lineage: write.lineage,
          }
        }
      });
    } else if (write.layer.kind === "production") {
      const { layer, ...rest } = write;
      prepared.push({ kind: "production", value: await prepareStudioArtifactWrite(guarded, { ...rest, accountId, productionId: layer.productionId }) });
    } else {
      const shared = write as Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer };
      const published = await publishJsonValue(guarded, studioLayerStateScope(accountId, shared.layer), "studio-document", shared.content);
      if (published.digest !== studioDigest(shared.content)) throw new StateValueIntegrityError("published digest differs from the content digest");
      const copiedFrom = authorization?.copiedFrom ?? undefined;
      if (copiedFrom !== undefined) {
        if (shared.artifactId !== copiedFrom.artifactId || shared.origin !== "change_request") throw new StateValueIntegrityError("share-up does not match its source");
        const original = await readStudioArtifact(db, { accountId, productionId: copiedFrom.productionId, artifactId: copiedFrom.artifactId, revision: copiedFrom.revision });
        if (original === null || original.pointer.revision !== copiedFrom.revision || original.pointer.digest !== copiedFrom.digest || original.revision.revision !== copiedFrom.revision || original.revision.digest !== copiedFrom.digest) {
          throw new StudioArtifactConflict("the document to share moved", original?.pointer ?? null);
        }
      }
      prepared.push({ kind: "shared", value: { write: shared, digest: published.digest, ...(copiedFrom === undefined ? {} : { copiedFrom }) } });
    }
  }
  const fences = await prepareLayerRefusals(db, accountId, writes, undefined, true);
  const createdAt = new Date((options.clock ?? Date.now)()).toISOString();
  return guarded.transaction(async (tx) => {
    const revisions: StudioPreparedArtifactRevision[] = [];
    for (const item of prepared) revisions.push(item.kind === "production" ? await prepareStudioArtifactRevision(tx, item.value, createdAt, epochs.get(item.value.write.productionId)) : await prepareSharedRevision(tx, accountId, item.value, createdAt));
    await assertStudioLayerRefusalsCurrent(tx, fences);
    const sharedDecision = authorization === null ? null : await authorization.authorize(tx, revisions.map((item) => item.record));
    const extra: { path: string; value: unknown; create: boolean; remove?: true }[] = [];
    if (options.within !== undefined) {
      await options.within({
        get: <T>(path: string) => {
          if (extra.length > 0) throw new Error("Firestore transactions require all reads before writes");
          return tx.get<T>(path);
        },
        create: (path, value) => {
          if (path.includes("/sharedProposalDecisions/")) throw new StateValueIntegrityError("shared proposal decisions are written only by the shared proposal authorizer");
          extra.push({ path, value, create: true });
        },
        set: (path, value) => {
          if (path.includes("/sharedProposalDecisions/")) throw new StateValueIntegrityError("shared proposal decisions are written only by the shared proposal authorizer");
          extra.push({ path, value, create: false });
        },
        delete: () => { throw new StateValueIntegrityError("layer transactions cannot delete records; removals use revisions"); },
      });
    }
    if (sharedDecision !== null) extra.push({ ...sharedDecision, create: true });
    writePreparedStudioArtifactRevisions(tx, revisions, extra);
    return revisions.map((item) => item.record);
  });
}

export type StudioScopeMigrationResult =
  | { readonly kind: "skipped_import" | "already_placed" }
  | { readonly kind: "migrated"; readonly placement: StudioPlacementEntry; readonly createdSeries: boolean; readonly seriesCanonEntries: number | null; readonly productionCanon: { readonly revision: number; readonly entries: number } | null };

/** Moves one legacy production using only persisted inputs and a fixed system identity. */
export async function migrateStudioProductionScopes(db: StateDatabase, address: StudioAddress, options: { readonly clock?: () => number } = {}): Promise<StudioScopeMigrationResult> {
  const observed = new Map<string, string>();
  const reader: StateDatabase = {
    get: async <T>(path: string): Promise<T | null> => {
      const value = await db.get<T>(path);
      const encoded = canonicalStateJson(value);
      const previous = observed.get(path);
      if (previous !== undefined && previous !== encoded) throw new StateConflict("migration inputs moved while reading");
      observed.set(path, encoded);
      return value;
    },
    transaction: db.transaction.bind(db),
    listActions: db.listActions.bind(db),
  };
  const { accountId, productionId } = address;
  if (await reader.get(legacyStudioScopesPath(accountId)) !== null) throw new Error(`STUDIO MIGRATION scopes: account ${accountId} has a scopes document from an earlier build; nothing was written`);
  const production = await reader.get<Production>(hostedProductionPath(accountId, productionId));
  if (production === null) throw new StateConflict("production not found");
  if (isImportedState(production.state)) return { kind: "skipped_import" };
  if (!isStudioState(production.state) || production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is not an active studio production");
  const workFence = await assertStudioWorkActive(db, address);
  const guarded: StateDatabase = {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    transaction: (body) => db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, workFence.epoch);
      return body(tx);
    }),
  };
  const scopePath = studioProjectsPath(accountId);
  const raw = await reader.get<unknown>(scopePath);
  const checked = raw === null ? null : checkedStudioProjects(raw);
  if (checked !== null && studioPlacementOf(checked, productionId) !== null) return { kind: "already_placed" };
  const episode = await readStudioArtifact(reader, { ...address, artifactId: "series-state" });
  let seriesId: string | null = null;
  if (episode?.content !== null && episode?.content !== undefined) {
    const parsed = validateSeriesState(episode.content);
    if (!parsed.valid) throw new StateValueIntegrityError("invalid production series-state");
    if (parsed.value.scope === "episode") seriesId = parsed.value.seriesId;
  }
  const starter = STUDIO_STARTER.series;
  if (seriesId !== null && seriesId !== starter.seriesId && !checked?.projects.some((item) => item.projectId === seriesId)) {
    throw new Error(`STUDIO MIGRATION scopes: series ${seriesId} of ${productionId} has no title; nothing more was written`);
  }
  if (seriesId !== null && checked?.projects.some((item) => item.projectId === seriesId && (item.kind !== "series" || item.parentId !== "own"))) {
    throw new StateValueIntegrityError("the episode does not name a series under own");
  }
  const author = { kind: "system", component: "studio.scope-migration" } as const;
  const seedSeries = seriesId === starter.seriesId ? { seriesId: starter.seriesId, title: starter.title, plannedEpisodes: starter.plannedEpisodes } : undefined;
  const now = (options.clock ?? Date.now)();
  const calculated = calculateStudioPlacement(raw, address, author, { client: { projectId: "own" }, part: seriesId === null ? null : { projectId: seriesId } }, null, { clock: () => now, ...(seedSeries === undefined ? {} : { seedSeries }) });
  const createdSeries = seriesId !== null && !(checked?.projects.some((item) => item.projectId === seriesId) ?? false);
  const ownCanon = await readStudioArtifact(reader, { ...address, artifactId: "canon" });
  const writes: StudioLayerWrite[] = [];
  let seriesCanonEntries: number | null = null;
  let productionCanon: { revision: number; entries: number } | null = null;
  if (seriesId !== null && ownCanon !== null && object(ownCanon.content) && ownCanon.content.scope === "series") {
    const validate = studioDocumentValidator("canon");
    if (validate === undefined || !validate(ownCanon.content).valid || !Array.isArray(ownCanon.content.entries)) throw new StateValueIntegrityError("invalid legacy canon");
    const layer = { kind: "project" as const, projectId: seriesId };
    const destination = await readStudioLayerArtifact(reader, accountId, layer, "canon");
    const sourceEntries = ownCanon.content.entries;
    const destinationEntries = destination === null ? sourceEntries : object(destination.content) && Array.isArray(destination.content.entries) ? destination.content.entries : null;
    if (destinationEntries === null || destination !== null && (!object(destination.content) || destination.content.scope !== "project" || !validate(destination.content).valid)) throw new StateValueIntegrityError("invalid project canon");
    const byKey = new Map(destinationEntries.map((entry) => {
      if (!object(entry) || typeof entry.key !== "string") throw new StateValueIntegrityError("invalid canon entry");
      return [entry.key, entry] as const;
    }));
    const residual: Json[] = [];
    for (const entry of sourceEntries) {
      if (!object(entry) || typeof entry.key !== "string") throw new StateValueIntegrityError("invalid canon entry");
      const inherited = byKey.get(entry.key);
      if (inherited === undefined) residual.push(entry);
      else if (canonicalStateJson(inherited) !== canonicalStateJson(entry)) throw new Error(`STUDIO MIGRATION scopes: ${productionId} canon entry ${entry.key} differs from series ${seriesId}; nothing more was written`);
    }
    const input = { artifactId: "canon", revision: ownCanon.pointer.revision, digest: ownCanon.pointer.digest };
    const inputs = destination === null ? [input] : [input, { artifactId: "canon", revision: destination.pointer.revision, digest: destination.pointer.digest }];
    const inputDigest = studioDigest(inputs as unknown as Json);
    if (destination === null) {
      const content: Json = { ...ownCanon.content, scope: "project" };
      writes.push({ layer, artifactId: "canon", type: "canon", baseRevision: null, content, author, origin: "transform", summary: "Moved legacy canon into its series", inputs, inputDigest, lineage: { from: "sources", refs: inputs } });
      seriesCanonEntries = sourceEntries.length;
    }
    const content: Json = { ...ownCanon.content, scope: "production", entries: residual };
    writes.push({ layer: { kind: "production", productionId }, artifactId: "canon", type: "canon", baseRevision: ownCanon.pointer.revision, content, author, origin: "transform", summary: "Moved inherited canon into its series", inputs, inputDigest, lineage: { from: "sources", refs: inputs } });
    productionCanon = { revision: ownCanon.pointer.revision + 1, entries: residual.length };
  }
  for (const write of writes) {
    if (write.remove === true) throw new StateValueIntegrityError("canon migration cannot remove a document");
    const validator = studioDocumentValidator(write.type);
    if (validator === undefined || !validator(write.content).valid) throw new StateValueIntegrityError("invalid migrated canon");
    if (write.layer.kind !== "production") checkSharedWrite(accountId, write as Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer });
  }
  const fences = await prepareLayerRefusals(reader, accountId, writes, calculated.projects);
  if (fences.failures.length > 0) refuse("the artifact conflicts with its layers", fences.failures);
  const result = { placement: calculated.placement, createdSeries, seriesCanonEntries, productionCanon };
  const prepared: ({ kind: "production"; value: StudioPreparedArtifactWrite } | { kind: "shared"; value: PreparedSharedWrite })[] = [];
  for (const write of writes) {
    if (write.remove === true) throw new StateValueIntegrityError("canon migration cannot remove a document");
    if (write.layer.kind === "production") {
      const { layer: _layer, ...rest } = write;
      prepared.push({ kind: "production", value: await prepareStudioArtifactWrite(guarded, { ...rest, accountId, productionId }) });
    } else {
      if (ownCanon === null) throw new StateValueIntegrityError("missing migration copy source");
      const shared = write as Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer };
      const published = await publishJsonValue(guarded, studioLayerStateScope(accountId, shared.layer), "studio-document", shared.content);
      prepared.push({ kind: "shared", value: { write: shared, digest: published.digest, copiedFrom: { productionId, artifactId: "canon", revision: ownCanon.pointer.revision, digest: ownCanon.pointer.digest } } });
    }
  }
  await guarded.transaction(async (tx) => {
    for (const [path, expected] of observed) if (canonicalStateJson(await tx.get(path)) !== expected) throw new StateConflict("migration inputs moved");
    await assertStudioLayerRefusalsCurrent(tx, fences);
    const revisions: StudioPreparedArtifactRevision[] = [];
    for (const item of prepared) revisions.push(item.kind === "production" ? await prepareStudioArtifactRevision(tx, item.value, new Date(now).toISOString(), workFence.epoch) : await prepareSharedRevision(tx, accountId, item.value, new Date(now).toISOString()));
    writePreparedStudioArtifactRevisions(tx, revisions, [{ path: scopePath, value: calculated.projects, create: raw === null }]);
  });
  return { kind: "migrated", ...result };
}
