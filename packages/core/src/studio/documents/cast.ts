import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/cast.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_CAST_SCHEMA_SHA256 = "07d467ca04e59ea9b96b723195a392cc74126c212a45e6f13d5e3fb7e3ea1dc4";

const characterSchema = z
  .object({
    role: z.literal("character"),
    id: localIdSchema,
    name: nonEmptyStringSchema,
    visualIdentity: nonEmptyStringSchema,
    voiceDescription: nonEmptyStringSchema.optional(),
    referenceImages: z.array(z.object({ digest: digestSchema, view: z.enum(["front", "three_quarter", "profile"]) }).strict())
      .min(1).max(3).superRefine((images, ctx) => {
        const seen = new Set<string>();
        images.forEach((image, index) => {
          if (seen.has(image.view)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "view"], message: "duplicates an earlier reference view" });
          seen.add(image.view);
        });
      }).optional(),
    voice: z.object({ provider: nonEmptyStringSchema, voiceId: nonEmptyStringSchema, settings: z.record(z.string(), z.unknown()) }).strict().optional(),
  })
  .strict();

const narratorSchema = z
  .object({
    role: z.literal("narrator"),
    id: localIdSchema,
    name: nonEmptyStringSchema,
    voiceId: nonEmptyStringSchema,
    provider: nonEmptyStringSchema.optional(),
    settings: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

/** A known person carries requirement flags only. Rights evidence lives in the rights ledger. */
const knownPersonSchema = z
  .object({
    role: z.literal("known_person"),
    id: localIdSchema,
    name: nonEmptyStringSchema,
    personId: nonEmptyStringSchema,
    rightsRequired: z.object({ likeness: z.boolean(), voice: z.boolean() }).strict(),
  })
  .strict();

const productSchema = z
  .object({
    role: z.literal("product"),
    id: localIdSchema,
    name: nonEmptyStringSchema,
    identityDigest: digestSchema,
    geometryReference: z.union([nonEmptyStringSchema, z.object({ artifactId: z.string().regex(/^product\/[A-Za-z0-9][A-Za-z0-9._~-]*$/) }).strict()]),
  })
  .strict();

/** The cast: who appears, narrates or speaks, and what must be on record before any of them is generated or depicted. */
export const castSchema = z
  .object({
    schemaVersion: z.literal(1),
    members: z
      .array(z.discriminatedUnion("role", [characterSchema, narratorSchema, knownPersonSchema, productSchema]))
      .superRefine((members, ctx) => {
        // Cross-item invariant: member ids are unique across members.
        const seen = new Set<string>();
        members.forEach((member, index) => {
          if (seen.has(member.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "id"], message: "duplicates an earlier member id" });
          seen.add(member.id);
        });
      }),
  })
  .strict();

export type Cast = z.infer<typeof castSchema>;

export function validateCast(value: unknown): StudioValidationResult<Cast> {
  return validateWithZod(castSchema, value);
}
