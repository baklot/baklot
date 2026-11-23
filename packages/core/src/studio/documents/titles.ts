import { z } from "zod";
import { localIdSchema, nonNegativeIntegerSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/titles.schema.json. The mirror agreement test checks this pin. */
export const TITLES_SCHEMA_SHA256 = "3f45d9e800441c441aa7a2a4a345149188ff5ec4577ddfcd35aa17986eca93d0";

/**
 * One title over the cut (titles.schema.json, #/properties/titles). Refinements in this document: a title's toFrame is
 * greater than its fromFrame, because the schema's description of toFrame says exclusive and greater than fromFrame.
 * The schema cannot state a comparison between two of its fields.
 */
const titleSchema = z
  .object({
    text: z.string().min(1).max(120),
    placement: z.enum(["upper-third", "center", "lower-third"]),
    face: z.enum(["serif", "sans"]),
    size: z.enum(["title", "credit"]),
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
    schemaVersion: z.literal(2),
    titles: z.record(localIdSchema, titleSchema).refine((titles) => Object.keys(titles).length > 0, "must name at least one title"),
  })
  .strict()
  .superRefine((document, ctx) => {
    const entries = Object.entries(document.titles);
    entries.forEach(([id, title], index) => {
      if (entries.slice(0, index).some(([, other]) =>
        other.placement === title.placement && other.fromFrame < title.toFrame && title.fromFrame < other.toFrame)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["titles", id, "fromFrame"], message: "titles at the same placement cannot overlap" });
      }
    });
  });

export type Titles = z.infer<typeof titlesSchema>;

export function validateTitles(value: unknown): StudioValidationResult<Titles> {
  return validateWithZod(titlesSchema, value);
}
