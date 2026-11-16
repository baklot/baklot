import { z } from "zod";
import { nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_PREMISE_SCHEMA_SHA256 = "c62c41dfbfa3955ce852556c25823c1b205bf7f03d85d2cbda65ba101a3df2e6";

export const premiseSchema = z.object({
  schemaVersion: z.literal(1),
  statement: nonEmptyStringSchema,
}).strict();

export type Premise = z.infer<typeof premiseSchema>;

export function validatePremise(value: unknown): StudioValidationResult<Premise> {
  return validateWithZod(premiseSchema, value);
}
