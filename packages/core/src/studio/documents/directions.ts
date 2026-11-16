import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_DIRECTIONS_SCHEMA_SHA256 = "6202b6ee9cf005c90169bcfd1964b533e35fbfacfe52f1023ed4c750225b6505";

export const directionsSchema = z.object({
  schemaVersion: z.literal(1),
  alternatives: z.record(localIdSchema, z.object({ text: nonEmptyStringSchema }).strict()),
  chosen: localIdSchema.optional(),
}).strict().superRefine((document, ctx) => {
  if (document.chosen !== undefined && !Object.hasOwn(document.alternatives, document.chosen)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["chosen"], message: "must name an alternative" });
  }
});

export type Directions = z.infer<typeof directionsSchema>;

export function validateDirections(value: unknown): StudioValidationResult<Directions> {
  return validateWithZod(directionsSchema, value);
}
