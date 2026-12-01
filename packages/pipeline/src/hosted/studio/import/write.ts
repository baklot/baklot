/**
 * The writer every import shares (L-K 4.7): it writes each source production through `writeImportedProduction` under the
 * production's work fence, reads every written record back, and records what the run did as an import report.
 *
 * An import writes only imported productions, which are completed, have no controller head and no budget, so nothing it
 * writes starts, claims, sends or settles work. The fence is still read inside every transaction: a production that is
 * Paused or Archived is a hold, and a re-import must not move records under it.
 */
import { createHash, randomBytes } from "node:crypto";
import { validateImportReport, type ImportReport } from "../../../../../core/src/studio/import-report.ts";
import { validateImportedIndex, validateImportedProductionState, validateImportedRecord, validateImportedStageHead, type ImportedProductionState } from "../../../../../core/src/studio/imported-production.ts";
import { hostedProductionPath, type Json, type Production, type StateDatabase } from "../../production-state.ts";
import { canonicalStateJson, loadJsonValue } from "../../state-values.ts";
import { studioProductionScope, type StudioPerson } from "../contract.ts";
import { fenceStudioWorkDatabase } from "../controller-core.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioLiveInner } from "../live-feed.ts";
import {
  importedIndexPath, importedProductionIdOf, importedRecordIdOf, importedRecordPath, importedSourceKeyOf, importedStageHeadPath, ImportedPublishFailed, isPublished, prepareImportedProduction, publishPreparedImport, stagedSentence,
  type ImportedIntent, type ImportedProductionInput, type ImportedRecordInput, type ImportedWriteOutcome, type PreparedImport,
} from "../imported.ts";
import type { ImportObjectProbe } from "./object-probe.ts";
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
  /** The plan digest a write must carry out, as a reviewed dry run printed it: a write whose plan is another writes nothing. Omitted only by an importer that is not bound to a reviewed plan. */
  readonly reviewedPlan?: string;
  /** Names the project, database and bucket this run writes to; it is part of the plan digest, so a reviewed plan is for that destination alone. */
  readonly destination?: string;
  /** Reads the bucket's objects whatever grants exist, so a plan finds a body or marker that would refuse an upload. */
  readonly objects?: ImportObjectProbe;
  /** The intents this rail may carry out. A plan with any other is refused in a dry run and in a write alike. Omitted: every intent (the earlier-engine rail). */
  readonly allowedIntents?: readonly ImportedIntent[];
}

export interface ImportRunResult {
  readonly report: ImportReport;
  /** The lines the importers print, in order. */
  readonly lines: readonly string[];
  /** The digest of the plan this run made (every production's plan, the destination and every refusal): what a dry run prints and a write is bound to. Null when the plan was refused or empty: a refused plan cannot be approved. */
  readonly planDigest: string | null;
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
      // The grant says the body is held; only the bucket says it is there, so the object is read, not the metadata.
      const found = media.checkIntegrity === undefined ? null : await media.checkIntegrity(address, `sha256:${item.sha256}`);
      if (found === null || found.kind !== "matched" || found.bytes !== item.bytes.byteLength) throw new ImportRunRefused(`${production.title}: the media of ${item.name} (sha256:${item.sha256}) is not whole in the bucket`);
    }
    if (seen.has(recordId)) throw new ImportRunRefused(`${production.title}: two records share the identity ${recordId}`);
    seen.add(recordId);
    matched += 1;
  }
  return { records: matched };
}

/** The format of a run's verification state document. */
export const IMPORT_VERIFICATION_FORMAT = "studio-import-verification-v1";

/** The run's verification state: `pending` is committed with the publication, `verified` only after the read-back passes. A document of its own, so the pinned report schema is not touched. */
export function importVerificationPath(importId: string): string {
  return `${importReportPath(importId)}/verification/current`;
}

/** The digest of the whole run's plan: every production's plan, the destination and every refusal, in order. A dry run prints it and a write may be bound to it. */
function runPlanDigest(plans: readonly string[], refused: ImportReport["refused"], destination: string | undefined): string {
  return createHash("sha256").update(canonicalStateJson({ format: "studio-import-run-plan-v1", destination: destination ?? null, productions: [...plans], refused: refused.map((entry) => [entry.source, entry.reason]) }), "utf8").digest("hex");
}

const OUTCOME_OF_INTENT = { create: "created", replace: "updated", unchanged: "unchanged" } as const satisfies Record<ImportedIntent, ImportedWriteOutcome>;

interface PlannedProduction {
  readonly production: ImportSourceProduction;
  readonly prepared: PreparedImport;
  readonly fenced: StateDatabase;
  /** The same fence over the database under the live feed: unpublished material is staged through it, so staging writes no `live/head`. */
  readonly staging: StateDatabase;
}

interface ResultOfProduction {
  readonly production: ImportSourceProduction;
  readonly productionId: string;
  readonly outcome: ImportedWriteOutcome;
  readonly records: number;
  readonly held: number;
  readonly stages: number;
}

function reportOf(input: ImportRunInput, results: readonly ResultOfProduction[], refused: ImportReport["refused"], startedAt: number): ImportReport {
  const mediaRecords = results.flatMap((result) => result.production.records.filter((record) => record.kind === "image" || record.kind === "video" || record.kind === "audio"));
  return {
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
    refused: [...refused],
    owners: [...input.owners],
    totals: {
      sources: input.sources,
      productions: results.length,
      records: results.reduce((sum, result) => sum + result.records, 0),
      mediaFiles: mediaRecords.filter((record) => record.bytes !== null).length,
      bytes: mediaRecords.reduce((sum, record) => sum + (record.bytes === null ? 0 : record.bytes.byteLength), 0),
    },
  };
}

function refusalOf(production: ImportSourceProduction, error: unknown): ImportReport["refused"][number] {
  const source = importedSourceKeyOf(production.state.import.source).replaceAll("\n", " ").slice(0, 500);
  // A publication that left staged material says so first, so the 500 characters a refusal holds never cut it off.
  if (error instanceof ImportedPublishFailed) return { source, reason: `${stagedSentence(error.staged)} Cause: ${error.causeMessage}`.slice(0, 500) };
  return { source, reason: (error instanceof Error ? error.message : String(error)).slice(0, 500) };
}

function importIdOf(production: Production): string {
  const state = validateImportedProductionState(production.state);
  return state.valid ? state.value.import.importId : "not an import";
}

function isPendingVerification(value: unknown): boolean {
  return typeof value === "object" && value !== null && "state" in value && value.state === "pending";
}

/** Marks the verification of the import a published production names as verified, when it is still pending, and writes nothing otherwise. */
async function finishStoredVerification(db: StateDatabase, accountId: string, productionId: string, records: number): Promise<void> {
  const stored = await db.get<Production>(hostedProductionPath(accountId, productionId));
  const state = stored === null ? null : validateImportedProductionState(stored.state);
  if (state === null || !state.valid || !/^imp_[a-z2-7]{26}$/.test(state.value.import.importId)) return;
  const path = importVerificationPath(state.value.import.importId);
  if (!isPendingVerification(await db.get<unknown>(path))) return;
  await db.transaction(async (tx) => {
    if (isPendingVerification(await tx.get<unknown>(path))) tx.set(path, { format: IMPORT_VERIFICATION_FORMAT, importId: state.value.import.importId, state: "verified", records });
  });
}

/**
 * Plans every production a reader made and, unless it is a dry run, carries the plan out. A dry run and a write plan the same way: the records,
 * the held media against the bucket, the placement and the size of every commit are checked before the first write, so a dry run that says
 * `planned` is not followed by a write that stages files and then refuses. A write given `reviewedPlan` runs the plan with that digest or
 * writes nothing. A production that cannot be planned or written is named in `refused` and the run goes on with the others. Each production's
 * publishing transaction also commits the run's report, so a published production always has the report its `state.import.importId` names;
 * the report is written again at the end, after everything written has been read back.
 */
export async function runImport(input: ImportRunInput): Promise<ImportRunResult> {
  const startedAt = input.clock();
  if (!/^imp_[a-z2-7]{26}$/.test(input.importId)) throw new ImportRunRefused("the import id is not valid");
  const refused = [...input.refused];
  const planned: PlannedProduction[] = [];
  for (const production of input.productions) {
    const address: StudioAddress = { accountId: production.owner.accountId, productionId: importedProductionIdOf(importedSourceKeyOf(production.state.import.source)) };
    try {
      // The fence is read in both modes, so a dry run reports the hold the confirmed run would meet; only a real run writes through it.
      const fence = await fenceStudioWorkDatabase(input.db, address);
      const prepared = await prepareImportedProduction(input.db, { owner: production.owner, title: production.title, state: production.state, records: production.records, media: input.media, ...(input.objects === undefined ? {} : { objects: input.objects }) }, { clock: input.clock });
      if (input.allowedIntents !== undefined && !input.allowedIntents.includes(prepared.plan.intent)) {
        throw new ImportRunRefused(prepared.plan.intent === "replace"
          ? `${production.title.trim()} is already published as import ${prepared.existing === null ? "?" : importIdOf(prepared.existing)}, and a published import is not replaced by this rail`
          : `this rail does not ${prepared.plan.intent} an import`);
      }
      const staging = (await fenceStudioWorkDatabase(studioLiveInner(input.db), address, fence.epoch)).db;
      planned.push({ production, prepared, fenced: fence.db, staging });
    } catch (error) {
      refused.push(refusalOf(production, error));
    }
  }
  // Only a plan with no refusal can be approved: a refused one prints its refusals and no digest, and a bound write needs exactly one plan and none refused.
  const planDigest = planned.length > 0 && refused.length === 0 ? runPlanDigest(planned.map((entry) => entry.prepared.plan.digest), refused, input.destination) : null;
  if (!input.dryRun && input.reviewedPlan !== undefined) {
    if (planned.length !== 1 || refused.length > 0) throw new ImportRunRefused(`a bound write needs exactly one successful plan and no refusals, and this run has ${planned.length} plans and ${refused.length} refusals (${refused.map((entry) => entry.reason).join("; ").slice(0, 300)}); nothing was written`);
    if (input.reviewedPlan !== planDigest) throw new ImportRunRefused(`the plan is ${planDigest}, not the ${input.reviewedPlan} that was reviewed; nothing was written`);
  }
  const resultOf = ({ production, prepared }: PlannedProduction, outcome: ImportedWriteOutcome): ResultOfProduction => ({
    production, productionId: prepared.plan.productionId, outcome, records: prepared.plan.records, held: prepared.plan.held, stages: prepared.plan.stages,
  });
  const results: ResultOfProduction[] = [];
  const stagedNotes: string[] = [];
  if (input.dryRun) {
    for (const entry of planned) results.push(resultOf(entry, "planned"));
  } else {
    // The receipt each publishing transaction commits is the run as planned, at the report's own path; the report written at the end replaces it.
    const receiptReport = validateImportReport(reportOf(input, planned.map((entry) => resultOf(entry, OUTCOME_OF_INTENT[entry.prepared.plan.intent])), refused, startedAt));
    if (!receiptReport.valid) throw new ImportRunRefused(`the import report is not valid: ${JSON.stringify(receiptReport.failures)}`);
    const receipt = [
      { path: importReportPath(input.importId), value: receiptReport.value as unknown as Json },
      { path: importVerificationPath(input.importId), value: { format: IMPORT_VERIFICATION_FORMAT, importId: input.importId, state: "pending", records: null } as Json },
    ];
    for (const entry of planned) {
      try {
        const written = await publishPreparedImport(entry.fenced, entry.prepared, { clock: input.clock, receipt, staging: entry.staging });
        results.push(resultOf(entry, written.outcome));
      } catch (error) {
        if (error instanceof ImportedPublishFailed) stagedNotes.push(stagedSentence(error.staged));
        refused.push(refusalOf(entry.production, error));
      }
    }
  }
  let verified = 0;
  const verifiedOf = new Map<string, number>();
  if (!input.dryRun) {
    for (const result of results) {
      const checked = await verifyImportedProduction(input.db, input.media, result.production, result.productionId);
      verified += checked.records;
      verifiedOf.set(result.productionId, checked.records);
    }
  }
  const valid = validateImportReport(reportOf(input, results, refused, startedAt));
  if (!valid.valid) throw new ImportRunRefused(`the import report is not valid: ${JSON.stringify(valid.failures)}`);
  if (!input.dryRun) {
    if (results.length > 0 && refused.length === 0 && results.every((result) => result.outcome === "unchanged")) {
      // A replay that only read a published import back writes no report and no verification of its own: it finishes the verification of the import the
      // production names, when that one is still pending, and writes nothing else.
      for (const result of results) await finishStoredVerification(input.db, result.production.owner.accountId, result.productionId, verifiedOf.get(result.productionId)!);
    } else {
      // Only here, after every record and bucket object was read back, is the run's verification state finished.
      await input.db.transaction(async (tx) => {
        tx.set(importReportPath(input.importId), valid.value as unknown as Json);
        if (results.length > 0) tx.set(importVerificationPath(input.importId), { format: IMPORT_VERIFICATION_FORMAT, importId: input.importId, state: "verified", records: verified });
      });
    }
  }
  const lines = [
    ...results.map((result) => `STUDIO IMPORT ${result.production.title.trim()}: ${result.outcome}, ${result.records} records, ${result.held} held, ${result.records - result.held} named only`),
    ...planned.map(({ production, prepared }) => `STUDIO IMPORT plan ${production.title.trim()}: ${prepared.plan.intent}, account ${prepared.plan.accountId}, production ${prepared.plan.productionId}`),
    ...planned.map(({ production, prepared }) => `STUDIO IMPORT probe ${production.title.trim()}: ${prepared.plan.probed} media objects read from the bucket for a conflicting body or marker`),
    ...(planDigest === null ? [] : [`STUDIO IMPORT plan digest ${planDigest}`]),
    ...refused.map((entry) => `STUDIO IMPORT refused ${entry.source}: ${entry.reason}`),
    ...stagedNotes.map((note) => `STUDIO IMPORT staged: ${note}`),
    input.dryRun ? "STUDIO IMPORT dry run: nothing was written" : `STUDIO IMPORT verified: ${verified} of ${results.reduce((sum, result) => sum + result.records, 0)}`,
    JSON.stringify(valid.value),
  ];
  return { report: valid.value, lines, planDigest };
}

export type { ImportedProductionState };
