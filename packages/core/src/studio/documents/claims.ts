import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/claims.schema.json. The mirror agreement test checks this pin. */
export const CLAIMS_SCHEMA_SHA256 = "5d77067e92945dae2f191578a9fd0a881b3a93ed74fff67e4d1bd14f33eeaadf";

const claimSchema = z
  .object({
    id: localIdSchema,
    lineIds: z
      .array(localIdSchema)
      .min(1)
      .refine((lineIds) => new Set(lineIds).size === lineIds.length, "must be unique"),
    assertion: nonEmptyStringSchema,
    classification: nonEmptyStringSchema.optional(),
    sourceIds: z
      .array(localIdSchema)
      .min(1)
      .refine((sourceIds) => new Set(sourceIds).size === sourceIds.length, "must be unique"),
  })
  .strict();

/**
 * Claims and their substantiation (station 18, phase 5). Cross-item invariant in this document: claim ids are unique.
 * Every lineIds entry must name a script line, and every sourceIds entry must name a source ledger entry. Those names
 * point at other documents, so the compile checks them, not this mirror.
 */
export const claimsSchema = z
  .object({
    schemaVersion: z.literal(1),
    claims: z.array(claimSchema).min(1),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const ids = new Set<string>();
    doc.claims.forEach((claim, index) => {
      if (ids.has(claim.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["claims", index, "id"], message: "duplicates an earlier claim" });
      }
      ids.add(claim.id);
    });
  });

export type Claims = z.infer<typeof claimsSchema>;

export function validateClaims(value: unknown): StudioValidationResult<Claims> {
  return validateWithZod(claimsSchema, value);
}
