import { z } from "zod";
import { nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_SYNOPSIS_SCHEMA_SHA256 = "5b547a286a569c3a26fbe28c86d7a3e4f31bd3bd6f137f82f4562cd003e4ad88";

export const synopsisSchema = z.object({
  schemaVersion: z.literal(1),
  text: nonEmptyStringSchema,
}).strict();

export type Synopsis = z.infer<typeof synopsisSchema>;

export function validateSynopsis(value: unknown): StudioValidationResult<Synopsis> {
  return validateWithZod(synopsisSchema, value);
}
