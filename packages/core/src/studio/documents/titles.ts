import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/titles.schema.json. The mirror agreement test checks this pin. */
export const TITLES_SCHEMA_SHA256 = "80253187a2cc128d0581b2dd492601b4afeb27e48c258c25680510fbcb8a405d";

/**
 * One title over the cut (titles.schema.json, #/properties/titles). Refinements in this document: a title's toFrame is
 * greater than its fromFrame, because the schema's description of toFrame says exclusive and greater than fromFrame.
 * The schema cannot state a comparison between two of its fields.
 */
const titleSchema = z
  .object({
    text: nonEmptyStringSchema,
    placement: nonEmptyStringSchema,
    typography: nonEmptyStringSchema,
    fromFrame: nonNegativeIntegerSchema,
    toFrame: positiveIntegerSchema,
  })
  .strict()
  .superRefine((title, ctx) => {
    if (title.toFrame <= title.fromFrame) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["toFrame"], message: "toFrame is exclusive and greater than fromFrame" });
    }
  });

/** The text a viewer reads over the cut, keyed by title id. The gate rules over titles are not document rules. */
export const titlesSchema = z
  .object({
    schemaVersion: z.literal(1),
    titles: z.record(localIdSchema, titleSchema).refine((titles) => Object.keys(titles).length > 0, "must name at least one title"),
  })
  .strict();

export type Titles = z.infer<typeof titlesSchema>;

export function validateTitles(value: unknown): StudioValidationResult<Titles> {
  return validateWithZod(titlesSchema, value);
}
