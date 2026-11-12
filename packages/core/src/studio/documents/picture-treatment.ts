import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/picture-treatment.schema.json. The mirror agreement test checks this pin. */
export const PICTURE_TREATMENT_SCHEMA_SHA256 = "5caa5fb8fbcdc2fd38fa9e0bd104d32dc7ab79a465693aea7b2a474536ee4af4";

const gradeSchema = z
  .object({
    look: nonEmptyStringSchema,
    gradeIntent: nonEmptyStringSchema,
    lutDigest: digestSchema.optional(),
  })
  .strict();

/**
 * The grade specification the graded render derives from (phase 9, station 36; BUILD-3), keyed by shot id. The schema
 * states every rule a single document can check, so this mirror adds no refinement.
 */
export const pictureTreatmentSchema = z
  .object({
    schemaVersion: z.literal(1),
    grades: z.record(localIdSchema, gradeSchema).refine((grades) => Object.keys(grades).length > 0, "must name at least one shot grade"),
  })
  .strict();

export type PictureTreatment = z.infer<typeof pictureTreatmentSchema>;

export function validatePictureTreatment(value: unknown): StudioValidationResult<PictureTreatment> {
  return validateWithZod(pictureTreatmentSchema, value);
}
