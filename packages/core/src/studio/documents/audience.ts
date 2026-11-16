import { z } from "zod";
import { nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_AUDIENCE_SCHEMA_SHA256 = "aad627de0421a8fc17400d0b4ef9f0f25cc08dc17affb668b5afd1b29f923c16";

export const audienceSchema = z.object({
  schemaVersion: z.literal(1),
  viewer: nonEmptyStringSchema,
  setting: nonEmptyStringSchema,
  experience: nonEmptyStringSchema,
}).strict();

export type Audience = z.infer<typeof audienceSchema>;

export function validateAudience(value: unknown): StudioValidationResult<Audience> {
  return validateWithZod(audienceSchema, value);
}
