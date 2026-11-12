import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema, passageConstructionSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/passage.schema.json. The mirror agreement test checks this pin. */
export const PASSAGE_SCHEMA_SHA256 = "b175d19224879d4c6891050fc9389619b08dfa0eba91fc9732d6cab44e321847";

const continuitySchema = z
  .object({
    subjects: z.array(nonEmptyStringSchema),
    geography: nonEmptyStringSchema,
    lighting: nonEmptyStringSchema,
    cameraPath: nonEmptyStringSchema,
    audioBed: nonEmptyStringSchema,
  })
  .strict();

/**
 * A continuous run of screen time across several shot contracts (phase 6, station 23).
 * Refinements in this document: segment ids are unique; a whole passage has exactly one segment; a stitched or bridged
 * passage has at least two. Each segment must resolve to a shot contract, which names another document, so the compile
 * checks it, not this mirror.
 */
export const passageSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: localIdSchema,
    intent: nonEmptyStringSchema,
    segments: z
      .array(localIdSchema)
      .min(1)
      .refine((segments) => new Set(segments).size === segments.length, "must be unique"),
    construction: passageConstructionSchema,
    continuity: continuitySchema,
  })
  .strict()
  .superRefine((passage, ctx) => {
    if (passage.construction === "whole" && passage.segments.length !== 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["segments"], message: "a whole passage has exactly one segment" });
    }
    if ((passage.construction === "stitched" || passage.construction === "bridged") && passage.segments.length < 2) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["segments"], message: "a stitched or bridged passage has at least two segments" });
    }
  });

export type Passage = z.infer<typeof passageSchema>;

export function validatePassage(value: unknown): StudioValidationResult<Passage> {
  return validateWithZod(passageSchema, value);
}
