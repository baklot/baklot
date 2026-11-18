import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/references.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_REFERENCES_SCHEMA_SHA256 = "13111bde61fa07ec18dd148c4407fd1170bc47d802d221e345f049e78e18a7ac";

const sourceEntrySchema = z
  .object({
    id: localIdSchema,
    claim: nonEmptyStringSchema,
    classification: z.enum(["jason_published", "external_fact", "proposed_extension", "hypothetical_illustration"]),
    location: nonEmptyStringSchema,
    revisionOrDigest: nonEmptyStringSchema,
    supportingPassage: nonEmptyStringSchema,
    sourceAccess: z.enum(["opened", "reported", "not_applicable"]),
    useLimit: nonEmptyStringSchema,
  })
  .strict();

/** The source ledger: every source the production may cite, what it supports and the use it permits. */
export const referencesSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.enum(["production", "series", "campaign", "project"]).default("production"),
    seriesId: nonEmptyStringSchema.optional(),
    entries: z.array(sourceEntrySchema).superRefine((entries, ctx) => {
      // Cross-item invariant: ledger entry ids are unique across entries.
      const seen = new Set<string>();
      entries.forEach((entry, index) => {
        if (seen.has(entry.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "id"], message: "duplicates an earlier entry id" });
        seen.add(entry.id);
      });
    }),
  })
  .strict();

export type References = z.infer<typeof referencesSchema>;

export function validateReferences(value: unknown): StudioValidationResult<References> {
  return validateWithZod(referencesSchema, value);
}
