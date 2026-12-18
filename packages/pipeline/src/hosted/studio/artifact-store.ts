/**
 * The studio artifact store (Phase C1 slice S7). A document revision is accepted only through its registry mirror and the
 * revision mirror. Each revision is immutable; the pointer and the type index move in the same transaction that creates it.
 *
 * The store never writes the production document, the controller head or any action. An autosave therefore cannot move the
 * fence that starts, re-plans or finishes an action (14 build plan C1, DISPATCH section 8 S7).
 *
 * Document content is published as a content-addressed value before the transaction: publication writes pages in bounded
 * transactions and cannot run inside one. The transaction then verifies the published manifest, checks the base, and writes.
 */
import { routingArtifactId, validateRoutingRecord } from "../../../../core/src/routing-record.ts";
import type { ChangeRefusal } from "../../../../core/src/studio/change-proposal.ts";
import type { StudioAssetVersionRef } from "../../../../core/src/studio/asset-ref.ts";
import { artifactRefSchema, artifactTypeSchema, modelRefSchema, type ArtifactRef, type ArtifactType, type ChangeOrigin, type Principal, type StudioMedium } from "../../../../core/src/studio/common.ts";
import { studioDocumentValidator, studioStoredDocumentValidator } from "../../../../core/src/studio/documents/index.ts";
import { studioConsumedSharedAssetSchema, validateStudioPointer, validateStudioRevision, type StudioConsumedSharedAsset, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { studioProjectChain, validateStudioProjects } from "../../../../core/src/studio/projects.ts";
import { sharedAssetDefinitionOf } from "../../../../core/src/studio/shared-assets.ts";
import { hasArtifactProductionGrant, hostedArtifactPath } from "../artifact-grants.ts";
import type { OwnedArtifact } from "../artifact-registry-v2.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { hostedOperationPath } from "../operation-paths.ts";
import type { ProviderOperation } from "../operation-state.ts";
import {
  assertStateMutationBudget,
  loadJsonValueByDigest,
  publishJsonValue,
  StateValueIntegrityError,
  verifyPublishedJsonValueByDigest,
} from "../state-values.ts";
import {
  studioArtifactIndexPath,
  studioArtifactPointerPath,
  studioArtifactRevisionPath,
  studioDigest,
  studioProductionScope,
  type StudioArtifactIndex,
  type StudioArtifactSnapshot,
  type StudioScratchGenerator,
} from "./contract.ts";
import { readStudioBoardIndex } from "./board-index-record.ts";
import { readStudioAnimaticEvidence, type StudioAnimaticEvidenceRecord } from "./animatic-record.ts";
import { STUDIO_ARTIFACT_INDEX_FORMAT, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND, isStudioState } from "./kind.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { assertStudioLayerRefusalsCurrent, prepareStudioLayerRefusals, readStudioLayerArtifact, sharedLayerTypes, studioLayerArtifactIndexPath, studioLayerArtifactPointerPath, studioLayerArtifactRevisionPath, studioLayerStateScope } from "./scope-store.ts";
import { studioProjectsPath } from "./projects.ts";
import { readStudioRightsRecord } from "./rights-ledger.ts";
import { studioSharedFreezePath } from "./shared-freeze-path.ts";
import { currentStudioSharedFreezeFrom } from "./shared-freeze.ts";
import { isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { studioContentLineageWith, studioLineageNeedsMedium, studioRecordingRefsIn } from "./audio/lineage.ts";
import { STUDIO_RECORDING_LINEAGE, STUDIO_SOURCELESS_LINEAGE, type StudioArtifactLineage } from "./audio/lineage-classes.ts";
import { productionMedium } from "./commission-store.ts";
import { readStudioAudioPlanProvenance, studioAudioPlanProvenancePath, type StudioAudioPlanProvenance } from "./audio/plan-provenance.ts";

export type StudioGenerator = NonNullable<StudioRevision["generator"]>;

export type StudioFailure = { readonly field: string; readonly reason: string };

/** A file this production holds: the store's ownership record has the digest and the size, and this production has the grant. */
async function productionHoldsFile(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string }, file: { readonly digest: string; readonly bytes: number }): Promise<boolean> {
  const owned = await reader.get<unknown>(hostedArtifactPath(address.accountId, file.digest));
  if (owned === null || typeof owned !== "object" || !("digest" in owned) || owned.digest !== file.digest || !("bytes" in owned) || owned.bytes !== file.bytes) return false;
  if ("productionId" in owned && owned.productionId !== undefined && owned.productionId !== address.productionId) return false;
  return hasArtifactProductionGrant(reader, address.accountId, file.digest, address.productionId);
}

/**
 * The sidecar's file declarations, kept only where this production holds the file. The instrument reads a declaration as
 * evidence that the store has the file, so one nothing backs (another production's, one never granted, one of another
 * size) is left out and the bundle check reads it as missing.
 */
async function heldAnimaticEvidence(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string }, record: StudioAnimaticEvidenceRecord): Promise<StudioAnimaticEvidenceRecord> {
  const entries = Object.entries(record.media);
  const held = await Promise.all(entries.map(([, file]) => productionHoldsFile(reader, address, file)));
  return { ...record, media: Object.fromEntries(entries.filter((_entry, index) => held[index])) };
}

/** A kept take inherits only its exact scratch revision's speech operation. Unknown lineage is not voice evidence. */
async function voiceFacts(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string }, revision: StudioRevision): Promise<StudioArtifactSnapshot["voice"] | undefined> {
  let source = revision;
  if (revision.origin === "transform") {
    const input = revision.inputs?.[0];
    const line = /^voice-take\/([^/]+)\/[1-9][0-9]*$/.exec(revision.artifactId)?.[1];
    if (input === undefined || line === undefined || input.artifactId !== `scratch-narration/${line}` || input.digest !== revision.digest) return undefined;
    const stored = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, input.artifactId, input.revision));
    if (stored === null || !validateStudioRevision(stored).valid || stored.type !== "scratch-narration" || stored.artifactId !== input.artifactId || stored.revision !== input.revision || stored.digest !== input.digest) return undefined;
    source = stored;
  }
  if (source.origin !== "generation" || source.operationId === undefined) return undefined;
  const operation = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, source.operationId));
  if (operation === null || operation.id !== source.operationId || operation.productionId !== address.productionId || operation.resultDigest !== source.digest || typeof operation.parentActionId !== "string" || operation.parentActionId.length === 0 || Buffer.byteLength(operation.parentActionId, "utf8") > 500) return undefined;
  const action = await reader.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
  if (action === null || action.id !== operation.parentActionId || action.productionId !== address.productionId || action.kind !== STUDIO_MEDIA_ACTION_KIND) return undefined;
  const payload = action.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload) || payload.format !== STUDIO_MEDIA_ACTION_FORMAT) return undefined;
  const draft = payload.draft;
  if (draft === null || typeof draft !== "object" || Array.isArray(draft) || draft.kind !== "speech" || !Object.hasOwn(draft, "settings") || draft.settings === undefined) return undefined;
  const voice = draft.voice;
  if (voice === null || typeof voice !== "object" || Array.isArray(voice) || typeof voice.provider !== "string" || voice.provider.trim() === "" || typeof voice.id !== "string" || voice.id.trim() === "") return undefined;
  if (payload.pin === null || payload.pin === undefined) return { provider: voice.provider, voiceId: voice.id, settings: draft.settings };
  const pin = modelRefSchema.safeParse(payload.pin);
  if (!pin.success || pin.data.provider.length > 200 || pin.data.model.length > 500
    || pin.data.provider !== voice.provider || pin.data.provider !== operation.provider || pin.data.model !== operation.model
    || source.generator?.provider !== operation.provider || source.generator.model !== operation.model) return undefined;
  return { provider: voice.provider, voiceId: voice.id, settings: draft.settings, model: operation.model };
}

/** The write was refused by a mirror or a store rule. Nothing was written. */
export class StudioArtifactRefused extends Error {
  constructor(message: string, readonly failures: readonly StudioFailure[]) {
    super(message);
    this.name = "StudioArtifactRefused";
  }
}

/** The base revision was not the artifact's current revision. `current` is the pointer the caller must rebase on. */
export class StudioArtifactConflict extends StateConflict {
  constructor(message: string, readonly current: StudioPointer | null) {
    super(message);
    this.name = "StudioArtifactConflict";
  }
}
/** A transaction guard refused an artifact write before its revision was created. */
export class StudioArtifactGuardRefused extends Error {
  constructor(readonly refusal: ChangeRefusal) {
    super(refusal.detail);
    this.name = "StudioArtifactGuardRefused";
  }
}

export type StudioArtifactWriteGuard = (tx: Pick<StateTransaction, "get">) => Promise<ChangeRefusal | null>;


export interface StudioArtifactWrite {
  readonly accountId: string;
  readonly productionId: string;
  readonly artifactId: string;
  readonly type: ArtifactType;
  /** The revision the caller read, or null when it creates the artifact. */
  readonly baseRevision: number | null;
  /** The document content, or null for a media revision. */
  readonly content: Json | null;
  /** Required for a media revision. For a document it must equal the content digest when given. */
  readonly digest?: string;
  readonly author: Principal;
  readonly origin: ChangeOrigin;
  readonly summary: string;
  /** Explicitly states the recording sources, or why this write has none. */
  readonly lineage: StudioArtifactLineage;
  readonly operationId?: string;
  readonly proposalId?: string;
  readonly generator?: StudioGenerator;
  readonly inputs?: readonly ArtifactRef[];
  readonly inputDigest?: string;
}

export interface StudioStoreOptions {
  readonly clock?: () => number;
  readonly guard?: (tx: StateTransaction) => Promise<void>;
  /** The work epoch the caller began under. The write is refused unless it is still current. Omitted: the epoch current at the first read. */
  readonly expectedEpoch?: string | null;
}

export interface StudioArtifactAddress {
  readonly accountId: string;
  readonly productionId: string;
  readonly artifactId: string;
  /** The revision to read. Omitted: the current revision. */
  readonly revision?: number;
}

export interface StudioArtifactRead {
  readonly pointer: StudioPointer;
  readonly revision: StudioRevision;
  readonly content: Json | null;
}

const DIGEST = /^sha256:[a-f0-9]{64}$/;
/** The content-addressed tombstone is not an authored document version. */
export const STUDIO_REMOVED_DIGEST = studioDigest(null);
export function studioPointerRemoved(pointer: Pick<StudioPointer, "type" | "digest"> | null | undefined): boolean {
  return pointer !== null && pointer !== undefined && pointer.digest === STUDIO_REMOVED_DIGEST && studioDocumentValidator(pointer.type) !== undefined;
}

function refuse(message: string, failures: readonly StudioFailure[] = [{ field: "artifact", reason: message }]): never {
  throw new StudioArtifactRefused(message, failures);
}

function sharedArtifactId(ref: StudioAssetVersionRef): string {
  return ref.type === "product" || ref.type === "ident" ? `${ref.type}/${ref.key}` : ref.type;
}

function sharedAssetKeys(ref: StudioAssetVersionRef, content: Json | null): ReadonlySet<string> {
  const keys = new Set<string>();
  if (content === null || typeof content !== "object" || Array.isArray(content)) return keys;
  if (ref.type === "cast" && Array.isArray(content.members)) {
    for (const item of content.members) if (item !== null && typeof item === "object" && !Array.isArray(item) && typeof item.id === "string") keys.add(item.id);
  } else if (ref.type === "canon" && Array.isArray(content.entries)) {
    const domains = sharedAssetDefinitionOf("canon")?.domains;
    for (const item of content.entries) if (item !== null && typeof item === "object" && !Array.isArray(item)
      && typeof item.domain === "string" && domains?.[item.domain] !== undefined) keys.add(item.domain);
  } else if ((ref.type === "product" || ref.type === "ident") && typeof content.id === "string") keys.add(content.id);
  else if (ref.type === "series-state" && content.scope === "series" && content.seriesId === ref.projectId && content.intro !== undefined) keys.add("intro");
  else if (ref.type !== "rights" && ref.type !== "cast" && ref.type !== "canon" && ref.type !== "series-state" && ref.type !== "product" && ref.type !== "ident") keys.add(ref.type);
  return keys;
}

async function assertConsumedRight(reader: Pick<StateTransaction, "get">, accountId: string, asset: StudioConsumedSharedAsset): Promise<void> {
  const { ref, digest } = asset;
  if (ref.version !== 1) refuse("a rights grant has only version 1");
  const grant = await readStudioRightsRecord(reader, accountId, { kind: "project", projectId: ref.projectId }, ref.key);
  if (grant === null || grant.status !== "active" || grant.cites !== null || grant.scope !== "project"
    || grant.scopeId !== ref.projectId || studioDigest(grant) !== digest) refuse("the cited rights grant is unavailable or has changed");
}

/** Hydrate and inspect the cited immutable versions before entering the commit transaction. */
async function prepareConsumedSharedAssets(db: StateDatabase, accountId: string, values?: readonly StudioConsumedSharedAsset[]): Promise<readonly StudioConsumedSharedAsset[] | undefined> {
  if (values === undefined) return undefined;
  const unique = new Map<string, StudioConsumedSharedAsset>();
  const sources = new Map<string, { readonly source: StudioArtifactRead; readonly keys: ReadonlySet<string> }>();
  for (const value of values) {
    const parsed = studioConsumedSharedAssetSchema.safeParse(value);
    if (!parsed.success) refuse("a consumed shared asset citation is invalid");
    const asset = parsed.data;
    const { ref, digest } = asset;
    const key = JSON.stringify([ref.projectId, ref.type, ref.key, ref.version]);
    const existing = unique.get(key);
    if (existing !== undefined) {
      if (existing.digest !== digest) refuse("a consumed shared asset has conflicting digests");
      continue;
    }
    if (ref.type === "rights") await assertConsumedRight(db, accountId, asset);
    else {
      const sourceKey = JSON.stringify([ref.projectId, sharedArtifactId(ref), ref.version]);
      let cached = sources.get(sourceKey);
      if (cached === undefined) {
        const source = await readStudioLayerArtifact(db, accountId, { kind: "project", projectId: ref.projectId }, sharedArtifactId(ref), ref.version);
        if (source === null) refuse("the cited shared asset version is unavailable");
        cached = { source, keys: sharedAssetKeys(ref, source.content) };
        sources.set(sourceKey, cached);
      }
      if (cached.source.revision.type !== ref.type || cached.source.revision.digest !== digest || !cached.keys.has(ref.key)) {
        refuse("the cited shared asset version is unavailable or does not contain that asset");
      }
    }
    unique.set(key, asset);
  }
  return [...unique.entries()].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([, asset]) => asset);
}

/** Recheck the chain, immutable revisions and published value manifests in the output's commit transaction. */
async function assertConsumedSharedAssetsCurrent(tx: StateTransaction, accountId: string, productionId: string, assets: readonly StudioConsumedSharedAsset[]): Promise<void> {
  if (assets.length === 0) return;
  const checked = validateStudioProjects(await tx.get<unknown>(studioProjectsPath(accountId)));
  if (!checked.valid) refuse("a consumed shared asset needs a valid project placement");
  const placement = checked.value.placements.find((entry) => entry.productionId === productionId);
  if (placement === undefined) refuse("a consumed shared asset needs a project placement");
  const chain = studioProjectChain(checked.value, placement.projectId);
  const checkedVersions = new Set<string>();
  for (const asset of assets) {
    const { ref, digest } = asset;
    const project = chain.find((entry) => entry.projectId === ref.projectId);
    if (project === undefined) refuse("a consumed shared asset is outside the production's project chain");
    if (ref.type === "rights") {
      await assertConsumedRight(tx, accountId, asset);
      continue;
    }
    if (!sharedLayerTypes(project.kind).includes(ref.type)) refuse("the project cannot hold the cited asset type");
    const layer = { kind: "project" as const, projectId: ref.projectId };
    const artifactId = sharedArtifactId(ref);
    const versionKey = JSON.stringify([ref.projectId, artifactId, ref.version, digest]);
    if (checkedVersions.has(versionKey)) continue;
    const pointer = await tx.get<StudioPointer>(studioLayerArtifactPointerPath(accountId, layer, artifactId));
    const source = await tx.get<StudioRevision>(studioLayerArtifactRevisionPath(accountId, layer, artifactId, ref.version));
    if (pointer === null || !validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId || pointer.type !== ref.type || pointer.revision < ref.version
      || source === null || !validateStudioRevision(source).valid || source.artifactId !== artifactId || source.type !== ref.type
      || source.revision !== ref.version || source.digest !== digest || (pointer.revision === ref.version && pointer.digest !== digest)) {
      refuse("the cited shared asset version moved or is unavailable");
    }
    await verifyPublishedJsonValueByDigest(tx, studioLayerStateScope(accountId, layer), "studio-document", digest);
    checkedVersions.add(versionKey);
  }
}

function assertWritable(production: Production | null, media: boolean): asserts production is Production {
  if (production === null) throw new StateConflict("production not found");
  if (!isStudioState(production.state) && !(media && isStudioLibrary(production))) throw new StateConflict("production is not studio-v1");
  if (production.status === "cancelled" || production.status === "completed") throw new StateConflict("production is terminal");
}

function documentSchemaVersion(content: Json): number {
  const version = typeof content === "object" && content !== null && !Array.isArray(content) ? content.schemaVersion : undefined;
  if (typeof version !== "number" || !Number.isSafeInteger(version) || version < 1) refuse("document has no positive schemaVersion");
  return version;
}

/** A stored document is read with the rules it was written under (`studioStoredDocumentValidator`); one a rule since removed from the schema is refused by name. */
function checkStoredDocument(type: ArtifactType, content: Json | null): void {
  const validator = studioStoredDocumentValidator(type);
  if (content === null || validator === undefined) return;
  const checked = validator(content);
  if (!checked.valid) refuse(`${type} does not match its schema`, checked.failures);
}

/** A routing record is stored under the artifact id its own scope names (SD7). */
function checkRoutingScope(artifactId: string, content: Json): void {
  const parsed = validateRoutingRecord(content);
  if (!parsed.valid) refuse("routing record is not valid", parsed.failures);
  const expected = routingArtifactId(parsed.record.scope);
  if (expected !== artifactId) refuse(`routing record belongs at ${expected}, not ${artifactId}`);
}

export interface StudioPreparedArtifactWrite {
  readonly write: StudioArtifactWrite;
  readonly digest: string;
  readonly schemaVersion: number | null;
  /** The production's medium, read before the transaction when `studioLineageNeedsMedium` says the write depends on it. Absent or null: not read. */
  readonly medium?: StudioMedium | null;
  /** Only the authorized shared-proposal or internal migration writer supplies a removed document. */
  readonly removed?: true;
}

// The caller's write payload cannot carry lineage. Only the preparer can attach verified citations.
const preparedCitations = new WeakMap<StudioPreparedArtifactWrite, readonly StudioConsumedSharedAsset[]>();

export interface StudioPreparedArtifactRevision {
  readonly record: StudioRevision;
  readonly lineage: StudioArtifactLineage;
  readonly revisionPath: string;
  readonly pointerPath: string;
  readonly pointer: StudioPointer;
  readonly previousPointer: StudioPointer | null;
  readonly indexPath: string;
  readonly previousIndex: StudioArtifactIndex | null;
}

// The lowest writer accepts a revision only when this check sealed it in the transaction that writes it.
const lineageEvidence = new WeakMap<StudioPreparedArtifactRevision, StateTransaction>();

/** A recording or a transcript: a ref the consent walk reads through `inputs`, so a revision that names one must declare it. */
const RECORDED_ARTIFACT = /^(recording|transcript)\//;

/**
 * The lowest writer's lineage check (ruling A). Every revision passes here in the transaction that writes it, after its reads and before any write.
 * `visible` is what the content names: its recording and transcript refs, and for a timeline the takes its passages play. A revision that names such
 * a ref, or records one as an input, declares its sources and includes each of them. Any other revision states why it has none (`no_recording_content`,
 * `human_input`, `seed`), so a generated scratch clip or a transform that reads no take needs no source refs. A shared revision has no production
 * address, so its layer path is checked instead. Bare digests are not refs and are not checked here.
 * `medium` is the production's medium, read before the transaction. Only audio writes a recording.
 */
export async function sealStudioArtifactRevision(tx: StateTransaction, item: StudioPreparedArtifactRevision, visible: readonly ArtifactRef[],
  address: { readonly accountId: string; readonly productionId: string } | null, medium: StudioMedium | null = null): Promise<StudioPreparedArtifactRevision> {
  const { record, lineage } = item;
  const id = record.artifactId;
  const classification = Object.hasOwn(STUDIO_RECORDING_LINEAGE, record.type) ? STUDIO_RECORDING_LINEAGE[record.type] : undefined;
  if (classification === undefined || typeof lineage !== "object" || lineage === null) refuse(`${id}: artifact lineage declaration is required`);
  if (address !== null) {
    if (item.pointerPath !== studioArtifactPointerPath(address.accountId, address.productionId, id)
      || item.revisionPath !== studioArtifactRevisionPath(address.accountId, address.productionId, id, record.revision)
      || item.indexPath !== studioArtifactIndexPath(address.accountId, address.productionId, record.type)) refuse(`${id}: artifact lineage belongs to another production`);
  } else if (!item.pointerPath.includes("/studioArtifacts/")) refuse(`${id}: shared lineage belongs to a shared revision`);
  // Every recording or transcript the content names, and every one the revision records as an input: the consent walk reads these.
  const named = [...visible, ...(record.inputs ?? []).filter((ref) => RECORDED_ARTIFACT.test(ref.artifactId))];
  if (lineage.from === "sources") {
    if (lineage.refs.length === 0 || !lineage.refs.every((ref) => artifactRefSchema.safeParse(ref).success)) refuse(`${id}: artifact lineage needs its source revisions`);
    for (const ref of named) {
      if (!lineage.refs.some((source) => source.artifactId === ref.artifactId && source.revision === ref.revision && source.digest === ref.digest)) {
        refuse(`${id}: artifact lineage omits a content-visible source`);
      }
    }
  } else {
    if (!STUDIO_SOURCELESS_LINEAGE.includes(lineage.from)) refuse(`${id}: invalid artifact lineage declaration`);
    if (named.length > 0) refuse(`${id}: artifact lineage omits a content-visible source`);
    // A shared change request that replaces a base names that base as its source, so a sourceless declaration on a later revision is refused.
    if (address === null && record.origin === "change_request" && record.parentRevision !== null) refuse(`${id}: a shared change request names the revision it changes`);
  }
  if (classification.from === "recording") {
    if (lineage.from !== "recording_intake" || address === null || record.revision !== 1 || medium !== "audio") {
      refuse(`${id}: a recording is written only as an audio intake`);
    }
  } else if (lineage.from === "recording_intake") refuse(`${id}: recording intake lineage belongs only to a recording`);
  lineageEvidence.set(item, tx);
  return item;
}

/** Validate and publish outside the transaction; publication alone never advances an artifact. */
export async function prepareStudioArtifactWrite(db: StateDatabase, write: StudioArtifactWrite, consumedSharedAssets?: readonly StudioConsumedSharedAsset[]): Promise<StudioPreparedArtifactWrite> {
  const { accountId, productionId, artifactId, type, content } = write;
  if (!artifactTypeSchema.safeParse(type).success) refuse(`unknown artifact type ${String(type)}`);
  const consumed = await prepareConsumedSharedAssets(db, accountId, consumedSharedAssets);
  if (content !== null && productionId === STUDIO_LIBRARY_PRODUCTION_ID && isStudioLibrary(await db.get<Production>(hostedProductionPath(accountId, productionId)))) throw new StateConflict("documents cannot be written to the shared library");
  const scope = studioProductionScope(accountId, productionId);
  const validator = studioDocumentValidator(type);
  let digest: string;
  let schemaVersion: number | null;
  if (content !== null) {
    if (validator === undefined) refuse(`no runtime schema for ${type}`);
    const checked = validator(content);
    if (!checked.valid) refuse(`${type} does not match its schema`, checked.failures);
    if (type === "product") {
      const product = checked.value as { readonly id: string };
      if (artifactId !== `product/${product.id}`) refuse(`${artifactId} does not name this product`);
    }
    digest = studioDigest(content);
    if (write.digest !== undefined && write.digest !== digest) refuse("digest does not match the content");
    schemaVersion = documentSchemaVersion(content);
    if (type === "routing") checkRoutingScope(artifactId, content);
    const published = await publishJsonValue(db, scope, "studio-document", content);
    if (published.digest !== digest) throw new StateValueIntegrityError("published digest differs from the content digest");
  } else {
    if (validator !== undefined) refuse(`${type} is a document and needs content`);
    if (write.digest === undefined || !DIGEST.test(write.digest)) refuse("a media revision needs a sha256 digest");
    digest = write.digest;
    schemaVersion = null;
  }
  const medium = await studioWriteMedium(db, { accountId, productionId }, write);
  const prepared: StudioPreparedArtifactWrite = { write, digest, schemaVersion, medium };
  if (consumed !== undefined) preparedCitations.set(prepared, consumed);
  return prepared;
}

/**
 * Reads the production's medium before a write's transaction, for a write whose lineage or inputs depend on it; every other write reads nothing here,
 * as on main. A studio production's medium is fixed when it is created: its commission is written once, in the transaction that creates the production,
 * and an earlier production has no commission and is always picture. An imported production is read-only (`assertWritable` refuses its documents), so
 * its medium never decides a write. A transaction therefore sees the medium this read saw.
 */
export async function studioWriteMedium(reader: Pick<StateDatabase, "get">, address: { readonly accountId: string; readonly productionId: string },
  write: Parameters<typeof studioLineageNeedsMedium>[0]): Promise<StudioMedium | null> {
  return studioLineageNeedsMedium(write) ? productionMedium(reader, address) : null;
}

/** Read and validate a revision without writing, so several revisions can share one transaction. */
export async function prepareStudioArtifactRevision(tx: StateTransaction, prepared: StudioPreparedArtifactWrite, createdAt: string, expectedEpoch?: string | null): Promise<StudioPreparedArtifactRevision> {
  const { write, digest, schemaVersion } = prepared;
  const medium = prepared.medium ?? null;
  if (medium === null && studioLineageNeedsMedium(write)) throw new StateValueIntegrityError("the production's medium was not read before this transaction");
  const consumed = preparedCitations.get(prepared);
  const { accountId, productionId, artifactId, type, content } = write;
  const scope = studioProductionScope(accountId, productionId);
  const production = await tx.get<Production>(hostedProductionPath(accountId, productionId));
  assertWritable(production, content === null && prepared.removed !== true);
  if (isStudioState(production.state)) await assertStudioWorkActive(tx, { accountId, productionId }, expectedEpoch);
  const pointerPath = studioArtifactPointerPath(accountId, productionId, artifactId);
  const indexPath = studioArtifactIndexPath(accountId, productionId, type);
  const pointer = await tx.get<StudioPointer>(pointerPath);
  const index = await tx.get<StudioArtifactIndex>(indexPath);
  if (index !== null && (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type || typeof index.entries !== "object" || index.entries === null || Array.isArray(index.entries))) throw new StateValueIntegrityError("invalid artifact index");
  if (pointer !== null) {
    if (!validateStudioPointer(pointer).valid || pointer.artifactId !== artifactId) throw new StateValueIntegrityError("invalid artifact pointer");
    if (pointer.type !== type) refuse(`${artifactId} is a ${pointer.type}, not a ${type}`);
  }
  const currentRevision = pointer === null ? null : pointer.revision;
  if (write.baseRevision !== currentRevision) {
    throw new StudioArtifactConflict(`base revision ${write.baseRevision ?? "none"} is not current (${currentRevision ?? "none"})`, pointer);
  }
  const entry = index?.entries[artifactId];
  if (pointer === null || studioPointerRemoved(pointer)) {
    if (entry !== undefined) throw new StateValueIntegrityError("artifact index names an absent artifact");
  } else if (entry === undefined || entry.revision !== pointer.revision || entry.digest !== pointer.digest) {
    throw new StateValueIntegrityError("artifact index is out of step with its pointer");
  }
  if (prepared.removed === true) {
    if (pointer === null || studioPointerRemoved(pointer) || content !== null || digest !== STUDIO_REMOVED_DIGEST || schemaVersion !== null) refuse("invalid shared document removal");
    await verifyPublishedJsonValueByDigest(tx, scope, "studio-document", digest);
  } else if (content !== null) {
    await verifyPublishedJsonValueByDigest(tx, scope, "studio-document", digest);
  } else {
    const owned = await tx.get<OwnedArtifact>(hostedArtifactPath(accountId, digest));
    const granted = await hasArtifactProductionGrant(tx, accountId, digest, productionId);
    if (owned === null || owned.digest !== digest || !granted) refuse("a media revision needs its owned-artifact record and this production's grant");
  }
  if (consumed !== undefined) await assertConsumedSharedAssetsCurrent(tx, accountId, productionId, consumed);
  const revision = pointer === null ? 1 : pointer.revision + 1;
  const candidate: Record<string, unknown> = {
    artifactId, type, revision, digest, parentRevision: currentRevision,
    baseDigest: pointer === null ? null : pointer.digest, schemaVersion, createdAt,
    author: write.author, origin: write.origin, summary: write.summary,
  };
  if (write.operationId !== undefined) candidate.operationId = write.operationId;
  if (write.proposalId !== undefined) candidate.proposalId = write.proposalId;
  if (write.generator !== undefined) candidate.generator = write.generator;
  // The content's recording and transcript refs. Only a recording-derived type's content names takes that the consent walk must reach, and only a
  // timeline's passage resolves, so only those read the medium, from the value prepared before this transaction.
  const namesSources = STUDIO_RECORDING_LINEAGE[type].from === "content";
  const visible = content === null ? [] : namesSources
    ? await studioContentLineageWith(tx, { accountId, productionId }, type, content, medium)
    : studioRecordingRefsIn(content);
  const declared = write.lineage?.from === "sources" ? write.lineage.refs : [];
  const named = namesSources ? visible : [];
  if (medium === "audio") {
    // Audio: the caller's inputs, then the takes the content names and the sources the writer declares, each once. The consent walk reads them.
    if (write.inputs !== undefined || named.length > 0 || declared.length > 0) {
      const inputs = new Map<string, ArtifactRef>();
      for (const ref of [...(write.inputs ?? []), ...named, ...declared]) if (!inputs.has(`${ref.artifactId}@${ref.revision}`)) inputs.set(`${ref.artifactId}@${ref.revision}`, ref);
      candidate.inputs = [...inputs.values()];
    }
  } else if (write.inputs !== undefined) {
    // Picture, or no commission: exactly the caller's inputs, as on main. A picture revision adds no take it names and no source it declares.
    candidate.inputs = [...write.inputs];
  }
  if (write.inputDigest !== undefined) candidate.inputDigest = write.inputDigest;
  if (consumed !== undefined) candidate.consumedSharedAssets = [...consumed];
  const checked = validateStudioRevision(candidate);
  if (!checked.valid) refuse("revision record is not valid", checked.failures);
  return sealStudioArtifactRevision(tx, {
    record: checked.value,
    lineage: write.lineage,
    revisionPath: studioArtifactRevisionPath(accountId, productionId, artifactId, revision),
    pointerPath,
    pointer: { schemaVersion: 1, artifactId, type, revision, digest },
    previousPointer: pointer,
    indexPath,
    previousIndex: index,
  }, visible, { accountId, productionId }, medium);
}

/** Merge same-type index updates before applying the complete, bounded transaction. */
export function writePreparedStudioArtifactRevisions(tx: StateTransaction, revisions: readonly StudioPreparedArtifactRevision[], extra: readonly { readonly path: string; readonly value: unknown; readonly create: boolean; readonly remove?: true }[] = [], additionalDocuments: readonly unknown[] = []): void {
  const indexes = new Map<string, { previous: StudioArtifactIndex | null; next: StudioArtifactIndex }>();
  const paths = new Set<string>();
  for (const item of revisions) {
    if (lineageEvidence.get(item) !== tx) throw new StateValueIntegrityError("artifact lineage was not verified in this transaction");
    if (paths.has(item.pointerPath) || paths.has(item.revisionPath)) throw new StateValueIntegrityError("duplicate artifact write");
    paths.add(item.pointerPath);
    paths.add(item.revisionPath);
    let index = indexes.get(item.indexPath);
    if (index === undefined) {
      index = { previous: item.previousIndex, next: { format: STUDIO_ARTIFACT_INDEX_FORMAT, type: item.record.type, entries: { ...(item.previousIndex?.entries ?? {}) } } };
      indexes.set(item.indexPath, index);
    }
    if (index.next.type !== item.record.type) throw new StateValueIntegrityError("artifact index type mismatch");
    const entries = { ...index.next.entries };
    if (studioPointerRemoved(item.pointer)) delete entries[item.record.artifactId];
    else entries[item.record.artifactId] = { revision: item.record.revision, digest: item.record.digest };
    index.next = { ...index.next, entries };
  }
  for (const path of indexes.keys()) {
    if (paths.has(path)) throw new StateValueIntegrityError("duplicate artifact mutation");
    paths.add(path);
  }
  for (const item of extra) {
    if (paths.has(item.path)) throw new StateValueIntegrityError("duplicate artifact mutation");
    paths.add(item.path);
  }
  assertStateMutationBudget([...revisions.flatMap((item) => [item.record, item.pointer]), ...[...indexes.values()].map((item) => item.next), ...extra.map((item) => item.value), ...additionalDocuments]);
  for (const item of revisions) {
    tx.create(item.revisionPath, item.record);
    if (item.previousPointer === null) tx.create(item.pointerPath, item.pointer); else tx.set(item.pointerPath, item.pointer);
  }
  for (const [path, item] of indexes) {
    if (item.previous === null) tx.create(path, item.next); else tx.set(path, item.next);
  }
  for (const item of extra) {
    if (item.remove === true) tx.delete(item.path);
    else if (item.create) tx.create(item.path, item.value);
    else tx.set(item.path, item.value);
  }
}

/** Runs guards before installation. The last arguments are internal producer evidence, never request-supplied data. */
export async function writeStudioArtifact(db: StateDatabase, write: StudioArtifactWrite, options: StudioStoreOptions = {}, guard?: StudioArtifactWriteGuard, consumedSharedAssets?: readonly StudioConsumedSharedAsset[], audioSources?: StudioAudioPlanProvenance["inputs"]): Promise<StudioRevision> {
  const address = { accountId: write.accountId, productionId: write.productionId };
  if (audioSources !== undefined && (write.artifactId !== "production-plan" || write.type !== "production-plan" || write.origin !== "transform"
    || write.author.kind !== "system" || write.author.component !== "studio.compile"
    || write.content === null || typeof write.content !== "object" || Array.isArray(write.content) || write.content.medium !== "audio")) {
    refuse("audio provenance belongs only to a compiled audio plan");
  }
  const production = await db.get<Production>(hostedProductionPath(write.accountId, write.productionId));
  const workFence = production !== null && isStudioState(production.state) ? await assertStudioWorkActive(db, address, options.expectedEpoch) : null;
  const guarded: StateDatabase = workFence === null ? db : {
    get: db.get.bind(db), listActions: db.listActions.bind(db),
    transaction: (body) => db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, workFence.epoch);
      return body(tx);
    }),
  };
  if (guard !== undefined) {
    const guardRefusal = await guarded.transaction((tx) => guard(tx));
    if (guardRefusal !== null) throw new StudioArtifactGuardRefused(guardRefusal);
  }
  const prepared = await prepareStudioArtifactWrite(guarded, write, consumedSharedAssets);
  const fences = await prepareStudioLayerRefusals(guarded, write.accountId, write.content === null ? [] : [{
    layer: { kind: "production", productionId: write.productionId }, artifactId: write.artifactId, type: write.type,
    baseRevision: write.baseRevision, content: write.content, author: write.author, origin: write.origin, summary: write.summary, lineage: write.lineage,
  }]);
  const createdAt = new Date((options.clock ?? Date.now)()).toISOString();
  return guarded.transaction(async (tx) => {
    const guardRefusal = await guard?.(tx);
    if (guardRefusal !== undefined && guardRefusal !== null) throw new StudioArtifactGuardRefused(guardRefusal);
    const revision = await prepareStudioArtifactRevision(tx, prepared, createdAt, workFence === null ? undefined : workFence.epoch);
    await assertStudioLayerRefusalsCurrent(tx, fences);
    if (options.guard !== undefined) await options.guard(tx);
    const ref = { artifactId: revision.record.artifactId, revision: revision.record.revision, digest: revision.record.digest };
    const provenance = audioSources === undefined ? null : { format: "studio-audio-plan-provenance-v1", plan: ref, inputs: audioSources };
    if (provenance !== null && readStudioAudioPlanProvenance(provenance, ref, revision.record.inputs) === null) refuse("invalid audio plan provenance");
    writePreparedStudioArtifactRevisions(tx, [revision], provenance === null ? [] : [{ path: studioAudioPlanProvenancePath(address, ref.revision, ref.digest), value: provenance, create: true }]);
    return revision.record;
  });
}

/** The current pointer of an artifact, or one revision of it with its content. Null when the artifact or revision does not exist. */
export async function readStudioArtifact(db: StateDatabase, address: StudioArtifactAddress): Promise<StudioArtifactRead | null> {
  const { accountId, productionId, artifactId } = address;
  const pointer = await db.get<StudioPointer>(studioArtifactPointerPath(accountId, productionId, artifactId));
  if (pointer === null) return null;
  if (!validateStudioPointer(pointer).valid) throw new StateValueIntegrityError("invalid artifact pointer");
  if (address.revision === undefined && studioPointerRemoved(pointer)) return null;
  const wanted = address.revision ?? pointer.revision;
  if (!Number.isSafeInteger(wanted) || wanted < 1 || wanted > pointer.revision) return null;
  const record = await db.get<StudioRevision>(studioArtifactRevisionPath(accountId, productionId, artifactId, wanted));
  if (record === null) throw new StateValueIntegrityError("artifact revision record missing");
  const valid = validateStudioRevision(record).valid;
  if (!valid || record.artifactId !== artifactId || record.revision !== wanted || (wanted === pointer.revision && record.digest !== pointer.digest)) {
    throw new StateValueIntegrityError("artifact revision record does not match its pointer");
  }
  if (studioPointerRemoved(record)) return null;
  const content = studioDocumentValidator(record.type) === undefined ? null : await loadJsonValueByDigest(db, studioProductionScope(accountId, productionId), "studio-document", record.digest);
  checkStoredDocument(record.type, content);
  return { pointer, revision: record, content };
}

/** Current artifacts of the production, with each selected type index verified against its pointers and records. */
export function loadStudioArtifacts(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, types: readonly ArtifactType[] = artifactTypeSchema.options): Promise<StudioArtifactSnapshot[]> {
  return loadSnapshots(db, address, types);
}

/** Collect evidence while reading the production's own revisions. Each binding attempt gets a fresh map. */
export async function loadStudioBindingArtifacts(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }) {
  const scratchGenerators = new Map<string, StudioScratchGenerator>();
  const artifacts = await loadSnapshots(db, address, artifactTypeSchema.options, scratchGenerators);
  return { artifacts, scratchGenerators };
}

async function loadSnapshots(db: StateDatabase, address: { readonly accountId: string; readonly productionId: string }, types: readonly ArtifactType[], scratchGenerators?: Map<string, StudioScratchGenerator>): Promise<StudioArtifactSnapshot[]> {
  const { accountId, productionId } = address;
  const valueOf = <T>(result: PromiseSettledResult<T>): T => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  };
  const indexes = await Promise.allSettled(types.map((type) =>
    Promise.resolve().then(() => db.get<StudioArtifactIndex>(studioArtifactIndexPath(accountId, productionId, type))),
  ));
  const byType = await Promise.allSettled(types.map(async (type, indexOfType) => {
    const index = valueOf(indexes[indexOfType]!);
    if (index === null) return [];
    if (index.format !== STUDIO_ARTIFACT_INDEX_FORMAT || index.type !== type) throw new StateValueIntegrityError("invalid artifact index");
    const artifacts = await Promise.allSettled(Object.keys(index.entries).sort().map(async (artifactId): Promise<StudioArtifactSnapshot> => {
      const entry = index.entries[artifactId];
      if (entry === undefined) throw new StateValueIntegrityError("artifact index entry missing");
      const [pointerResult, recordResult, contentResult] = await Promise.allSettled([
        Promise.resolve().then(() => db.get<StudioPointer>(studioArtifactPointerPath(accountId, productionId, artifactId))),
        Promise.resolve().then(() => db.get<StudioRevision>(studioArtifactRevisionPath(accountId, productionId, artifactId, entry.revision))),
        Promise.resolve().then(() => studioDocumentValidator(type) === undefined ? null : loadJsonValueByDigest(db, studioProductionScope(accountId, productionId), "studio-document", entry.digest)),
      ] as const);
      const pointer = valueOf(pointerResult);
      if (pointer === null || !validateStudioPointer(pointer).valid || pointer.type !== type || pointer.revision !== entry.revision || pointer.digest !== entry.digest) {
        throw new StateValueIntegrityError("artifact index is out of step with its pointer");
      }
      const record = valueOf(recordResult);
      if (record === null || !validateStudioRevision(record).valid || record.digest !== entry.digest) {
        throw new StateValueIntegrityError("artifact revision record missing or mismatched");
      }
      const content = valueOf(contentResult);
      checkStoredDocument(type, content);
      const boardIndex = type === "board" && artifactId === "board" ? await readStudioBoardIndex(db, address, entry.revision, entry.digest) : null;
      if (record.author.kind === "system" && record.author.component === "studio-records" && type === "board" && boardIndex === null) {
        throw new StateValueIntegrityError("board index sidecar is missing");
      }
      const recorded = type === "animatic" && artifactId === "animatic" ? await readStudioAnimaticEvidence(db, address, entry.revision, entry.digest) : null;
      if (record.author.kind === "system" && record.author.component === "studio.animatic" && type === "animatic" && recorded === null) {
        throw new StateValueIntegrityError("animatic evidence sidecar is missing");
      }
      const animatic = recorded === null ? null : await heldAnimaticEvidence(db, address, recorded);
      const voice = type === "voice-take" ? await voiceFacts(db, address, record) : undefined;
      if (scratchGenerators && type === "scratch-narration" && record.origin === "generation" && record.generator
        && record.type === type && record.artifactId === artifactId && record.revision === entry.revision) {
        scratchGenerators.set(artifactId, {
          revision: record.revision, digest: record.digest, provider: record.generator.provider, model: record.generator.model,
        });
      }
      const joined = type === "take" && record.inputs?.some((input) => input.artifactId.startsWith("voice-take/")) === true ? record.inputs.map((input) => ({ artifactId: input.artifactId, revision: input.revision, digest: input.digest })) : undefined;
      return {
        artifactId, type, revision: entry.revision, digest: entry.digest, content, inputDigest: record.inputDigest ?? null,
        ...(joined === undefined ? {} : { joined }), ...(boardIndex === null ? {} : { boardIndex }),
        ...(animatic === null ? {} : { animatic }), ...(voice === undefined ? {} : { voice }),
      };
    }));
    return artifacts.map((result) => valueOf(result));
  }));
  return byType.flatMap((result) => valueOf(result));
}

/**
 * Fences the production's artifact indexes and, when placed, the shared inputs and release approval it inherits.
 * A caller reads it beside its binding and again inside the transaction that commits work from that binding.
 */
export async function studioArtifactFence(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string }, skip?: ReadonlySet<ArtifactType>): Promise<string> {
  const entries: Record<string, StudioArtifactIndex["entries"]> = {};
  const types = skip === undefined ? artifactTypeSchema.options : artifactTypeSchema.options.filter((type) => !skip.has(type));
  const indexes = await Promise.allSettled(types.map((type) =>
    Promise.resolve().then(() => reader.get<StudioArtifactIndex>(studioArtifactIndexPath(address.accountId, address.productionId, type))),
  ));
  for (let i = 0; i < types.length; i++) {
    const result = indexes[i]!;
    if (result.status === "rejected") throw result.reason;
    if (result.value !== null) entries[types[i]!] = result.value.entries;
  }
  const storedProjects = await reader.get<unknown>(studioProjectsPath(address.accountId));
  if (storedProjects === null) return studioDigest(entries);
  const checked = validateStudioProjects(storedProjects);
  if (!checked.valid) throw new StateValueIntegrityError("invalid studio projects");
  const projects = checked.value;
  const placement = projects.placements.find((item) => item.productionId === address.productionId);
  if (placement === undefined) return studioDigest(entries);
  const chain = studioProjectChain(projects, placement.projectId);
  const layers = chain.map((project) => ({
    layer: { kind: "project" as const, projectId: project.projectId }, kind: project.kind,
  }));
  const shared = await Promise.all(layers.flatMap(({ layer, kind }) => sharedLayerTypes(kind).map(async (type) => ({
    layer, type, index: await reader.get<StudioArtifactIndex>(studioLayerArtifactIndexPath(address.accountId, layer, type)),
  }))));
  const freeze = await reader.get<unknown>(studioSharedFreezePath(address));
  const freezeCurrent = freeze !== null && await currentStudioSharedFreezeFrom(reader, address, freeze) !== null;
  return studioDigest({ entries, placement, chain, shared, freeze, freezeCurrent });
}
