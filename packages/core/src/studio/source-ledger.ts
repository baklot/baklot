import { z } from "zod";
import { artifactIdSchema, digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/source-ledger.schema.json. */
export const STUDIO_SOURCE_LEDGER_SCHEMA_SHA256 = "c7b8ff206504852e6cc44c2da2c976ad27b5300b37ad77653404bf2abfe30bbd";

export const studioSourceLedgerWhatSchema = z.enum([
  "Sketches", "Stills", "Takes", "Narration lines", "Music cues", "Sound effects", "Source files",
  "Picture clips in the cut", "Sound clips in the cut",
]);
const row = z.object({
  what: studioSourceLedgerWhatSchema,
  count: nonNegativeIntegerSchema,
  madeWith: z.array(nonEmptyStringSchema).max(20).refine((names) => new Set(names).size === names.length, "makers must be unique"),
}).strict();
const file = z.object({
  artifactId: artifactIdSchema,
  revision: positiveIntegerSchema,
  digest: digestSchema,
  bytes: positiveIntegerSchema,
  mediaType: nonEmptyStringSchema,
  matched: z.boolean(),
  checkedAt: timestampSchema,
}).strict();
const source = z.object({
  artifactId: artifactIdSchema,
  rights: z.enum(["covered", "rights_missing", "rights_withdrawn"]),
}).strict();

export const studioSourceLedgerSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-source-ledger-v1"),
  productionId: productionIdSchema,
  rows: z.array(row).max(9),
  files: z.array(file).max(5000),
  sources: z.array(source).max(5000),
  ranAt: timestampSchema,
}).strict().superRefine((ledger, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  const kinds = new Set<string>();
  ledger.rows.forEach((entry, index) => {
    if (kinds.has(entry.what)) issue(["rows", index, "what"], "each kind appears once");
    kinds.add(entry.what);
  });
  const files = new Set<string>();
  ledger.files.forEach((entry, index) => {
    if (files.has(entry.artifactId)) issue(["files", index, "artifactId"], "each artifact appears once");
    files.add(entry.artifactId);
  });
  const sources = new Set<string>();
  ledger.sources.forEach((entry, index) => {
    if (!entry.artifactId.startsWith("source/") || !files.has(entry.artifactId)) issue(["sources", index, "artifactId"], "must name a listed source file");
    if (sources.has(entry.artifactId)) issue(["sources", index, "artifactId"], "each source appears once");
    sources.add(entry.artifactId);
  });
  ledger.files.forEach((entry, index) => {
    if (entry.artifactId.startsWith("source/") && !sources.has(entry.artifactId)) issue(["files", index, "artifactId"], "source file needs a rights result");
  });
});

export type StudioSourceLedgerRecord = z.infer<typeof studioSourceLedgerSchema>;
export type StudioSourceLedgerWhat = z.infer<typeof studioSourceLedgerWhatSchema>;
export function validateStudioSourceLedger(value: unknown): StudioValidationResult<StudioSourceLedgerRecord> {
  return validateWithZod(studioSourceLedgerSchema, value);
}
