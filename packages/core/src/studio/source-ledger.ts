import { z } from "zod";
import { artifactIdSchema, digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/source-ledger.schema.json. */
export const STUDIO_SOURCE_LEDGER_SCHEMA_SHA256 = "8aba8fef6ebec82576a4d5a0aed23e4dd67bf45c4d57e894ba0b4ae931071cbd";

const what = z.enum([
  "Sketches", "Stills", "Takes", "Narration lines", "Music cues", "Sound effects", "Source files",
  "Picture clips in the cut", "Sound clips in the cut",
]);
const maker = z.string().regex(/^(The studio's own tools|\S(?:.*\S)?, \S(?:.*\S)?)$/);
const row = z.object({
  what,
  count: nonNegativeIntegerSchema,
  madeWith: z.array(maker).max(20).refine((items) => new Set(items).size === items.length, "must be unique"),
}).strict();
const file = z.object({
  artifactId: artifactIdSchema,
  revision: positiveIntegerSchema,
  digest: digestSchema,
  bytes: nonNegativeIntegerSchema,
  mediaType: nonEmptyStringSchema,
  matched: z.boolean(),
  checkedAt: timestampSchema,
}).strict();
const source = z.object({
  artifactId: artifactIdSchema.regex(/^source\//),
  rights: z.enum(["covered", "rights_missing", "rights_withdrawn"]),
}).strict();

export const studioSourceLedgerSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-source-ledger-v1"),
  productionId: productionIdSchema,
  rows: z.array(row),
  files: z.array(file).max(5000),
  sources: z.array(source),
  ranAt: timestampSchema,
}).strict();

export type StudioSourceLedgerRecord = z.infer<typeof studioSourceLedgerSchema>;

export function validateStudioSourceLedger(value: unknown): StudioValidationResult<StudioSourceLedgerRecord> {
  return validateWithZod(studioSourceLedgerSchema, value);
}
