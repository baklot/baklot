import { z } from "zod";
import { nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/brief.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_BRIEF_SCHEMA_SHA256 = "9504b9f72ce01a3792aad1197c16037aed27cb05d7808f78bb286a7ee801235c";

/** The brief states what the production is for. It carries no medium: medium is set at commission. */
export const briefSchema = z
  .object({
    schemaVersion: z.literal(1),
    title: nonEmptyStringSchema,
    purpose: nonEmptyStringSchema,
    subject: nonEmptyStringSchema,
    reason: nonEmptyStringSchema,
    decision: nonEmptyStringSchema,
    scope: nonEmptyStringSchema,
    form: z.enum(["film", "commercial", "episodic", "podcast"]),
    story: z.enum(["scripted fiction", "factual essay", "documentary/interview"]),
    container: z.enum(["standalone", "campaign", "series", "episode"]),
  })
  .strict();

export type Brief = z.infer<typeof briefSchema>;

export function validateBrief(value: unknown): StudioValidationResult<Brief> {
  return validateWithZod(briefSchema, value);
}
