import { z } from "zod";
import { nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_TREATMENT_SCHEMA_SHA256 = "48552f723179dfd769d362645985527f95aa8ccb712020a498a4854678dd8d1f";

export const treatmentSchema = z.object({
  schemaVersion: z.literal(1),
  text: nonEmptyStringSchema,
}).strict();

export type Treatment = z.infer<typeof treatmentSchema>;

export function validateTreatment(value: unknown): StudioValidationResult<Treatment> {
  return validateWithZod(treatmentSchema, value);
}
