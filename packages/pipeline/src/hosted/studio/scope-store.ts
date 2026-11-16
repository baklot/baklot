import type { ArtifactRef, ArtifactType, ChangeOrigin, Principal } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { validateSeriesState } from "../../../../core/src/studio/documents/series-state.ts";
import { validateStudioScopes, type StudioScopes } from "../../../../core/src/studio/scopes.ts";
import { sharedAssetDefinitionOf, STUDIO_SHARED_ASSETS } from "../../../../core/src/studio/shared-assets.ts";
import type { StudioAssetRef } from "../../../../core/src/studio/shared-proposal.ts";
import type { StudioLayer } from "../../../../core/src/studio/shared-freeze.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { canonicalStateJson, loadJsonValueByDigest, publishJsonValue, stateScopePath, StateValueIntegrityError, verifyPublishedJsonValueByDigest, type StateScope } from "../state-values.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, readStudioArtifact, STUDIO_REMOVED_DIGEST, studioPointerRemoved, StudioArtifactConflict, StudioArtifactRefused, writePreparedStudioArtifactRevisions, type StudioArtifactRead, type StudioFailure, type StudioPreparedArtifactRevision, type StudioPreparedArtifactWrite } from "./artifact-store.ts";
import { studioArtifactIndexPath, studioArtifactPointerPath, studioDigest, type StudioArtifactIndex, type StudioArtifactSnapshot } from "./contract.ts";
import { matchStudioArtifactId } from "./graph.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT } from "./kind.ts";
import { studioClientName, studioPlacementOf, studioScopeUsers, studioScopesPath, StudioScopeUnplaced, type StudioSeriesKind } from "./scopes.ts";
import { authorizeStudioSharedWrite } from "./shared-proposal-write.ts";
import { STUDIO_STARTER } from "./starter.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";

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
  readonly proposalId: string;
  readonly remove: true;
  readonly content?: never;
};

export function studioLayerStateScope(accountId: string, layer: StudioLayer): StateScope {
  return layer.kind === "client" ? { kind: "client", accountId, clientId: layer.clientId } : { kind: "series", accountId, seriesId: layer.seriesId };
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
export function sharedLayerTypes(kind: "client" | StudioSeriesKind): ArtifactType[] {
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
  if (a.kind === "client" && b.kind === "client") return a.clientId === b.clientId;
  if (a.kind === "series" && b.kind === "series") return a.seriesId === b.seriesId;
  return a.kind === "production" && b.kind === "production" && a.productionId === b.productionId;
}
function layerIdentity(layer: StudioWriteLayer): string {
  return JSON.stringify([layer.kind, layer.kind === "client" ? layer.clientId : layer.kind === "series" ? layer.seriesId : layer.productionId]);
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
  return { seriesId, artifacts: await loadStudioLayerArtifacts(db, accountId, { kind: "series", seriesId }, ["series-state"]) };
}

/** S6 removes both allowances after its migration places legacy productions and registers the starter's series. */
function allowPreS6LegacyWrite(scopes: StudioScopes, write: StudioLayerWrite): boolean {
  const layer = write.layer;
  if (layer.kind === "production") return studioPlacementOf(scopes, layer.productionId) === null;
  return layer.kind === "series" && !scopes.series.some((series) => series.seriesId === layer.seriesId)
    && layer.seriesId === STUDIO_STARTER.series.seriesId && write.type === "series-state";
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
  const relevant = writes.filter((write): write is Extract<StudioLayerWrite, { readonly content: Json }> => write.remove !== true && (write.type === "series-state" || sharedAssetDefinitionOf(write.type) !== undefined));
  if (relevant.length === 0) return { fences: [], failures: [] };
  const scopePath = studioScopesPath(accountId);
  const raw = await db.get<unknown>(scopePath);
  const parsed = raw === null ? null : validateStudioScopes(raw);
  if (parsed !== null && !parsed.valid) throw new StateValueIntegrityError("invalid studio scopes");
  const scopes: StudioScopes = parsed === null ? { schemaVersion: 1, clients: [], series: [], placements: [] } : parsed.value;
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
    const legacy = allowPreS6LegacyWrite(scopes, write);
    let clientId: string | null = null;
    let series: StudioScopes["series"][number] | undefined;
    if (write.layer.kind === "production") {
      const placement = studioPlacementOf(scopes, write.layer.productionId);
      if (placement === null) {
        if (legacy) continue;
        throw new StudioScopeUnplaced();
      }
      clientId = placement.clientId;
      series = scopes.series.find((item) => item.seriesId === placement.seriesId);
      if (placement.seriesId !== null && series === undefined) throw new StateValueIntegrityError("placement names an unknown series");
    } else if (write.layer.kind === "client") {
      clientId = write.layer.clientId;
      studioClientName(scopes, clientId);
    } else {
      const seriesId = write.layer.seriesId;
      series = scopes.series.find((item) => item.seriesId === seriesId);
      if (series === undefined) {
        if (legacy) continue;
        refuse("This series or campaign does not exist.");
      }
      clientId = series.clientId;
    }
    if (write.type === "series-state") {
      if (write.layer.kind === "series" && series?.kind !== "series") {
        failures.push({ field: "artifact", reason: "A series continuity document belongs to a series." });
      }
      if (write.layer.kind === "production") {
        if (series?.kind === "series") await peerContents({ kind: "series", seriesId: series.seriesId }, write);
        if (object(write.content) && write.content.scope === "episode" && (series?.kind !== "series" || write.content.seriesId !== series.seriesId)) {
          const reason = series?.kind !== "series" ? "This production does not belong to a series." : `This episode belongs to ${series.title}. Its series continuity names that series.`;
          failures.push({ field: "seriesId", reason });
        }
      }
      continue;
    }
    const definition = sharedAssetDefinitionOf(write.type)!;
    const kind = write.layer.kind === "series" ? series!.kind : write.layer.kind;
    if (!definition.layers.includes(kind)) {
      const reason = write.type === "brand" && kind === "production" ? "A brand belongs to a client. Make it in the shared library."
        : write.type === "ident" && kind === "production" ? "An ident belongs to a client or a campaign. Make it in the shared library."
        : `This ${write.type} does not belong to this ${kind}.`;
      failures.push({ field: "artifact", reason });
      continue;
    }
    if (object(write.content) && (("scope" in write.content && write.content.scope !== kind) || (kind !== "production" && write.type !== "cast" && !("scope" in write.content)))) {
      failures.push({ field: "scope", reason: kind === "production" ? "This document belongs to the production, so its scope is production." : `This document belongs to the ${kind}, so its scope is ${kind}.` });
      continue;
    }
    const peers: Peer[] = [];
    const addPeer = async (layer: StudioWriteLayer, title: string, lower: boolean): Promise<void> => {
      for (const content of await peerContents(layer, write)) peers.push({ layer, content, title, lower });
    };
    for (const content of await peerContents(write.layer, write)) {
      failures.push(...conflicts(write.type, write.content, content, (name) => `${name} is already set in this layer.`));
    }
    const clientTitle = clientId === "own" ? "your own work" : studioClientName(scopes, clientId!);
    if (write.layer.kind !== "client") await addPeer({ kind: "client", clientId: clientId! }, clientTitle, false);
    if (write.layer.kind === "production" && series !== undefined) await addPeer({ kind: "series", seriesId: series.seriesId }, series.title, false);
    if (write.layer.kind === "client") {
      for (const child of scopes.series.filter((item) => item.clientId === clientId)) await addPeer({ kind: "series", seriesId: child.seriesId }, child.title, true);
    }
    if (write.layer.kind !== "production") {
      for (const placement of studioScopeUsers(scopes, write.layer)) {
        const productionPath = hostedProductionPath(accountId, placement.productionId);
        const production = await capture(productionPath) as Production | null;
        if (production === null || production.status === "cancelled") continue;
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
    if (write.layer.kind !== "series") refuse("a series-state belongs to a series");
    if (write.author.kind !== "person" || write.author.accountId !== accountId) refuse("a series-state is written by a person of the series' account");
    const id = seriesIdOf(write.artifactId);
    if (id === null) refuse(`${write.artifactId} is not a series-state id (series-state or series-state/<n>)`);
    const checked = validateSeriesState(write.content);
    if (!checked.valid) refuse("series-state does not match its schema", checked.failures);
    const value = checked.value;
    if (value.seriesId !== write.layer.seriesId) refuse(`series-state names series ${value.seriesId}, not ${write.layer.seriesId}`);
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

interface PreparedSharedWrite { readonly write: Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer }; readonly digest: string }
async function prepareSharedRevision(tx: StateTransaction, accountId: string, prepared: PreparedSharedWrite, createdAt: string): Promise<StudioPreparedArtifactRevision> {
  const { write, digest } = prepared;
  const { layer, artifactId, type, content } = write;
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
  if (write.inputs !== undefined) candidate.inputs = [...write.inputs];
  if (write.inputDigest !== undefined) candidate.inputDigest = write.inputDigest;
  const checked = validateStudioRevision(candidate);
  if (!checked.valid) refuse("revision record is not valid", checked.failures);
  return { record: checked.value, revisionPath: studioLayerArtifactRevisionPath(accountId, layer, artifactId, revision), pointerPath, pointer: { schemaVersion: 1, artifactId, type, revision, digest }, previousPointer: pointer, indexPath, previousIndex: index };
}

/** Publishes first, then checks every fence and writes the whole batch in one transaction. */
export async function writeStudioLayerArtifacts(db: StateDatabase, accountId: string, writes: readonly StudioLayerWrite[], options: { readonly clock?: () => number; readonly within?: (tx: StateTransaction) => Promise<void>; readonly sharedAsset?: StudioAssetRef } = {}): Promise<StudioRevision[]> {
  const removals = writes.filter((write): write is Extract<StudioLayerWrite, { readonly remove: true }> => write.remove === true);
  if (removals.length > 0) {
    const raw = await db.get<unknown>(studioScopesPath(accountId));
    const checked = validateStudioScopes(raw);
    if (!checked.valid) refuse("a shared removal needs a placed production");
    for (const removal of removals) {
      if (options.sharedAsset === undefined || typeof removal.proposalId !== "string" || removal.layer.kind !== "production" || Object.hasOwn(removal, "content") || sharedAssetDefinitionOf(removal.type)?.merge !== "one_layer") refuse("only an authorized whole shared document can be removed");
      const placement = studioPlacementOf(checked.value, removal.layer.productionId);
      if (placement === null) refuse("a shared removal needs a placed production");
      const current = await readStudioArtifact(db, { accountId, productionId: removal.layer.productionId, artifactId: removal.artifactId });
      if (current === null || current.pointer.revision !== removal.baseRevision) throw new StudioArtifactConflict("the document to share moved", current?.pointer ?? null);
      const normalize = (content: Json): Json => object(content) && "scope" in content ? { ...content, scope: "production" } : content;
      const destination = writes.find((write) => write.remove !== true && write.type === removal.type && write.artifactId === removal.artifactId && (write.layer.kind === "client" ? write.layer.clientId === placement.clientId : write.layer.kind === "series" && write.layer.seriesId === placement.seriesId));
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
      const published = await publishJsonValue(db, scope, "studio-document", null);
      if (published.digest !== STUDIO_REMOVED_DIGEST) throw new StateValueIntegrityError("removed document digest differs");
      prepared.push({ kind: "production", value: { removed: true, digest: published.digest, schemaVersion: null, write: {
        accountId, productionId: write.layer.productionId, artifactId: write.artifactId, type: write.type, baseRevision: write.baseRevision,
        content: null, author: write.author, origin: "change_request", proposalId: write.proposalId, summary: "Shared with the series",
      } } });
    } else if (write.layer.kind === "production") {
      const { layer, ...rest } = write;
      prepared.push({ kind: "production", value: await prepareStudioArtifactWrite(db, { ...rest, accountId, productionId: layer.productionId }) });
    } else {
      const shared = write as Extract<StudioLayerWrite, { readonly content: Json }> & { readonly layer: StudioLayer };
      const published = await publishJsonValue(db, studioLayerStateScope(accountId, shared.layer), "studio-document", shared.content);
      if (published.digest !== studioDigest(shared.content)) throw new StateValueIntegrityError("published digest differs from the content digest");
      prepared.push({ kind: "shared", value: { write: shared, digest: published.digest } });
    }
  }
  const fences = await prepareStudioLayerRefusals(db, accountId, writes);
  const createdAt = new Date((options.clock ?? Date.now)()).toISOString();
  return db.transaction(async (tx) => {
    const revisions: StudioPreparedArtifactRevision[] = [];
    for (const item of prepared) revisions.push(item.kind === "production" ? await prepareStudioArtifactRevision(tx, item.value, createdAt) : await prepareSharedRevision(tx, accountId, item.value, createdAt));
    await assertStudioLayerRefusalsCurrent(tx, fences);
    const sharedDecision = await authorizeStudioSharedWrite(tx, accountId, writes, revisions.map((item) => item.record), options.sharedAsset, STUDIO_REMOVED_DIGEST);
    const extra: { path: string; value: unknown; create: boolean }[] = [];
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
      });
    }
    if (sharedDecision !== null) extra.push({ ...sharedDecision, create: true });
    writePreparedStudioArtifactRevisions(tx, revisions, extra);
    return revisions.map((item) => item.record);
  });
}
