import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/cast.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_CAST_SCHEMA_SHA256 = "93708c25f2e2b19bb1bdd07852195f8dd4710b67a03cf9b9726e02c8fb8abfc9";

const speechModel = nonEmptyStringSchema.max(500);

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
    voice: z.object({ provider: nonEmptyStringSchema, model: speechModel.optional(), voiceId: nonEmptyStringSchema, settings: z.record(z.string(), z.unknown()) }).strict().optional(),
  })
  .strict();

const narratorSchema = z
  .object({
    role: z.literal("narrator"),
    id: localIdSchema,
    name: nonEmptyStringSchema,
    voiceId: nonEmptyStringSchema,
    provider: nonEmptyStringSchema.optional(),
    model: speechModel.optional(),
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
          if (member.role === "narrator" && member.model !== undefined && member.provider === undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "provider"], message: "a speech model needs its provider" });
          }
          if (seen.has(member.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "id"], message: "duplicates an earlier member id" });
          seen.add(member.id);
        });
      }),
  })
  .strict();

export type Cast = z.infer<typeof castSchema>;

export function castVoicePin(member: Cast["members"][number] | undefined): { provider: string; model: string } | null {
  const voice = member?.role === "narrator" ? member : member?.role === "character" ? member.voice : undefined;
  return voice?.model !== undefined && voice.provider !== undefined ? { provider: voice.provider, model: voice.model } : null;
}

export function validateCast(value: unknown): StudioValidationResult<Cast> {
  return validateWithZod(castSchema, value);
}
