/**
 * The writer every import shares (L-K 4.7): it writes each source production through `writeImportedProduction` under the
 * production's work fence, reads every written record back, and records what the run did as an import report.
 *
 * An import writes only imported productions, which are completed, have no controller head and no budget, so nothing it
 * writes starts, claims, sends or settles work. The fence is still read inside every transaction: a production that is
 * Paused or Archived is a hold, and a re-import must not move records under it.
 */
import { randomBytes } from "node:crypto";
import { validateImportReport, type ImportReport } from "../../../../../core/src/studio/import-report.ts";
import { validateImportedIndex, validateImportedProductionState, validateImportedRecord, validateImportedStageHead, type ImportedProductionState } from "../../../../../core/src/studio/imported-production.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../../production-state.ts";
import { canonicalStateJson, loadJsonValue } from "../../state-values.ts";
import { studioProductionScope, type StudioPerson } from "../contract.ts";
import { fenceStudioWorkDatabase } from "../controller-core.ts";
import type { StudioAddress } from "../controller-core.ts";
import {
  importedIndexPath, importedProductionIdOf, importedRecordIdOf, importedRecordPath, importedSourceKeyOf, importedStageHeadPath, isPublished, writeImportedProduction,
  type ImportedProductionInput, type ImportedRecordInput, type ImportedWriteOutcome,
} from "../imported.ts";
import type { StudioMediaStore } from "../media-ports.ts";
import { isImportedState } from "../imported-kind.ts";

const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";

/** `imp_` and 26 base32 characters of random bytes: one per run, never per source. */
export function newImportId(random: (length: number) => Uint8Array = (length) => randomBytes(length)): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of random(17)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 26) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
    }
  }
  return `imp_${out}`;
}

/** The path of an import's report. It is outside every production, so no page's live feed names it. */
export function importReportPath(importId: string): string {
  if (!/^imp_[a-z2-7]{26}$/.test(importId)) throw new ImportRunRefused(`${importId} is not an import id`);
  return `studioImports/${importId}`;
}

/** An import run that cannot be trusted: nothing past this point was written. */
export class ImportRunRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ImportRunRefused";
  }
}

/** One production a reader made from its source: where it belongs, what it is called, and the records it holds. */
export interface ImportSourceProduction {
  readonly owner: StudioPerson;
  readonly ownerEmail: string;
  readonly title: string;
  readonly state: ImportedProductionInput["state"];
  readonly records: readonly ImportedRecordInput[];
}

export interface ImportRunInput {
  readonly db: StateDatabase;
  /** Where kept media goes; null keeps documents only, and every media file is named without its bytes. */
  readonly media: StudioMediaStore | null;
  readonly importId: string;
  readonly source: ImportReport["source"];
  readonly sourceRef: string;
  readonly productions: readonly ImportSourceProduction[];
  readonly refused: ImportReport["refused"];
  readonly owners: ImportReport["owners"];
  /** How many sources (hosted productions, readouts, jobs, or the one repository record) the reader looked at. */
  readonly sources: number;
  readonly clock: () => number;
  readonly dryRun: boolean;
}

export interface ImportRunResult {
  readonly report: ImportReport;
  /** The lines the importers print, in order. */
  readonly lines: readonly string[];
}

/** Reads one written production back and compares it with what was meant to be written. Returns how many records matched. */
export async function verifyImportedProduction(db: StateDatabase, media: StudioMediaStore | null, production: ImportSourceProduction, productionId: string): Promise<{ readonly records: number }> {
  const address: StudioAddress = { accountId: production.owner.accountId, productionId };
  const stored = await db.get<Production>(hostedProductionPath(address.accountId, productionId));
  if (stored === null || !isImportedState(stored.state) || stored.status !== "completed") throw new ImportRunRefused(`${production.title}: the production is not an imported production after the write`);
  const state = validateImportedProductionState(stored.state);
  if (!state.valid) throw new ImportRunRefused(`${production.title}: the stored state is not valid`);
  if (state.value.import.sourceDigest !== production.state.import.sourceDigest) throw new ImportRunRefused(`${production.title}: the stored source digest is not the one imported`);
  if (!await isPublished(db, address)) throw new ImportRunRefused(`${production.title}: the production is not in the account's listing after the write`);
  const indexed = validateImportedIndex(await db.get<unknown>(importedIndexPath(address)));
  if (!indexed.valid) throw new ImportRunRefused(`${production.title}: the stored index is not valid`);
  if (indexed.value.records !== production.records.length) throw new ImportRunRefused(`${production.title}: the index counts ${indexed.value.records} records, ${production.records.length} were imported`);
  const scope = studioProductionScope(address.accountId, productionId);
  const seen = new Set<string>();
  const inStages = new Map<string, string[]>();
  for (const stageId of Object.keys(indexed.value.stages)) {
    const head = validateImportedStageHead(await db.get<unknown>(importedStageHeadPath(address, stageId as never)));
    if (!head.valid) throw new ImportRunRefused(`${production.title}: the stage ${stageId} has no valid head`);
    inStages.set(stageId, [...head.value.recordIds]);
  }
  let matched = 0;
  for (const item of production.records) {
    const recordId = importedRecordIdOf(item.source, item.sha256);
    const record = validateImportedRecord(await db.get<unknown>(importedRecordPath(address, recordId)));
    if (!record.valid) throw new ImportRunRefused(`${production.title}: the record ${item.name} was not read back`);
    if (record.value.sha256 !== item.sha256 || record.value.name !== item.name || record.value.source !== item.source) throw new ImportRunRefused(`${production.title}: the record ${item.name} reads back as another record`);
    for (const view of item.views) {
      if (!(inStages.get(view.stageId) ?? []).includes(recordId)) throw new ImportRunRefused(`${production.title}: the record ${item.name} is missing from the stage ${view.stageId}`);
    }
    if (item.kind === "document" && item.content !== null) {
      if (!record.value.held || record.value.content === null) throw new ImportRunRefused(`${production.title}: the document ${item.name} did not keep its content`);
      const content = await loadJsonValue(db, scope, record.value.content);
      if (canonicalStateJson(content) !== canonicalStateJson(item.content)) throw new ImportRunRefused(`${production.title}: the document ${item.name} reads back with other content`);
    } else if (item.bytes !== null && record.value.held) {
      if (media === null) throw new ImportRunRefused(`${production.title}: ${item.name} is marked kept and no media store was given`);
      const found = await media.stat(address, `sha256:${item.sha256}`);
      if (found === null || found.bytes !== item.bytes.byteLength) throw new ImportRunRefused(`${production.title}: the media of ${item.name} is not in the store`);
    }
    if (seen.has(recordId)) throw new ImportRunRefused(`${production.title}: two records share the identity ${recordId}`);
    seen.add(recordId);
    matched += 1;
  }
  return { records: matched };
}

/**
 * Writes every production a reader made, or only answers what it would write (`dryRun`). Nothing is written until every
 * production passes its own checks; a production that cannot be written is named in `refused` and the run goes on with the
 * others. Everything written is read back before the report is recorded.
 */
export async function runImport(input: ImportRunInput): Promise<ImportRunResult> {
  const startedAt = input.clock();
  if (!/^imp_[a-z2-7]{26}$/.test(input.importId)) throw new ImportRunRefused("the import id is not valid");
  const refused = [...input.refused];
  const results: { readonly production: ImportSourceProduction; readonly productionId: string; readonly outcome: ImportedWriteOutcome; readonly records: number; readonly held: number; readonly stages: number }[] = [];
  for (const production of input.productions) {
    const productionId = importedProductionIdOf(importedSourceKeyOf(production.state.import.source));
    const address: StudioAddress = { accountId: production.owner.accountId, productionId };
    try {
      // The fence is read in both modes, so a dry run reports the hold the confirmed run would meet; only a real run writes through it.
      const fence = await fenceStudioWorkDatabase(input.db, address);
      const fenced = input.dryRun ? input.db : fence.db;
      const written = await writeImportedProduction(fenced, { owner: production.owner, title: production.title, state: production.state, records: production.records, media: input.media }, { clock: input.clock, dryRun: input.dryRun });
      results.push({ production, ...written });
    } catch (error) {
      refused.push({ source: importedSourceKeyOf(production.state.import.source).replaceAll("\n", " ").slice(0, 500), reason: (error instanceof Error ? error.message : String(error)).slice(0, 500) });
    }
  }
  let verified = 0;
  if (!input.dryRun) {
    for (const result of results) {
      const checked = await verifyImportedProduction(input.db, input.media, result.production, result.productionId);
      verified += checked.records;
    }
  }
  const mediaRecords = results.flatMap((result) => result.production.records.filter((record) => record.kind === "image" || record.kind === "video" || record.kind === "audio"));
  const report: ImportReport = {
    schemaVersion: 1,
    format: "studio-import-v1",
    importId: input.importId,
    source: input.source,
    sourceRef: input.sourceRef,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date(input.clock()).toISOString(),
    dryRun: input.dryRun,
    productions: results.map((result) => ({
      productionId: result.productionId, ownerEmail: result.production.ownerEmail, title: result.production.title.trim(),
      outcome: result.outcome, records: result.records, held: result.held, notHeld: result.records - result.held, stages: result.stages,
    })),
    refused,
    owners: [...input.owners],
    totals: {
      sources: input.sources,
      productions: results.length,
      records: results.reduce((sum, result) => sum + result.records, 0),
      mediaFiles: mediaRecords.filter((record) => record.bytes !== null).length,
      bytes: mediaRecords.reduce((sum, record) => sum + (record.bytes === null ? 0 : record.bytes.byteLength), 0),
    },
  };
  const valid = validateImportReport(report);
  if (!valid.valid) throw new ImportRunRefused(`the import report is not valid: ${JSON.stringify(valid.failures)}`);
  if (!input.dryRun) {
    await input.db.transaction(async (tx) => { tx.set(importReportPath(input.importId), valid.value as unknown as Json); });
  }
  const lines = [
    ...results.map((result) => `STUDIO IMPORT ${result.production.title.trim()}: ${result.outcome}, ${result.records} records, ${result.held} held, ${result.records - result.held} named only`),
    ...refused.map((entry) => `STUDIO IMPORT refused ${entry.source}: ${entry.reason}`),
    input.dryRun ? "STUDIO IMPORT dry run: nothing was written" : `STUDIO IMPORT verified: ${verified} of ${results.reduce((sum, result) => sum + result.records, 0)}`,
    JSON.stringify(valid.value),
  ];
  return { report: valid.value, lines };
}

export type { ImportedProductionState };
