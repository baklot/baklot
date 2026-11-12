import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema, positiveIntegerSchema, resolutionSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";
import { loudnessExpectationSchema } from "./mix.ts";

/** The sha256 of contracts/studio/documents/master-spec.schema.json. The mirror agreement test checks this pin. */
export const MASTER_SPEC_SCHEMA_SHA256 = "611c79fb718c8ae9ac320f319f9a480e6e74cdc9d9b374ebc2906e89babb834f";

/**
 * The packaging facts one intended output carries (phase 10, station 40; master-spec.schema.json). One document per
 * deliverable. The schema states every rule a single document can check, so this mirror adds no refinement.
 */
export const masterSpecSchema = z
  .object({
    schemaVersion: z.literal(1),
    deliverableId: localIdSchema,
    container: nonEmptyStringSchema,
    codec: nonEmptyStringSchema,
    colour: nonEmptyStringSchema.optional(),
    raster: resolutionSchema,
    fps: positiveIntegerSchema,
    loudness: loudnessExpectationSchema,
    captionFormat: nonEmptyStringSchema.optional(),
  })
  .strict();

export type MasterSpec = z.infer<typeof masterSpecSchema>;

export function validateMasterSpec(value: unknown): StudioValidationResult<MasterSpec> {
  return validateWithZod(masterSpecSchema, value);
}
