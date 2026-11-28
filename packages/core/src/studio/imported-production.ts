import { z } from "zod";
import { creativeStationSchema, digestSchema, nonNegativeIntegerSchema, normalizedEmailSchema, positiveIntegerSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/imported-production.schema.json. */
export const STUDIO_IMPORTED_PRODUCTION_SCHEMA_SHA256 = "736cedcf202ffd57b8923981c12af87e56626eb4c43f2e0e0ad82302f5ff32ee";

// JSON Schema counts Unicode code points, not UTF-16 code units.
const boundedString = (min: number, max: number) => z.string().refine((value) => {
  const length = [...value].length;
  return length >= min && length <= max;
}, `must contain ${min} to ${max} characters`);
const importedRecordIdSchema = z.string().regex(/^r-[0-9a-f]{24}$/);
const importIdSchema = boundedString(1, 128);
const stringPairSchema = z.tuple([z.string(), z.string()]);
const importedSourceSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("repository"), path: z.string(), revision: z.string().regex(/^[0-9a-f]{40}$/) }).strict(),
  z.object({
    kind: z.literal("earlier-engine"),
    exportId: z.string().regex(/^[0-9]{8}T[0-9]{6}Z$/),
    sourceKind: z.enum(["hosted", "readout", "job"]),
    sourceId: boundedString(1, 500),
    accountEmail: normalizedEmailSchema,
  }).strict(),
]);

export const importedBlockSchema = z.object({
  source: importedSourceSchema,
  sourceDigest: digestSchema,
  importedAt: timestampSchema,
  importedBy: z.object({ kind: z.literal("system"), component: z.literal("import") }).strict(),
  importId: importIdSchema,
  costMicros: nonNegativeIntegerSchema.nullable(),
  costs: z.array(z.object({ where: z.string(), micros: nonNegativeIntegerSchema }).strict()).max(50),
}).strict();

export const importedProductionStateSchema = z.object({
  hostedAdmission: z.literal("imported-v1"),
  stateFormat: z.literal("imported-state-v1"),
  policyVersion: positiveIntegerSchema,
  import: importedBlockSchema,
  form: z.enum(["film", "commercial", "episodic", "podcast"]).nullable(),
  story: z.enum(["scripted fiction", "factual essay", "documentary/interview"]).nullable(),
  medium: z.enum(["picture", "audio"]),
  recordedAs: z.string().nullable(),
}).strict();

const jsonValueRefSchema = z.object({
  format: z.literal("json-pages-v1"),
  kind: z.literal("imported-record"),
  digest: digestSchema,
  bytes: positiveIntegerSchema,
  pageCount: positiveIntegerSchema,
}).strict().superRefine((ref, ctx) => {
  if (ref.pageCount !== Math.ceil(ref.bytes / 65_536)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pageCount"], message: "must match the number of JSON pages" });
  }
});

export const storedBlockSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("rows"), rows: z.array(stringPairSchema) }).strict(),
  z.object({ type: z.literal("read"), text: z.string() }).strict(),
  z.object({ type: z.literal("heading"), text: z.string() }).strict(),
  z.object({ type: z.literal("list"), items: z.array(z.string()) }).strict(),
  z.object({ type: z.literal("quote"), text: z.string() }).strict(),
  z.object({ type: z.literal("points"), items: z.array(stringPairSchema) }).strict(),
  z.object({ type: z.literal("table"), head: z.array(z.string()), rows: z.array(z.array(z.string())) }).strict(),
  z.object({
    type: z.literal("page"), note: z.string(),
    scenes: z.array(z.object({
      id: z.string(), heading: z.string(), purpose: z.string(),
      lines: z.array(z.object({
        id: z.string(), beatId: z.string(), text: z.string(),
        hold: z.object({ frames: z.number(), intent: z.string() }).strict().nullable(),
      }).strict()),
    }).strict()),
  }).strict(),
  z.object({ type: z.literal("shots"), rows: z.array(z.object({ shot: z.string(), scene: z.string(), line: z.string(), seconds: z.string(), shows: z.string() }).strict()) }).strict(),
  z.object({ type: z.literal("beats"), beats: z.array(z.object({ id: z.string(), order: z.number(), purpose: z.string(), line: z.string().nullable() }).strict()) }).strict(),
  z.object({ type: z.literal("sketch"), shotId: z.string(), media: z.object({ digest: digestSchema, mediaType: z.string() }).strict(), caption: z.string() }).strict(),
  z.object({ type: z.literal("source"), entries: z.array(z.object({ id: z.string(), claim: z.string(), supportingPassage: z.string(), useLimit: z.string(), published: z.string().nullable() }).strict()) }).strict(),
  z.object({ type: z.literal("archive"), rows: z.array(z.object({ what: z.string(), version: z.number(), date: z.string().nullable(), digest: z.string(), record: z.string() }).strict()) }).strict(),
  z.object({ type: z.literal("release"), gates: z.array(z.object({ id: creativeStationSchema, label: z.string(), stamp: z.enum(["passed", "held", "failed", "stale", "waiting_human", "pending"]), word: z.string() }).strict()) }).strict(),
]);

export const importedRecordSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-imported-record-v1"),
  recordId: importedRecordIdSchema,
  stages: z.array(creativeStationSchema).min(1).max(44).refine((stages) => new Set(stages).size === stages.length, "stages must be unique"),
  name: boundedString(1, 200),
  kind: z.enum(["document", "image", "video", "audio", "other"]),
  source: boundedString(1, 500),
  recordedAt: timestampSchema.nullable(),
  bytes: nonNegativeIntegerSchema,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  mediaType: boundedString(1, 100),
  held: z.boolean(),
  content: jsonValueRefSchema.nullable(),
  durationSeconds: z.number().nonnegative().nullable(),
  summary: boundedString(1, 500),
  views: z.array(z.object({ stageId: creativeStationSchema, blocks: z.array(storedBlockSchema) }).strict()),
  acceptance: z.object({ at: timestampSchema, by: z.string(), what: z.string() }).strict().nullable(),
  checks: z.array(z.object({ label: z.string(), status: z.enum(["passed", "failed"]), detail: z.string() }).strict()).max(50),
  costMicros: z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER).nullable(),
}).strict().superRefine((record, ctx) => {
  if (!record.held && record.content !== null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["content"], message: "content must be null when the record is not kept" });
  }
  if (record.kind !== "document" && record.content !== null) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["content"], message: "only a document may have content" });
  }
  const seen = new Set<string>();
  record.views.forEach((view, index) => {
    if (seen.has(view.stageId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["views", index, "stageId"], message: "a stage may have only one view" });
    seen.add(view.stageId);
  });
});

export const importedStageHeadSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-imported-stage-v1"),
  stageId: creativeStationSchema,
  version: positiveIntegerSchema,
  recordIds: z.array(importedRecordIdSchema).max(500).refine((ids) => new Set(ids).size === ids.length, "record ids must be unique"),
}).strict();

export const importedIndexSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-imported-index-v1"),
  importId: importIdSchema,
  records: nonNegativeIntegerSchema,
  opensOn: creativeStationSchema,
  stages: z.record(creativeStationSchema, nonNegativeIntegerSchema),
}).strict();

export type ImportedProductionState = z.infer<typeof importedProductionStateSchema>;
export type ImportedSource = z.infer<typeof importedSourceSchema>;
export type ImportedBlock = z.infer<typeof importedBlockSchema>;
export type ImportedRecord = z.infer<typeof importedRecordSchema>;
export type StoredBlock = z.infer<typeof storedBlockSchema>;
export type ImportedStageHead = z.infer<typeof importedStageHeadSchema>;
export type ImportedIndex = z.infer<typeof importedIndexSchema>;

export function validateImportedProductionState(value: unknown): StudioValidationResult<ImportedProductionState> {
  return validateWithZod(importedProductionStateSchema, value);
}
export function validateImportedRecord(value: unknown): StudioValidationResult<ImportedRecord> {
  return validateWithZod(importedRecordSchema, value);
}
export function validateImportedStageHead(value: unknown): StudioValidationResult<ImportedStageHead> {
  return validateWithZod(importedStageHeadSchema, value);
}
export function validateImportedIndex(value: unknown): StudioValidationResult<ImportedIndex> {
  return validateWithZod(importedIndexSchema, value);
}
export const studioImportedDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/importBlock": (value) => validateWithZod(importedBlockSchema, value),
  "#/$defs/record": validateImportedRecord,
  "#/$defs/jsonValueRef": (value) => validateWithZod(jsonValueRefSchema, value),
  "#/$defs/storedBlock": (value) => validateWithZod(storedBlockSchema, value),
  "#/$defs/stringPair": (value) => validateWithZod(stringPairSchema, value),
  "#/$defs/stageHead": validateImportedStageHead,
  "#/$defs/index": validateImportedIndex,
};
