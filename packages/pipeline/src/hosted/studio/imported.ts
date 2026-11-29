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
import { assertStateMutationBudget, loadJsonValue, publishJsonValue, StateValueIntegrityError } from "../state-values.ts";
import { studioAnchorWords } from "./anchors.ts";
import { studioPolicyPath, studioProductionScope, type StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isImportedState } from "./imported-kind.ts";
import type { StudioMediaStore } from "./media-ports.ts";
import { STUDIO_MEDIA_TYPES, studioMediaRef } from "./media-store.ts";
import { bytesMatchMediaType } from "./imported-bytes.ts";
import { importedRecordingHold } from "./imported-recordings.ts";
import { parseStudioIndex, STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "./production-index.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { placeStudioProduction } from "./projects.ts";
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
}

export type ImportedWriteOutcome = "created" | "unchanged" | "updated" | "planned";

/** What a write holds, whatever its outcome: how many records, how many of them keep their content or bytes, and how many stages they fill. */
export interface ImportedWriteResult {
  readonly productionId: string;
  readonly outcome: ImportedWriteOutcome;
  readonly records: number;
  readonly held: number;
  readonly stages: number;
}

/** The most records one stage of an import holds: the bound of a stage head (imported-production.schema.json), which every reader enforces. */
export const IMPORTED_STAGE_RECORD_LIMIT = 500;

/** Whether the record's content or bytes are kept: a document's content always, a media file's bytes only when a store is given and keeps its type. */
function keptOf(item: ImportedRecordInput, media: StudioMediaStore | null): boolean {
  if (item.kind === "document" && item.content !== null) return true;
  return item.bytes !== null && media !== null && STUDIO_MEDIA_TYPES.some((type) => type === item.mediaType) && bytesMatchMediaType(item.mediaType, item.bytes);
}

function mediaKindOf(kind: ImportedRecord["kind"]): "image" | "video" | "audio" | null {
  return kind === "image" || kind === "video" || kind === "audio" ? kind : null;
}

async function writeBatches(db: StateDatabase, documents: readonly { readonly path: string; readonly value: Json }[]): Promise<void> {
  for (let start = 0; start < documents.length; start += WRITE_BATCH) {
    const batch = documents.slice(start, start + WRITE_BATCH);
    assertStateMutationBudget(batch.map((item) => item.value));
    await db.transaction(async (tx) => { for (const item of batch) tx.set(item.path, item.value); });
  }
}

/** Whether an import's index is valid and the account's listing names it: what a reader and the Productions page need before it counts as published. */
export async function isPublished(db: Pick<StateDatabase, "get">, address: StudioAddress): Promise<boolean> {
  const [index, listing] = await Promise.all([db.get<unknown>(importedIndexPath(address)), db.get<unknown>(studioIndexPath(address.accountId))]);
  return index !== null && validateImportedIndex(index).valid && listing !== null && parseStudioIndex(listing).some((entry) => entry.productionId === address.productionId);
}

/**
 * Writes an import, or answers what it would write. The same source digest writes nothing (`unchanged`); a different one
 * rewrites the index, the stage heads and the records and updates `state.import` (`updated`): notes and calls stay, and
 * their bindings go out of date as on any production. Order is what keeps a half-written import from showing: records,
 * heads and index first, the production record after them, the account's index entry last.
 */
export async function writeImportedProduction(db: StateDatabase, input: ImportedProductionInput, options: { readonly clock: () => number; readonly dryRun: boolean }): Promise<ImportedWriteResult> {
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
  const outcome: Exclude<ImportedWriteOutcome, "planned"> = existingState === null ? "created"
    : existingState.value.import.sourceDigest === state.value.import.sourceDigest && published ? "unchanged" : "updated";
  const counts = {
    records: input.records.length,
    held: input.records.filter((item) => keptOf(item, input.media)).length,
    stages: new Set(input.records.flatMap((item) => item.views.map((view) => view.stageId))).size,
  };
  // A stage head lists at most IMPORTED_STAGE_RECORD_LIMIT records (the schema's bound, which readers enforce): an import that would exceed it is
  // refused here, before any record, media file or head is written, so no index is ever committed that counts what a head cannot hold.
  // The exact head each stage would publish (the list readStageHead will read, duplicates included) is validated here with the reader's own
  // schema, so two records with one identity, or a stage over the bound, refuse the import before anything is staged.
  for (const stage of loadStudioStageRegistry().inPhaseOrder) {
    const onStage = input.records.filter((item) => item.views.some((view) => view.stageId === stage.id));
    if (onStage.length === 0) continue;
    const recordIds = onStage.map((item) => importedRecordIdOf(item.source, item.sha256));
    const duplicate = onStage.find((item, at) => recordIds.indexOf(recordIds[at]!) !== at);
    if (duplicate !== undefined) throw new ImportedWriteRefused(`the stage ${stage.id} would list ${duplicate.name} twice: two records share a source and a digest`);
    if (recordIds.length > IMPORTED_STAGE_RECORD_LIMIT) throw new ImportedWriteRefused(`the stage ${stage.id} would hold ${recordIds.length} records, and a stage holds at most ${IMPORTED_STAGE_RECORD_LIMIT}`);
    const head = validateImportedStageHead({ schemaVersion: 1, format: "studio-imported-stage-v1", stageId: stage.id, version: 1, recordIds });
    if (!head.valid) throw new ImportedWriteRefused(`the stage ${stage.id} would publish a head the reader rejects: ${JSON.stringify(head.failures)}`);
  }
  if (options.dryRun) return { productionId, outcome: "planned", ...counts };
  if (outcome === "unchanged") return { productionId, outcome, ...counts };

  const registry = loadStudioStageRegistry();
  const scope = studioProductionScope(address.accountId, productionId);
  const at = new Date(options.clock()).toISOString();
  const records: ImportedRecord[] = [];
  for (const item of input.records) {
    const recordId = importedRecordIdOf(item.source, item.sha256);
    const stages = [...new Set(item.views.map((view) => view.stageId))];
    let content: ImportedRecord["content"] = null;
    let held = false;
    let summary = item.summary;
    if (item.kind === "document" && item.content !== null) {
      const ref = await publishJsonValue(db, scope, "imported-record", item.content);
      content = { format: "json-pages-v1", kind: "imported-record", digest: ref.digest, bytes: ref.bytes, pageCount: ref.pageCount };
      held = true;
    } else if (item.bytes !== null) {
      if (input.media === null || !STUDIO_MEDIA_TYPES.some((type) => type === item.mediaType)) {
        summary = `The studio does not keep files of this type (${item.mediaType}).`;
      } else if (!bytesMatchMediaType(item.mediaType, item.bytes)) {
        // The label is the earlier engine's; the bytes are what was exported. A file that is not what it says is named, never stored or served.
        summary = `The studio does not keep this file: its bytes are not ${item.mediaType}.`;
      } else {
        const { media } = input;
        const bytes = item.bytes;
        const stored = await withArtifactScope({ untilMs: Date.now() + 60_000 }, () => media.put({ ...address, unitId: "import", operation: input.state.import.importId }, bytes, item.mediaType));
        if (stored.digest !== `sha256:${item.sha256}`) throw new ImportedWriteRefused(`the bytes of ${item.name} do not hash to its record`);
        held = true;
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

  // Records are content-addressed (an id is its source and digest), so writing them first changes nothing a reader follows.
  await writeBatches(db, records.map((record) => ({ path: importedRecordPath(address, record.recordId), value: record as unknown as Json })));
  const policy = validateStudioPolicySnapshot({ ...studioStarterPolicy(productionId, input.owner, at), gates: [], createdBy: IMPORT_SYSTEM });
  if (!policy.valid) throw new StateValueIntegrityError(`the import policy is not valid: ${JSON.stringify(policy.failures)}`);
  await db.transaction(async (tx) => {
    if (await tx.get(studioPolicyPath(address.accountId, productionId, 1)) === null) tx.create(studioPolicyPath(address.accountId, productionId, 1), policy.value as unknown as Json);
  });
  await placeStudioProduction(db, address, IMPORT_SYSTEM, { client: { projectId: "own" }, part: null }, null, { clock: options.clock });
  // Everything a reader follows moves together: the stage heads, the index that counts them, the title, the production and its place in the
  // account's listing. A reader sees the previous snapshot or this one, never a head that disagrees with its index, and a production that is
  // present is always listed. (A stage that no longer has records keeps its old head document, which the new index does not count.)
  const listingPath = studioIndexPath(address.accountId);
  await db.transaction(async (tx) => {
    const current = await tx.get<Production>(productionPath);
    const stored = await tx.get<unknown>(listingPath);
    const entries = stored === null ? [] : parseStudioIndex(stored);
    const documents: { readonly path: string; readonly value: Json }[] = [
      ...heads.map((head) => ({ path: importedStageHeadPath(address, head.stageId), value: head as unknown as Json })),
      { path: importedIndexPath(address), value: index.value as unknown as Json },
      { path: studioTitlePath(address.accountId, productionId), value: { format: STUDIO_TITLE_FORMAT, title } },
    ];
    const next: Production = { id: productionId, revision: 0, status: "completed", state: state.value as unknown as Json, updatedAtMs: options.clock() };
    const listing = entries.some((entry) => entry.productionId === productionId)
      ? null : { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...entries, { productionId, createdAt: at }] };
    assertStateMutationBudget([...documents.map((item) => item.value), next, ...(listing === null ? [] : [listing])]);
    for (const item of documents) tx.set(item.path, item.value);
    if (current === null) tx.create(productionPath, next); else tx.set(productionPath, next);
    if (listing !== null) tx.set(listingPath, listing);
  });
  return { productionId, outcome, ...counts };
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
