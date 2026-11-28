import { z } from "zod";
import { nonNegativeIntegerSchema, normalizedEmailSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/import-report.schema.json. */
export const STUDIO_IMPORT_REPORT_SCHEMA_SHA256 = "2c2b05847f1a1124063bcf6d839a79c613f8e062cc8130eaf417f3898eddbeaa";

// JSON Schema counts Unicode code points, not UTF-16 code units.
const boundedString = (min: number, max: number) => z.string().refine((value) => {
  const length = [...value].length;
  return length >= min && length <= max;
}, `must contain ${min} to ${max} characters`);

export const importReportSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-import-v1"),
  importId: z.string().regex(/^imp_[a-z2-7]{26}$/),
  source: z.enum(["repository", "earlier-engine"]),
  sourceRef: boundedString(1, 100),
  startedAt: timestampSchema,
  finishedAt: timestampSchema,
  dryRun: z.boolean(),
  productions: z.array(z.object({
    productionId: z.string().regex(/^imp-[a-z2-7]{26}$/),
    ownerEmail: normalizedEmailSchema,
    title: boundedString(1, 200),
    outcome: z.enum(["created", "unchanged", "updated", "planned"]),
    records: nonNegativeIntegerSchema,
    held: nonNegativeIntegerSchema,
    notHeld: nonNegativeIntegerSchema,
    stages: nonNegativeIntegerSchema,
  }).strict()),
  refused: z.array(z.object({ source: boundedString(1, 500), reason: boundedString(1, 500) }).strict()),
  owners: z.array(z.object({ email: normalizedEmailSchema, approved: z.boolean(), productions: nonNegativeIntegerSchema }).strict()),
  totals: z.object({
    sources: nonNegativeIntegerSchema,
    productions: nonNegativeIntegerSchema,
    records: nonNegativeIntegerSchema,
    mediaFiles: nonNegativeIntegerSchema,
    bytes: nonNegativeIntegerSchema,
  }).strict(),
}).strict();

export type ImportReport = z.infer<typeof importReportSchema>;
export type ImportOutcome = ImportReport["productions"][number]["outcome"];

export function validateImportReport(value: unknown): StudioValidationResult<ImportReport> {
  return validateWithZod(importReportSchema, value);
}
