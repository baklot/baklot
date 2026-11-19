import { z } from "zod";
import { canonKeySchema, digestSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/canon.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_CANON_SCHEMA_SHA256 = "9d7866c9b273b9b79e25f958249f9f0a782d7b429446f21ef5128b5e74f38cec";

const referenceAssetSchema = z
  .object({
    name: nonEmptyStringSchema,
    digest: digestSchema,
  })
  .strict();

const canonEntrySchema = z
  .object({
    key: canonKeySchema,
    domain: z.enum(["character", "environment", "prop", "style", "music", "rule"]),
    body: z.record(z.string(), z.unknown()),
    referenceAssets: z.array(referenceAssetSchema).optional(),
  })
  .strict();

/** The rules every shot, still, voice and caption must keep, as canon entries that shots reference by key. */
export const canonSchema = z
  .object({
    schemaVersion: z.literal(1),
    scope: z.enum(["production", "series", "campaign", "client", "project"]),
    entries: z.array(canonEntrySchema).superRefine((entries, ctx) => {
      // Cross-item invariant: canon keys are unique across entries.
      const seen = new Set<string>();
      entries.forEach((entry, index) => {
        if (seen.has(entry.key)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "key"], message: "duplicates an earlier canon key" });
        }
        seen.add(entry.key);
      });
    }),
  })
  .strict();

export type Canon = z.infer<typeof canonSchema>;

export function validateCanon(value: unknown): StudioValidationResult<Canon> {
  return validateWithZod(canonSchema, value);
}
