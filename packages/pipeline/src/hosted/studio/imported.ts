/**
 * Imported productions (decision 0014, L-K 4.4): a production made elsewhere and kept as it was. It is read here, noted
 * and reviewed by its owner, and nothing about it changes, advances or spends. It is its own state kind, `imported-v1`
 * (imported-kind.ts): status `completed`, no budget record, no controller head. Its records, stage heads and index are
 * separate documents under `<production>/imported/`.
 *
 * This module writes an import (the importers call it) and reads one into the same views a studio production gives
 * (stage-view.ts dispatches here when the production is an import). A stage of an import is a projection over its records:
 * the owner's Accept or Send back is an ordinary stage call (recorded, starting nothing) and nothing reads it as a decision.
 */
import { createHash } from "node:crypto";
import { withArtifactScope } from "../../../../core/src/gcs-store.ts";
import type { Principal } from "../../../../core/src/studio/common.ts";
import {
  validateImportedIndex, validateImportedProductionState, validateImportedRecord, validateImportedStageHead,
  type ImportedIndex, type ImportedProductionState, type ImportedRecord, type ImportedSource, type ImportedStageHead, type StoredBlock,
} from "../../../../core/src/studio/imported-production.ts";
import { validateStudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import type { StageCall } from "../../../../core/src/studio/stage-call.ts";
import type { StudioStageDefinition, StudioStageFrame } from "../../../../core/src/studio/stage.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import {
  assertStateMutationBudget, canonicalStateJson, JSON_VALUE_PAGE_BYTES, JSON_VALUE_PUBLICATION_BATCH, loadJsonValue, publishJsonValue, StateValueIntegrityError, stateScopePath,
  type JsonValueRef, type StateScope,
} from "../state-values.ts";
import { studioAnchorWords } from "./anchors.ts";
import { studioPolicyPath, studioProductionScope, type StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isImportedState } from "./imported-kind.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import type { ImportObjectProbe } from "./import/object-probe.ts";
import { STUDIO_MEDIA_TYPES, studioMediaRef } from "./media-store.ts";
import { bytesMatchMediaType } from "./imported-bytes.ts";
import { importedRecordingHold } from "./imported-recordings.ts";
import { parseStudioIndex, STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "./production-index.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { calculateStudioPlacement, studioProjectsPath } from "./projects.ts";
import {
  noteStates, readStageCalls, readStageCallsHead, readStageNoteSends, readStageNotes, readStageNotesHead, readStageSourceFence,
  stageCallFence, stageCallState, stageViewDigest, studioStageBindingOf,
  type StudioNoteState, type StudioStageBinding, type StudioStageCallView, type StudioStageCallsHead, type StudioStageNotesHead, type StudioStageSourceFence,
} from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, type StudioStageRegistry, type StudioStageScope } from "./stage-registry.ts";
import {
  principalName, studioDayMonth, studioMoney,
  type StageId, type StageLink, type StageStamp, type StudioBlock, type StudioHomeView, type StudioProductionFrameView, type StudioRecordItem,
  type StudioSpendView, type StudioStageCall, type StudioStageMeasurement, type StudioStageNote, type StudioStageStatus, type StudioStageView,
  type StudioStageViewOptions, type StudioMadeBy,
} from "./stage-view.ts";
import { studioStarterPolicy } from "./starter.ts";
import { STUDIO_TITLE_FORMAT, parseStudioTitle, studioTitlePath } from "./title.ts";
import { StudioViewRefused } from "./views.ts";

/** The system that holds every record an import writes. */
const IMPORT_SYSTEM: Extract<Principal, { readonly kind: "system" }> = { kind: "system", component: "import" };
/** A record's text is shown at most this far; a longer one ends with where it continues. */
const RECORD_TEXT_LIMIT = 1024 * 1024;
const WRITE_BATCH = 32;
const IMPORTED_BASE = "imported";
const IMPORTED_STAGES = "importedStages";
const IMPORTED_RECORDS = "importedRecords";

export const IMPORTED_NOTHING = "The import has nothing for this stage.";
export const IMPORTED_BANNER_NOTE = "Nothing here can change or spend. A call you make here records your review and starts nothing.";

/** Why an import was refused before anything was written. */
export class ImportedWriteRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportedWriteRefused";
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Identity and paths
// ---------------------------------------------------------------------------------------------------------------------

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

function base32(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  return bits > 0 ? out + BASE32[(value << (5 - bits)) & 31] : out;
}

/** `imp-` and the first 26 base32 characters of the SHA-256 of the source's key: the same source is always the same production. */
export function importedProductionIdOf(sourceKey: string): string {
  return `imp-${base32(createHash("sha256").update(sourceKey, "utf8").digest()).slice(0, 26)}`;
}

/** What names a source for its identity: a later import of a newer revision or export updates the production, not a second one. */
export function importedSourceKeyOf(source: ImportedSource): string {
  return source.kind === "repository"
    ? `repository\n${source.path}`
    : `earlier-engine\n${source.accountEmail}\n${source.sourceKind}\n${source.sourceId}`;
}

/** `r-` and the first 24 hex characters of the SHA-256 of the record's source, a newline and its content digest. */
export function importedRecordIdOf(source: string, sha256: string): string {
  return `r-${createHash("sha256").update(`${source}\n${sha256}`, "utf8").digest("hex").slice(0, 24)}`;
}

/** Every path below is one document: the production document's four segments and one collection and document pair, so six. Firestore refuses any other count. */
export function importedIndexPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/${IMPORTED_BASE}/index`;
}
export function importedStageHeadPath(address: StudioAddress, stageId: StageId): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/${IMPORTED_STAGES}/${stageId}`;
}
export function importedRecordPath(address: StudioAddress, recordId: string): string {
  if (!/^r-[0-9a-f]{24}$/.test(recordId)) throw new StudioViewRefused("not_found", "record not found");
  return `${hostedProductionPath(address.accountId, address.productionId)}/${IMPORTED_RECORDS}/${recordId}`;
}

/** The words that name where an import came from. */
export function importedSourceWords(state: ImportedProductionState): string {
  const source = state.import.source;
  if (source.kind === "earlier-engine") return "the earlier hosted engine";
  return state.recordedAs === null ? "this repository's record" : `this repository's record of ${state.recordedAs}`;
}

// ---------------------------------------------------------------------------------------------------------------------
// Writing an import
// ---------------------------------------------------------------------------------------------------------------------

export interface ImportedRecordInput {
  readonly name: string;
  readonly kind: ImportedRecord["kind"];
  readonly source: string;
  readonly recordedAt: string | null;
  readonly mediaType: string;
  /** The file's bytes when it is a media file to keep; null for a document (its `content`) or a file the record only names. */
  readonly bytes: Uint8Array | null;
  readonly sha256: string;
  readonly size: number;
  /** A document's kept content (text as `{ "text": ... }`, JSON as parsed); null otherwise. */
  readonly content: Json | null;
  readonly durationSeconds: number | null;
  readonly summary: string;
  readonly views: readonly { readonly stageId: StageId; readonly blocks: readonly StoredBlock[] }[];
  readonly acceptance: ImportedRecord["acceptance"];
  readonly checks: ImportedRecord["checks"];
  readonly costMicros: number | null;
}

export interface ImportedProductionInput {
  readonly owner: StudioPerson;
  readonly title: string;
  readonly state: Omit<ImportedProductionState, "policyVersion">;
  readonly records: readonly ImportedRecordInput[];
  readonly media: StudioMediaStore | null;
  /** Reads the bucket's own objects, whatever grants exist: how a plan finds a body or marker that would refuse an upload. Omitted where the store has no bucket to read. */
  readonly objects?: ImportObjectProbe;
}

export type ImportedWriteOutcome = "created" | "unchanged" | "updated" | "planned";

/** What a write means to do with the account as it is now: make the production, replace the one this source made before, or leave it as it is. */
export type ImportedIntent = "create" | "replace" | "unchanged";

/** What a write holds, whatever its outcome: how many records, how many of them keep their content or bytes, and how many stages they fill. */
export interface ImportedWriteResult {
  readonly productionId: string;
  readonly outcome: ImportedWriteOutcome;
  readonly records: number;
  readonly held: number;
  readonly stages: number;
}

/**
 * What one production's import would do, whole: the same answer a dry run gives and a write acts on. `digest` is the SHA-256 (lowercase hex) of
 * the source, the owner's account, the production, the intent, the title and the ordered records and media bodies, so a plan that was
 * read and reviewed can be named, and a write can refuse to run any other.
 */
export interface ImportedPlan {
  readonly productionId: string;
  readonly accountId: string;
  readonly intent: ImportedIntent;
  readonly records: number;
  readonly held: number;
  readonly stages: number;
  readonly digest: string;
  /** How many media objects the plan read from the bucket (body and marker) for a conflict: 0 where the target has no bucket probe. */
  readonly probed: number;
}

/** A write that was asked to carry out a plan other than the one it computed: nothing was written. */
export class ImportedPlanChanged extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportedPlanChanged";
  }
}

/** The most records one stage of an import holds: the bound of a stage head (imported-production.schema.json), which every reader enforces. */
export const IMPORTED_STAGE_RECORD_LIMIT = 500;

/** What the publishing transaction also commits for a caller (the import's report and its verification state): counted in the plan's budget so a write cannot refuse for it. */
export interface ImportedReceipt {
  readonly path: string;
  readonly value: Json;
}
const RECEIPT_RESERVE_BYTES = 16 * 1024;

/**
 * What a write that did not finish left in the store. Firestore and the bucket cannot commit together, so staging cannot be undone: the material is
 * content-addressed, no reader or listing reaches it, and a later run reuses it.
 */
export interface StagedMaterial {
  readonly path: string;
  documents: number;
  pages: number;
  mediaBodies: number;
  records: number;
  /** The call in progress, and so the one that failed when the write stops: what may have left a partial write. */
  operation: string;
}

/** The publication's last step. It commits whole or not at all, so it leaves no partial write of its own. */
const PUBLISHING_TRANSACTION = "the publishing transaction";

export function stagedSentence(staged: StagedMaterial): string {
  const failed = staged.operation === PUBLISHING_TRANSACTION
    ? `${PUBLISHING_TRANSACTION} failed, and it commits whole or not at all`
    : `${staged.operation} failed and may have left a partial write`;
  return `Staging under ${staged.path}: ${failed}. Completed before it: ${staged.documents} record documents (${staged.pages} pages), ${staged.mediaBodies} media bodies, ${staged.records} records. Not an exact inventory: earlier runs may have staged more. None of it is visible to the owner, and a later run reuses it.`;
}

/** The publishing transaction, or a step before it, failed after material was staged. */
export class ImportedPublishFailed extends Error {
  constructor(readonly causeMessage: string, readonly staged: StagedMaterial) {
    super(`publication did not finish: ${causeMessage}. ${stagedSentence(staged)}`);
    this.name = "ImportedPublishFailed";
  }
}

const OWN_PLACEMENT = { client: { projectId: "own" }, part: null } as const;

/** A placement as the plan and the publishing transaction use it: the projects document it leaves, and whether that document must be written. */
interface PlannedPlacement {
  readonly projects: unknown;
  readonly changed: boolean;
}

/**
 * The reference publishJsonValue returns for a record's content, worked out without writing, with the mutation budget of every page batch and of the
 * manifest checked, so a plan refuses what publishing would refuse. publishPreparedImport checks the reference it publishes is this one.
 */
function plannedContentRef(scope: StateScope, value: Json): JsonValueRef {
  const scopePath = stateScopePath(scope);
  const data = Buffer.from(canonicalStateJson(value), "utf8");
  const digest = `sha256:${createHash("sha256").update(data).digest("hex")}`;
  const ref: JsonValueRef = { format: "json-pages-v1", kind: "imported-record", digest, bytes: data.length, pageCount: Math.ceil(data.length / JSON_VALUE_PAGE_BYTES) };
  for (let start = 0; start < ref.pageCount; start += JSON_VALUE_PUBLICATION_BATCH) {
    const pages = [];
    for (let ordinal = start; ordinal < Math.min(start + JSON_VALUE_PUBLICATION_BATCH, ref.pageCount); ordinal++) {
      const chunk = data.subarray(ordinal * JSON_VALUE_PAGE_BYTES, Math.min((ordinal + 1) * JSON_VALUE_PAGE_BYTES, data.length));
      pages.push({ format: "json-page-v1", scope: scopePath, kind: ref.kind, digest, ordinal, bytes: chunk.length, chunkDigest: `sha256:${createHash("sha256").update(chunk).digest("hex")}`, data: chunk.toString("base64") });
    }
    assertStateMutationBudget(pages);
  }
  assertStateMutationBudget([{ format: "json-pages-manifest-v1", scope: scopePath, ref }]);
  return ref;
}

function mediaKindOf(kind: ImportedRecord["kind"]): "image" | "video" | "audio" | null {
  return kind === "image" || kind === "video" || kind === "audio" ? kind : null;
}

async function writeBatches(db: StateDatabase, documents: readonly { readonly path: string; readonly value: Json }[], onWritten: (count: number) => void): Promise<void> {
  for (let start = 0; start < documents.length; start += WRITE_BATCH) {
    const batch = documents.slice(start, start + WRITE_BATCH);
    assertStateMutationBudget(batch.map((item) => item.value));
    await db.transaction(async (tx) => { for (const item of batch) tx.set(item.path, item.value); });
    onWritten(batch.length);
  }
}

/** Whether an import's index is valid and the account's listing names it: what a reader and the Productions page need before it counts as published. */
export async function isPublished(db: Pick<StateDatabase, "get">, address: StudioAddress): Promise<boolean> {
  const [index, listing] = await Promise.all([db.get<unknown>(importedIndexPath(address)), db.get<unknown>(studioIndexPath(address.accountId))]);
  return index !== null && validateImportedIndex(index).valid && listing !== null && parseStudioIndex(listing).some((entry) => entry.productionId === address.productionId);
}

/** Everything a plan worked out, kept so the write carries out exactly that. */
export interface PreparedImport {
  readonly plan: ImportedPlan;
  readonly input: ImportedProductionInput;
  readonly address: StudioAddress;
  readonly state: ImportedProductionState;
  readonly title: string;
  /** The production document as the plan read it, or null when there was none. */
  readonly existing: Production | null;
  readonly records: readonly ImportedRecord[];
  readonly heads: readonly ImportedStageHead[];
  readonly index: ImportedIndex;
  readonly policy: Json;
}

/**
 * Answers what an import would do and checks everything a write would check, reading and writing nothing: the state, every record (its stored
 * form, its pages, its media), every stage head, the held media against the bucket, the placement, and the size of every commit. A dry run
 * and a write both come through here, so a plan that is `planned` is a plan the write does not refuse for what it can see.
 */
export async function prepareImportedProduction(db: StateDatabase, input: ImportedProductionInput, options: { readonly clock: () => number }): Promise<PreparedImport> {
  const productionId = importedProductionIdOf(importedSourceKeyOf(input.state.import.source));
  const address: StudioAddress = { accountId: input.owner.accountId, productionId };
  const state = validateImportedProductionState({ ...input.state, policyVersion: 1 });
  if (!state.valid) throw new ImportedWriteRefused(`the import state is not valid: ${JSON.stringify(state.failures)}`);
  if (input.records.length === 0) throw new ImportedWriteRefused("an import holds at least one record");
  const title = input.title.trim();
  if (title.length === 0 || Buffer.byteLength(title, "utf8") > 200) throw new ImportedWriteRefused("an import's title is 1 to 200 bytes");

  const productionPath = hostedProductionPath(address.accountId, productionId);
  const existing = await db.get<Production>(productionPath);
  if (existing !== null && !isImportedState(existing.state)) throw new StateConflict("a production with this identity is not an import");
  const existingState = existing === null ? null : validateImportedProductionState(existing.state);
  if (existingState !== null && !existingState.valid) throw new StateValueIntegrityError("the stored import state is invalid");
  // The same source digest is unchanged only while the import is fully published: a production that is present and not listed, or has no index, is completed again.
  const published = existingState !== null && await isPublished(db, address);
  const intent: ImportedIntent = existingState === null ? "create"
    : existingState.value.import.sourceDigest === state.value.import.sourceDigest && published ? "unchanged" : "replace";

  // A stage head lists at most IMPORTED_STAGE_RECORD_LIMIT records (the schema's bound, which readers enforce): an import that would exceed it is
  // refused here, before any record, media file or head is written, so no index is ever committed that counts what a head cannot hold.
  // The exact head each stage would publish (the list readStageHead will read, duplicates included) is validated here with the reader's own
  // schema, so two records with one identity, or a stage over the bound, refuse the import before anything is staged.
  const registry = loadStudioStageRegistry();
  for (const stage of registry.inPhaseOrder) {
    const onStage = input.records.filter((item) => item.views.some((view) => view.stageId === stage.id));
    if (onStage.length === 0) continue;
    const recordIds = onStage.map((item) => importedRecordIdOf(item.source, item.sha256));
    const duplicate = onStage.find((item, at) => recordIds.indexOf(recordIds[at]!) !== at);
    if (duplicate !== undefined) throw new ImportedWriteRefused(`the stage ${stage.id} would list ${duplicate.name} twice: two records share a source and a digest`);
    if (recordIds.length > IMPORTED_STAGE_RECORD_LIMIT) throw new ImportedWriteRefused(`the stage ${stage.id} would hold ${recordIds.length} records, and a stage holds at most ${IMPORTED_STAGE_RECORD_LIMIT}`);
    const head = validateImportedStageHead({ schemaVersion: 1, format: "studio-imported-stage-v1", stageId: stage.id, version: 1, recordIds });
    if (!head.valid) throw new ImportedWriteRefused(`the stage ${stage.id} would publish a head the reader rejects: ${JSON.stringify(head.failures)}`);
  }

  const scope = studioProductionScope(address.accountId, productionId);
  const records: ImportedRecord[] = [];
  const mediaDigests: string[] = [];
  const unheld: string[] = [];
  let probed = 0;
  for (const item of input.records) {
    const recordId = importedRecordIdOf(item.source, item.sha256);
    const stages = [...new Set(item.views.map((view) => view.stageId))];
    let content: ImportedRecord["content"] = null;
    let held = false;
    let summary = item.summary;
    if (item.kind === "document" && item.content !== null) {
      const ref = plannedContentRef(scope, item.content);
      content = { format: "json-pages-v1", kind: "imported-record", digest: ref.digest, bytes: ref.bytes, pageCount: ref.pageCount };
      held = true;
    } else if (item.bytes !== null) {
      if (input.media === null || !STUDIO_MEDIA_TYPES.some((type) => type === item.mediaType)) {
        summary = `The studio does not keep files of this type (${item.mediaType}).`;
      } else if (!bytesMatchMediaType(item.mediaType, item.bytes)) {
        // The label is the earlier engine's; the bytes are what was exported. A file that is not what it says is named, never stored or served.
        summary = `The studio does not keep this file: its bytes are not ${item.mediaType}.`;
      } else {
        if (createHash("sha256").update(item.bytes).digest("hex") !== item.sha256) throw new ImportedWriteRefused(`the bytes of ${item.name} do not hash to its record`);
        held = true;
        mediaDigests.push(`sha256:${item.sha256}`);
        const digest = `sha256:${item.sha256}`;
        const granted = await input.media.stat(address, digest) !== null;
        if (granted) {
          // A body the account already holds is not uploaded again, so the plan counts it as held only if the bucket still has it whole.
          const found = input.media.checkIntegrity === undefined ? null : await input.media.checkIntegrity(address, digest);
          if (found === null || found.kind !== "matched" || found.bytes !== item.bytes.byteLength) {
            unheld.push(`${digest} (${found === null ? "the media store cannot check an object" : found.kind === "unavailable" ? found.reason : found.kind === "mismatch" ? "the object does not match its digest" : `the object is ${found.bytes} bytes, not ${item.bytes.byteLength}`})`);
          }
        } else if (intent === "unchanged") {
          // A published import is only verified, never written: a body it needs without its grant would be found after the run, not before it.
          unheld.push(`${digest} (the published import has no grant for it)`);
        }
        // The bucket is shared by every account: a body or marker can be there for another production or an interrupted attempt, with or without
        // this grant. One that conflicts would refuse the upload after the pages before it were written, and one that conflicts under a published
        // import would make its verification fail after the run, so it is looked for now, read-only, whatever the intent.
        if (input.objects !== undefined) {
          probed += 1;
          const conflict = await input.objects.conflict(digest, item.bytes, item.mediaType);
          if (conflict !== null) unheld.push(`${digest} (${conflict})`);
        }
      }
    }
    const record = validateImportedRecord({
      schemaVersion: 1, format: "studio-imported-record-v1", recordId, stages, name: item.name, kind: item.kind, source: item.source,
      recordedAt: item.recordedAt, bytes: item.size, sha256: item.sha256, mediaType: item.mediaType, held, content,
      durationSeconds: item.durationSeconds, summary, views: item.views.map((view) => ({ stageId: view.stageId, blocks: [...view.blocks] })),
      acceptance: item.acceptance, checks: [...item.checks], costMicros: item.costMicros,
    });
    if (!record.valid) throw new ImportedWriteRefused(`the record ${item.name} is not valid: ${JSON.stringify(record.failures)}`);
    records.push(record.value);
  }
  if (unheld.length > 0) throw new ImportedWriteRefused(`held media is not whole in the bucket, or conflicts with an object there, and nothing was written: ${unheld.join("; ")}`);
  for (let start = 0; start < records.length; start += WRITE_BATCH) assertStateMutationBudget(records.slice(start, start + WRITE_BATCH));

  const previousHeads = new Map<StageId, ImportedStageHead>();
  for (const stage of registry.inPhaseOrder) {
    const head = await readStageHead(db, address, stage.id);
    if (head !== null) previousHeads.set(stage.id, head);
  }
  const heads: ImportedStageHead[] = [];
  for (const stage of registry.inPhaseOrder) {
    const recordIds = records.filter((record) => record.stages.includes(stage.id)).map((record) => record.recordId);
    if (recordIds.length === 0) continue;
    const previous = previousHeads.get(stage.id);
    const same = previous !== undefined && previous.recordIds.length === recordIds.length && previous.recordIds.every((id, position) => id === recordIds[position]);
    heads.push({ schemaVersion: 1, format: "studio-imported-stage-v1", stageId: stage.id, version: previous === undefined ? 1 : same ? previous.version : previous.version + 1, recordIds });
  }
  const opensOn = heads[0]?.stageId;
  if (opensOn === undefined) throw new ImportedWriteRefused("an import holds at least one record on a stage");
  const index = validateImportedIndex({
    schemaVersion: 1, format: "studio-imported-index-v1", importId: input.state.import.importId, records: records.length, opensOn,
    stages: Object.fromEntries(heads.map((head) => [head.stageId, head.recordIds.length])),
  });
  if (!index.valid) throw new ImportedWriteRefused(`the import index is not valid: ${JSON.stringify(index.failures)}`);

  const at = new Date(options.clock()).toISOString();
  const policy = validateStudioPolicySnapshot({ ...studioStarterPolicy(productionId, input.owner, at), gates: [], createdBy: IMPORT_SYSTEM });
  if (!policy.valid) throw new StateValueIntegrityError(`the import policy is not valid: ${JSON.stringify(policy.failures)}`);

  if (intent !== "unchanged") {
    // What the publishing transaction will commit, sized and placed now, so a dry run meets the refusals a write would: the placement limit,
    // a listing or projects document that no longer fits, and a commit over the mutation budget.
    const [storedListing, storedProjects] = await Promise.all([db.get<unknown>(studioIndexPath(address.accountId)), db.get<unknown>(studioProjectsPath(address.accountId))]);
    const placed = calculateStudioPlacement(storedProjects, address, IMPORT_SYSTEM, OWN_PLACEMENT, null, { clock: options.clock });
    assertStateMutationBudget(publicationDocuments({ address, heads, index: index.value, title, state: state.value, clock: options.clock, storedListing, at, placed }).concat([policy.value as unknown as Json, { reserved: "x".repeat(RECEIPT_RESERVE_BYTES) }, { reserved: "pending verification" }]));
  }

  const held = records.filter((record) => record.held).length;
  const stages = new Set(input.records.flatMap((item) => item.views.map((view) => view.stageId))).size;
  const digest = createHash("sha256").update(canonicalStateJson({
    format: "studio-import-plan-v1", source: state.value.import.source as unknown as Json, sourceDigest: state.value.import.sourceDigest, accountId: address.accountId, productionId, intent, title,
    records: records.map((record) => ({ recordId: record.recordId, sha256: record.sha256, held: record.held })), media: mediaDigests,
  }), "utf8").digest("hex");
  return {
    plan: { productionId, accountId: address.accountId, intent, records: records.length, held, stages, digest, probed },
    input, address, state: state.value, title, existing, records, heads, index: index.value, policy: policy.value as unknown as Json,
  };
}

/** The documents the publishing transaction commits besides the placement and the caller's receipt: heads, index, title, production and listing. */
function publicationDocuments(parts: {
  readonly address: StudioAddress; readonly heads: readonly ImportedStageHead[]; readonly index: ImportedIndex; readonly title: string; readonly state: ImportedProductionState;
  readonly clock: () => number; readonly storedListing: unknown; readonly at: string; readonly placed: PlannedPlacement;
}): Json[] {
  const { address } = parts;
  const entries = parts.storedListing === null ? [] : parseStudioIndex(parts.storedListing);
  const next: Production = { id: address.productionId, revision: 0, status: "completed", state: parts.state as unknown as Json, updatedAtMs: parts.clock() };
  const listing = entries.some((entry) => entry.productionId === address.productionId)
    ? [] : [{ format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId: address.productionId, createdAt: parts.at }] }];
  return [
    ...parts.heads.map((head) => head as unknown as Json),
    parts.index as unknown as Json, { format: STUDIO_TITLE_FORMAT, title: parts.title }, next as unknown as Json, ...listing as unknown as Json[],
    ...(parts.placed.changed ? [parts.placed.projects as unknown as Json] : []),
  ];
}

/** What names the production document a plan was made against: its revision and the import it holds, or nothing when it is absent or is not a valid import. */
function stampOf(production: Production | null): string | null {
  if (production === null) return null;
  const state = validateImportedProductionState(production.state);
  return `${production.revision}\n${state.valid ? `${state.value.import.importId}\n${state.value.import.sourceDigest}` : "not an import"}`;
}

function resultOf(plan: ImportedPlan, outcome: ImportedWriteOutcome): ImportedWriteResult {
  return { productionId: plan.productionId, outcome, records: plan.records, held: plan.held, stages: plan.stages };
}

/**
 * Carries out a prepared import. Order is what keeps a half-written import from showing: records, then one transaction that moves everything
 * a reader follows together: the owner's policy, the stage heads, the index that counts them, the title, the production, its place in the
 * account's listing and its project placement, and the caller's receipt. A reader sees the previous snapshot or this one, never a head that
 * disagrees with its index, a production that is not listed, or a placement that has no production. (A stage that no longer has records keeps
 * its old head document, which the new index does not count.) The transaction reads the live state again and refuses what the plan assumed.
 */
export async function publishPreparedImport(db: StateDatabase, prepared: PreparedImport, options: { readonly clock: () => number; readonly expectedPlan?: string; readonly receipt?: readonly ImportedReceipt[]; readonly staging?: StateDatabase }): Promise<ImportedWriteResult> {
  const { plan, address } = prepared;
  if (options.expectedPlan !== undefined && options.expectedPlan !== plan.digest) throw new ImportedPlanChanged(`the plan is ${plan.digest}, not the ${options.expectedPlan} that was reviewed; nothing was written`);
  if (plan.intent === "unchanged") return resultOf(plan, "unchanged");
  const staged: StagedMaterial = { path: hostedProductionPath(address.accountId, address.productionId), documents: 0, pages: 0, mediaBodies: 0, records: 0, operation: "the first staging call" };
  try {
    await stageAndPublish(db, options.staging ?? db, prepared, options, staged);
  } catch (error) {
    // Firestore and the bucket cannot commit together, so what the failed call and the calls before it staged stays: it is named, and a later run reuses it.
    throw new ImportedPublishFailed(error instanceof Error ? error.message : String(error), staged);
  }
  return resultOf(plan, plan.intent === "create" ? "created" : "updated");
}

/** `staging` is the database the unpublished material goes through: not the live feed's wrapper, so staging writes no `live/head` for a production nobody can see. The publishing transaction goes through `db`. */
async function stageAndPublish(db: StateDatabase, staging: StateDatabase, prepared: PreparedImport, options: { readonly clock: () => number; readonly receipt?: readonly ImportedReceipt[] }, staged: StagedMaterial): Promise<void> {
  const { input, address, state, title, existing, records, heads, index } = prepared;
  const productionId = address.productionId;
  const scope = studioProductionScope(address.accountId, productionId);
  const productionPath = hostedProductionPath(address.accountId, productionId);
  const at = new Date(options.clock()).toISOString();

  // Records are content-addressed (an id is its source and digest), so writing them first changes nothing a reader follows.
  for (const item of input.records) {
    if (item.kind === "document" && item.content !== null) {
      staged.operation = `the pages and manifest of the record document ${item.name.slice(0, 60)}`;
      const ref = await publishJsonValue(staging, scope, "imported-record", item.content);
      staged.documents += 1;
      staged.pages += ref.pageCount;
      const record = records.find((candidate) => candidate.recordId === importedRecordIdOf(item.source, item.sha256))!;
      if (record.content === null || record.content.digest !== ref.digest || record.content.bytes !== ref.bytes || record.content.pageCount !== ref.pageCount) throw new StateValueIntegrityError(`the published content of ${item.name} is not the planned content`);
    } else if (item.bytes !== null) {
      const record = records.find((candidate) => candidate.recordId === importedRecordIdOf(item.source, item.sha256))!;
      if (!record.held) continue;
      staged.operation = `the media body, marker, metadata and grant of ${item.name.slice(0, 60)}`;
      const media = input.media!;
      const bytes = item.bytes;
      const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.put({ ...address, unitId: "import", operation: input.state.import.importId }, bytes, item.mediaType));
      staged.mediaBodies += 1;
      if (stored.digest !== `sha256:${item.sha256}`) throw new ImportedWriteRefused(`the bytes of ${item.name} do not hash to its record`);
    }
  }
  staged.operation = "the batched writes of the record documents";
  await writeBatches(staging, records.map((record) => ({ path: importedRecordPath(address, record.recordId), value: record as unknown as Json })), (written) => { staged.records += written; });
  staged.operation = PUBLISHING_TRANSACTION;
  const listingPath = studioIndexPath(address.accountId);
  const projectsPath = studioProjectsPath(address.accountId);
  await db.transaction(async (tx) => {
    const current = await tx.get<Production>(productionPath);
    const [storedListing, storedProjects] = await Promise.all([tx.get<unknown>(listingPath), tx.get<unknown>(projectsPath)]);
    // What the plan assumed of the live state: the production was absent, or was this import, as it read it.
    if (stampOf(current) !== stampOf(existing)) throw new StateConflict("the production changed after the import was planned; nothing was published");
    const placed = calculateStudioPlacement(storedProjects, address, IMPORT_SYSTEM, OWN_PLACEMENT, null, { clock: options.clock });
    const documents = [
      ...heads.map((head) => ({ path: importedStageHeadPath(address, head.stageId), value: head as unknown as Json })),
      { path: importedIndexPath(address), value: index as unknown as Json },
      { path: studioTitlePath(address.accountId, productionId), value: { format: STUDIO_TITLE_FORMAT, title } },
    ];
    const next: Production = { id: productionId, revision: 0, status: "completed", state: state as unknown as Json, updatedAtMs: options.clock() };
    const entries = storedListing === null ? [] : parseStudioIndex(storedListing);
    const listing = entries.some((entry) => entry.productionId === productionId)
      ? null : { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId, createdAt: at }] };
    const receipts = options.receipt ?? [];
    assertStateMutationBudget([...documents.map((item) => item.value), next, ...(listing === null ? [] : [listing]), ...(placed.changed ? [placed.projects] : []), ...(current === null ? [prepared.policy] : []), ...receipts.map((item) => item.value)]);
    for (const item of documents) tx.set(item.path, item.value);
    if (current === null) tx.create(productionPath, next); else tx.set(productionPath, next);
    // The owner's policy is written here and only when the root is absent, so a policy an earlier failed run left is replaced by this plan's, never read.
    if (current === null) tx.set(studioPolicyPath(address.accountId, productionId, 1), prepared.policy);
    if (listing !== null) tx.set(listingPath, listing);
    if (placed.changed) { if (storedProjects === null) tx.create(projectsPath, placed.projects); else tx.set(projectsPath, placed.projects); }
    for (const item of receipts) tx.set(item.path, item.value);
  });
}

/**
 * Writes an import, or answers what it would write (`dryRun`). The same source digest writes nothing (`unchanged`); a different one
 * rewrites the index, the stage heads and the records and updates `state.import` (`updated`): notes and calls stay, and
 * their bindings go out of date as on any production. A dry run and a write plan the same way (prepareImportedProduction); a write that is
 * given `expectedPlan` runs only that plan and writes nothing otherwise.
 */
export async function writeImportedProduction(db: StateDatabase, input: ImportedProductionInput, options: { readonly clock: () => number; readonly dryRun: boolean; readonly expectedPlan?: string; readonly receipt?: readonly ImportedReceipt[] }): Promise<ImportedWriteResult> {
  const prepared = await prepareImportedProduction(db, input, { clock: options.clock });
  if (options.dryRun) return resultOf(prepared.plan, "planned");
  return publishPreparedImport(db, prepared, { clock: options.clock, ...(options.expectedPlan === undefined ? {} : { expectedPlan: options.expectedPlan }), ...(options.receipt === undefined ? {} : { receipt: options.receipt }) });
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading an import
// ---------------------------------------------------------------------------------------------------------------------

async function readStageHead(reader: Pick<StateTransaction, "get">, address: StudioAddress, stageId: StageId): Promise<ImportedStageHead | null> {
  const stored = await reader.get<unknown>(importedStageHeadPath(address, stageId));
  if (stored === null) return null;
  const head = validateImportedStageHead(stored);
  if (!head.valid || head.value.stageId !== stageId) throw new StateValueIntegrityError(`the imported stage ${stageId} is invalid`);
  return head.value;
}

async function readRecord(reader: Pick<StateTransaction, "get">, address: StudioAddress, recordId: string): Promise<ImportedRecord> {
  const stored = await reader.get<unknown>(importedRecordPath(address, recordId));
  const record = validateImportedRecord(stored);
  if (!record.valid || record.value.recordId !== recordId) throw new StateValueIntegrityError(`the imported record ${recordId} is missing or invalid`);
  return record.value;
}

interface StageProjection {
  readonly definition: StudioStageDefinition;
  readonly notApplicable: StudioStageFrame["notApplicable"][number] | null;
  readonly head: ImportedStageHead | null;
  readonly records: readonly ImportedRecord[];
  readonly binding: StudioStageBinding;
  readonly callsHead: StudioStageCallsHead | null;
  readonly calls: readonly StageCall[];
  readonly current: StageCall | null;
  readonly version: number | null;
  readonly status: StudioStageStatus;
}

interface Projection {
  readonly state: ImportedProductionState;
  readonly title: string;
  readonly index: ImportedIndex;
  readonly registry: StudioStageRegistry;
  readonly scope: StudioStageScope;
  readonly stages: ReadonlyMap<StageId, StageProjection>;
}

const recordsLine = (count: number): string => `${count} imported ${count === 1 ? "record" : "records"}`;

function latestAcceptance(records: readonly ImportedRecord[]): NonNullable<ImportedRecord["acceptance"]> | null {
  let latest: NonNullable<ImportedRecord["acceptance"]> | null = null;
  for (const record of records) if (record.acceptance !== null && (latest === null || record.acceptance.at > latest.at)) latest = record.acceptance;
  return latest;
}

/** The status of one stage of an import: first match, with W1's words where a call has been made. */
function statusOf(input: {
  readonly notApplicable: StageProjection["notApplicable"]; readonly records: readonly ImportedRecord[]; readonly current: StageCall | null;
  readonly person: StudioPerson; readonly timeZone: string;
}): StudioStageStatus {
  const result = (stamp: StageStamp, word: string, line = ""): StudioStageStatus => ({ stamp, word, line, links: [], engine: null });
  if (input.notApplicable !== null) return result("pending", "Not needed");
  if (input.current !== null) {
    if (input.current.call === "accept") {
      const who = input.current.actor.accountId === input.person.accountId ? "you" : "a person";
      return result("passed", "Accepted", `Accepted by ${who}, ${studioDayMonth(input.current.createdAt, input.timeZone)}`);
    }
    return result("held", "Sent back", "Waiting for a new version");
  }
  const accepted = latestAcceptance(input.records);
  if (accepted !== null) return result("passed", "Accepted", `Accepted before import on ${studioDayMonth(accepted.at, input.timeZone)}`);
  if (input.records.length > 0) return result("waiting_human", "Imported", recordsLine(input.records.length));
  return result("pending", "Not started", IMPORTED_NOTHING);
}

function bindingOf(stage: { readonly head: ImportedStageHead | null; readonly records: readonly ImportedRecord[] }): StudioStageBinding {
  return studioStageBindingOf(stage.head === null ? [] : stage.records.map((record) => ({
    artifactId: `imported/${record.recordId}`, revision: stage.head!.version, digest: `sha256:${record.sha256}`,
  })), []);
}

async function projectOnce(db: StateDatabase, address: StudioAddress, person: StudioPerson, timeZone: string): Promise<Projection> {
  // The production, its index and the heads the index counts are read in one transaction, so a publish committed between the reads cannot
  // pair the previous index with a new head. Records are content-addressed and stay readable, so they and the calls are read after it.
  const registry = loadStudioStageRegistry();
  const snapshot = await db.transaction(async (tx) => {
    const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (production === null || !isImportedState(production.state)) throw new StudioViewRefused("not_found", "studio production not found");
    const checked = validateImportedProductionState(production.state);
    if (!checked.valid) throw new StateValueIntegrityError("the imported production state is invalid");
    const [storedTitle, storedIndex] = await Promise.all([tx.get<unknown>(studioTitlePath(address.accountId, address.productionId)), tx.get<unknown>(importedIndexPath(address))]);
    if (storedTitle === null) throw new StateValueIntegrityError("the imported production has no title record");
    const counted = validateImportedIndex(storedIndex);
    if (!counted.valid) throw new StateValueIntegrityError("the imported production has no valid index");
    const heads = new Map<StageId, ImportedStageHead | null>();
    for (const base of registry.inPhaseOrder) heads.set(base.id, (counted.value.stages[base.id] ?? 0) === 0 ? null : await readStageHead(tx, address, base.id));
    return { state: checked.value, storedTitle, index: counted.value, heads };
  });
  const { state, storedTitle, index, heads } = snapshot;
  const scope: StudioStageScope = { medium: state.medium, form: state.form, story: state.story, seriesId: null };
  const stages = new Map<StageId, StageProjection>();
  await Promise.all(registry.inPhaseOrder.map(async (base) => {
    const { definition, notApplicable } = effectiveStageDefinition(registry, base.id, scope);
    const counted = index.stages[base.id] ?? 0;
    const head = heads.get(base.id) ?? null;
    if (counted > 0 && (head === null || head.recordIds.length !== counted)) throw new StateValueIntegrityError(`the imported stage ${base.id} disagrees with its index`);
    const records = head === null ? [] : await Promise.all(head.recordIds.map((id) => readRecord(db, address, id)));
    for (const record of records) if (!record.stages.includes(base.id)) throw new StateValueIntegrityError(`the imported record ${record.recordId} is not on ${base.id}`);
    const binding = bindingOf({ head, records });
    const callsHead = head === null ? null : await readStageCallsHead(db, address, base.id);
    const calls = callsHead === null ? [] : await readStageCalls(db, address, base.id, callsHead);
    const current = stageCallState(calls, binding.digest);
    stages.set(base.id, {
      definition, notApplicable, head, records, binding, callsHead, calls, current, version: head?.version ?? null,
      status: statusOf({ notApplicable, records, current, person, timeZone }),
    });
  }));
  return { state, title: parseStudioTitle(storedTitle), index, registry, scope, stages };
}

/**
 * Reads the projection. A view is not a snapshot: what a call or a note writes is fenced in its own transaction against
 * the source, call and note heads the view carried, so a stage that moved after this read refuses with `view_changed`.
 */
async function withProjection<T>(db: StateDatabase, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions, build: (projection: Projection, timeZone: string) => Promise<T>): Promise<T> {
  if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioViewRefused("not_found", "studio production not found");
  let timeZone = options.timeZone || "UTC";
  try { new Intl.DateTimeFormat("en-GB", { timeZone }); } catch { timeZone = "UTC"; }
  return build(await projectOnce(db, address, person, timeZone), timeZone);
}

function linkOf(projection: Projection, id: StageId): StageLink {
  const stage = projection.stages.get(id);
  if (stage === undefined) throw new StateValueIntegrityError(`unknown stage ${id}`);
  return { id, label: stage.definition.label };
}
function statusLinkOf(projection: Projection, id: StageId): StageLink & { readonly stamp: StageStamp; readonly word: string } {
  const stage = projection.stages.get(id)!;
  return { ...linkOf(projection, id), stamp: stage.status.stamp, word: stage.status.word };
}

/** Every amount of an import is what it cost before: nothing here spends, reserves or has a limit. */
function spendOf(state: ImportedProductionState): StudioSpendView {
  const spent = state.import.costMicros ?? 0;
  const line = spent > 0 ? `${studioMoney(spent)} spent on record. Imported productions cannot spend.` : "No cost on record. Imported productions cannot spend.";
  return { spentMicros: spent, reservedMicros: 0, budgetMicros: null, leftMicros: null, line };
}

/**
 * What Production settings says of an import: its validated state, its title, and the spend line its frame carries. It
 * reads the production document and the title alone, not the records, so the page is cheap and needs no person.
 */
export async function readImportedSettingsSource(db: StateDatabase, address: StudioAddress): Promise<{ readonly state: ImportedProductionState; readonly title: string; readonly spend: StudioSpendView }> {
  const [production, storedTitle] = await Promise.all([
    db.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    db.get<unknown>(studioTitlePath(address.accountId, address.productionId)),
  ]);
  if (production === null || !isImportedState(production.state)) throw new StudioViewRefused("not_found", "studio production not found");
  const state = validateImportedProductionState(production.state);
  if (!state.valid) throw new StateValueIntegrityError("the imported production state is invalid");
  if (storedTitle === null) throw new StateValueIntegrityError("the imported production has no title record");
  return { state: state.value, title: parseStudioTitle(storedTitle), spend: spendOf(state.value) };
}

function scopeOf(projection: Projection): string {
  const form = projection.state.form === null ? null : projection.registry.frame.formWords[projection.state.form];
  return form === null ? "Imported" : `${form} · Imported`;
}

function frameOf(projection: Projection, address: StudioAddress): StudioProductionFrameView {
  return {
    viewer: { kind: "owner" }, productionId: address.productionId, title: projection.title, scope: scopeOf(projection),
    waiting: projection.index.opensOn, spend: spendOf(projection.state), paused: false, followOn: 0,
    imported: { sourceWords: importedSourceWords(projection.state), importedAt: projection.state.import.importedAt },
    phases: projection.registry.frame.phases.map((phase, number) => ({
      id: phase.id, name: phase.name, number: String(number + 1).padStart(2, "0"),
      stages: phase.stages.map((id) => ({ ...statusLinkOf(projection, id), purpose: projection.stages.get(id)!.definition.purpose })),
    })),
  };
}

export function readImportedProductionFrame(db: StateDatabase, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions): Promise<StudioProductionFrameView> {
  return withProjection(db, address, person, options, async (projection) => frameOf(projection, address));
}

export function readImportedHomeItem(db: StateDatabase, address: StudioAddress, person: StudioPerson, options: StudioStageViewOptions): Promise<StudioHomeView["items"][number]> {
  return withProjection(db, address, person, options, async (projection) => {
    const form = projection.state.form;
    return {
      productionId: address.productionId, title: projection.title, form, formWord: form === null ? "" : projection.registry.frame.formWords[form],
      scope: scopeOf(projection), waiting: statusLinkOf(projection, projection.index.opensOn), followOn: 0, spend: spendOf(projection.state),
    };
  });
}

function pauseLine(number: number, frames: number): string {
  return `Pause after line ${number}: ${frames} ${frames === 1 ? "frame" : "frames"}.`;
}

/** A record's stored view for one stage, as the blocks the stage page draws. */
function blocksOf(address: StudioAddress, stageId: StageId, version: number, record: ImportedRecord): readonly StudioBlock[] {
  const view = record.views.find((item) => item.stageId === stageId);
  if (view === undefined) return [];
  return view.blocks.map((block): StudioBlock => {
    switch (block.type) {
      case "page": {
        let number = 0;
        return {
          type: "page", artifactId: null, revision: null, note: block.note,
          scenes: block.scenes.map((scene) => ({
            id: scene.id, heading: scene.heading, purpose: scene.purpose,
            lines: scene.lines.map((line) => {
              number += 1;
              return { id: line.id, beatId: line.beatId, text: line.text, path: `/lines/${number - 1}/text`, hold: line.hold === null ? null : { frames: line.hold.frames, intent: line.hold.intent, line: pauseLine(number, line.hold.frames) } };
            }),
          })),
        };
      }
      case "sketch":
        return {
          type: "sketch", shotId: block.shotId, caption: block.caption,
          media: studioMediaRef({ productionId: address.productionId, stageId, artifactId: `imported/${record.recordId}`, revision: version, digest: block.media.digest, kind: "image" }),
        };
      case "source":
        return { type: "source", entries: block.entries.map((entry) => ({ ...entry, note: null })) };
      default:
        return block;
    }
  });
}

function recordItemOf(address: StudioAddress, stageId: StageId, version: number, record: ImportedRecord): StudioRecordItem {
  const mediaKind = mediaKindOf(record.kind);
  const playbackHold = record.held ? importedRecordingHold({ kind: record.kind, mediaType: record.mediaType }) : null;
  return {
    recordId: record.recordId, name: record.name, kind: record.kind, summary: record.summary, recordedAt: record.recordedAt, held: record.held,
    media: record.held && mediaKind !== null && playbackHold === null ? studioMediaRef({ productionId: address.productionId, stageId, artifactId: `imported/${record.recordId}`, revision: version, digest: `sha256:${record.sha256}`, kind: mediaKind }) : null,
    playbackHold,
    durationSeconds: record.durationSeconds,
    textUrl: record.held && record.content !== null ? `/api/studio/productions/${encodeURIComponent(address.productionId)}/stages/${encodeURIComponent(stageId)}/imported/${record.recordId}` : null,
  };
}

function madeByOf(projection: Projection): StudioMadeBy {
  return { maker: { kind: "system", label: "Imported", line: `Imported from ${importedSourceWords(projection.state)}.` }, at: projection.state.import.importedAt };
}

function measurementsOf(records: readonly ImportedRecord[], timeZone: string): StudioStageMeasurement[] {
  return records.flatMap((record) => record.checks.map((check): StudioStageMeasurement => ({
    lead: check.label, value: check.detail, tool: "Recorded check", status: check.status,
    detail: {
      command: null, input: [record.name], sha256: `sha256:${record.sha256}`, values: null, ran: record.recordedAt,
      ranWhen: record.recordedAt === null ? null : studioDayMonth(record.recordedAt, timeZone),
      note: "Recorded before import. The studio did not run it.",
      record: { instrument: "import", check: null, planRevision: null, notRequiredFor: null },
    },
  })));
}

async function notesOf(db: StateDatabase, person: StudioPerson, options: StudioStageViewOptions, notes: readonly StudioNoteState[], timeZone: string): Promise<StudioStageNote[]> {
  return Promise.all(notes.map(async ({ note, answer, state }): Promise<StudioStageNote> => {
    const [author, answerAuthor] = await Promise.all([
      principalName(db, person, note.author, options.reads.agentGrants),
      answer === null ? Promise.resolve(null) : principalName(db, person, answer.author, options.reads.agentGrants),
    ]);
    return {
      id: note.id, author, createdAt: note.createdAt, when: studioDayMonth(note.createdAt, timeZone), body: note.body, madeOn: note.madeOn.version,
      anchor: note.anchor, anchorWords: studioAnchorWords(note.anchor, { lineText: () => null }), pointsAt: null, pointsAtLine: null,
      unansweredIn: null, unansweredLine: null, mayAnswer: state === "open" || state === "sent", state,
      answer: answer === null || answerAuthor === null ? null : { author: answerAuthor, body: answer.body, createdAt: answer.createdAt, when: studioDayMonth(answer.createdAt, timeZone), version: answer.version },
      mayWithdraw: note.author.accountId === person.accountId && (state === "open" || state === "sent"),
    };
  }));
}

function callOf(projection: Projection, stage: StageProjection, person: StudioPerson, options: StudioStageViewOptions, nextLink: StageLink | null): StudioStageCall {
  const question = stage.definition.question;
  if (stage.notApplicable !== null) {
    const go = stage.notApplicable.go === null ? null : linkOf(projection, stage.notApplicable.go);
    return { kind: "not_applicable", text: stage.notApplicable.text, go, next: nextLink, links: [] };
  }
  if (stage.current !== null) {
    const by = stage.current.actor.accountId === person.accountId ? "you" : "a person";
    return { kind: "made", outcome: stage.current.call === "accept" ? "accepted" : "sent_back", by, at: stage.current.createdAt, line: stage.status.line, passkey: false, question, next: nextLink, links: [] };
  }
  const accepted = latestAcceptance(stage.records);
  if (accepted !== null) {
    return { kind: "made", outcome: "accepted", by: accepted.by, at: accepted.at, line: stage.status.line, passkey: false, question, next: nextLink, links: [] };
  }
  if (stage.records.length > 0) {
    return {
      kind: "decide", question, starts: null,
      accept: { label: stage.definition.accept, enabled: true, why: null, whyLinks: [], passkey: false, hasPasskey: options.hasPasskey },
      sendBack: { enabled: true, passkey: false }, invite: null, links: [],
    };
  }
  const opens = projection.index.opensOn;
  return { kind: "waiting", line: IMPORTED_NOTHING, question: null, target: opens === stage.definition.id ? null : linkOf(projection, opens), invite: null, links: [] };
}

function callViewOf(stage: StageProjection, source: StudioStageSourceFence, notesHead: StudioStageNotesHead | null, notes: readonly StudioNoteState[]): StudioStageCallView {
  const status = stage.status;
  return {
    stageId: stage.definition.id, decisionStage: false, waiting: status.stamp === "waiting_human", version: stage.version, binding: stage.binding,
    imported: true,
    viewDigest: stageViewDigest({ binding: stage.binding, status, notes, current: stage.current, decisionViewDigest: null }),
    fence: stageCallFence(stage.binding, stage.callsHead, notesHead, source),
  };
}

interface StageNoteRead {
  readonly notesHead: StudioStageNotesHead | null;
  readonly notes: readonly StudioNoteState[];
}

async function stageNotes(db: StateDatabase, address: StudioAddress, projection: Projection, stage: StageProjection): Promise<StageNoteRead> {
  const notesHead = await readStageNotesHead(db, address, stage.definition.id);
  const records = await readStageNotes(db, address, stage.definition.id, notesHead);
  const sends = await readStageNoteSends(db, address, stage.definition.id, stage.calls, projection.scope);
  return { notesHead, notes: noteStates(records.filter(({ note }) => note.target === undefined), sends) };
}

export function readImportedStageCallView(db: StateDatabase, address: StudioAddress, person: StudioPerson, stageId: StageId, options: StudioStageViewOptions): Promise<StudioStageCallView> {
  return withProjection(db, address, person, options, async (projection) => {
    const stage = projection.stages.get(stageId);
    if (stage === undefined) throw new StudioViewRefused("not_found", "stage not found");
    const [source, { notesHead, notes }] = await Promise.all([readStageSourceFence(db, address), stageNotes(db, address, projection, stage)]);
    return callViewOf(stage, source, notesHead, notes);
  });
}

export function readImportedStageView(db: StateDatabase, address: StudioAddress, person: StudioPerson, stageId: StageId, options: StudioStageViewOptions): Promise<StudioStageView> {
  return withProjection(db, address, person, options, async (projection, timeZone) => {
    const stage = projection.stages.get(stageId);
    if (stage === undefined) throw new StudioViewRefused("not_found", "stage not found");
    const registry = projection.registry;
    const { notesHead, notes } = await stageNotes(db, address, projection, stage);
    const source = await readStageSourceFence(db, address);
    const callView = callViewOf(stage, source, notesHead, notes);
    const phaseIndex = registry.frame.phases.findIndex((phase) => phase.stages.includes(stageId));
    const phase = registry.frame.phases[phaseIndex];
    if (phase === undefined) throw new StateValueIntegrityError("the stage has no phase");
    const position = registry.inPhaseOrder.findIndex((item) => item.id === stageId);
    const nextId = registry.inPhaseOrder[position + 1]?.id;
    const next = nextId === undefined ? null : linkOf(projection, nextId);
    const version = stage.version;
    const blocks: StudioBlock[] = [];
    let made: StudioStageView["made"];
    if (stage.notApplicable !== null) {
      made = { kind: "not_applicable", text: stage.notApplicable.text };
    } else if (stage.records.length === 0 || version === null) {
      made = { kind: "nothing", text: IMPORTED_NOTHING };
    } else {
      for (const record of stage.records) blocks.push(...blocksOf(address, stageId, version, record));
      blocks.push({ type: "records", records: stage.records.map((record) => recordItemOf(address, stageId, version, record)) });
      made = { kind: "document", madeBy: madeByOf(projection), blocks };
    }
    const inputs = stage.definition.inputs[0] === "*" ? "every" as const
      : stage.definition.inputs.filter((id): id is StageId => id !== "*").map((id) => statusLinkOf(projection, id));
    const feeds = registry.inPhaseOrder.filter((other) => other.id !== stageId
      && projection.stages.get(other.id)!.definition.inputs.some((input) => input === stageId || input === "*")).map((other) => statusLinkOf(projection, other.id));
    const importedAt = projection.state.import.importedAt;
    return {
      viewer: { kind: "owner" }, productionId: address.productionId, productionTitle: projection.title,
      stage: {
        id: stageId, label: stage.definition.label, phase: { id: phase.id, name: phase.name, number: String(phaseIndex + 1).padStart(2, "0") },
        craft: stage.definition.craft, purpose: stage.definition.purpose, question: stage.definition.question, kind: stage.definition.kind,
      },
      status: stage.status, version, call: callOf(projection, stage, person, options, next), made, candidate: null, madeWhen: null, inherited: [], share: null, change: null,
      notes: await notesOf(db, person, options, notes, timeZone), tools: measurementsOf(stage.records, timeZone), agents: [],
      empty: { tools: "No check was recorded for this stage.", agents: stage.definition.empty.agents ?? "No agent has read this stage." },
      versions: version === null ? [] : [{ version, date: importedAt, when: studioDayMonth(importedAt, timeZone), summary: `Imported from ${importedSourceWords(projection.state)}`, by: "Imported", origin: "import", proposalId: null }],
      inputs, feeds, spend: spendOf(projection.state), costNote: null, costEmpty: "What this production cost before import is on Production settings.", cost: [],
      files: stage.records.filter((record) => record.held).map((record) => ({ name: record.name, bytes: record.bytes, sha256: `sha256:${record.sha256}` })),
      delivery: null,
      detailsNote: stage.definition.detailsNote ?? [], next, viewDigest: callView.viewDigest, imported: true,
    };
  });
}

/**
 * A held document's text for the owner: JSON with two-space indentation, at most 1 MiB, and where it continues when it is longer.
 * Only a record the current import lists is read: the stage must be counted by the current index and its head must be the one the
 * index counted, so a stage a re-import left out (whose old head is still stored) answers nothing, as its page lists nothing.
 */
export async function readImportedRecordText(db: StateDatabase, address: StudioAddress, stageId: StageId, recordId: string): Promise<{ readonly name: string; readonly text: string } | null> {
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || !isImportedState(production.state) || await isStudioProductionArchived(db, address)) return null;
  const index = validateImportedIndex(await db.get<unknown>(importedIndexPath(address)));
  if (!index.valid) throw new StateValueIntegrityError("the imported production has no valid index");
  const counted = index.value.stages[stageId] ?? 0;
  if (counted === 0) return null;
  const head = await readStageHead(db, address, stageId);
  if (head === null || head.recordIds.length !== counted || !head.recordIds.includes(recordId)) return null;
  const record = await readRecord(db, address, recordId);
  if (!record.stages.includes(stageId) || !record.held || record.content === null) return null;
  const value = await loadJsonValue(db, studioProductionScope(address.accountId, address.productionId), record.content);
  const whole = typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 1 && typeof value["text"] === "string"
    ? value["text"] : JSON.stringify(value, null, 2);
  const bytes = Buffer.from(whole, "utf8");
  if (bytes.length <= RECORD_TEXT_LIMIT) return { name: record.name, text: whole };
  const kept = new TextDecoder("utf-8").decode(bytes.subarray(0, RECORD_TEXT_LIMIT)).replace(/\uFFFD$/, "");
  return { name: record.name, text: `${kept}\nThe record continues. It is ${(bytes.length / (1024 * 1024)).toFixed(1)} MB in all.` };
}
