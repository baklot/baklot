import { z } from "zod";
import { nonEmptyStringSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_EPISODE_ARC_SCHEMA_SHA256 = "86f6e7f9e62111627c677724b5c2683e63bfd5f63cd420a41fb1a57fcf47cdf6";

export const episodeArcSchema = z.object({
  schemaVersion: z.literal(1),
  episodeNumber: positiveIntegerSchema,
  title: nonEmptyStringSchema,
  logline: nonEmptyStringSchema,
  argument: nonEmptyStringSchema,
}).strict();

export type EpisodeArc = z.infer<typeof episodeArcSchema>;

export function validateEpisodeArc(value: unknown): StudioValidationResult<EpisodeArc> {
  return validateWithZod(episodeArcSchema, value);
}
