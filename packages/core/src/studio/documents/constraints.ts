import { z } from "zod";
import {
  aspectRatioSchema,
  durationEnvelopeSchema,
  nonEmptyStringSchema,
  positiveIntegerSchema,
  prohibitionSchema,
  resolutionSchema,
} from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/constraints.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_CONSTRAINTS_SCHEMA_SHA256 = "56489b80a0caacbedb3ee5f6043305ecc7459254603c694683651aeb0a69ffe3";

const pictureTimebaseSchema = z
  .object({
    kind: z.literal("picture"),
    aspect: aspectRatioSchema,
    resolution: resolutionSchema,
    fps: positiveIntegerSchema,
    envelope: durationEnvelopeSchema,
  })
  .strict();

const audioTimebaseSchema = z
  .object({
    kind: z.literal("audio"),
    sampleRate: positiveIntegerSchema,
    envelope: z.object({ minSamples: positiveIntegerSchema, maxSamples: positiveIntegerSchema }).strict(),
  })
  .strict();

const rightsRequirementSchema = z
  .object({
    kind: z.enum(["likeness", "voice", "consent", "source_licence", "music_licence"]),
    subject: nonEmptyStringSchema,
    scope: z.enum(["production", "shot", "cue"]),
  })
  .strict();

/** The limits every output and shot must satisfy. Only a person's direct edit changes a prohibition. */
export const constraintsSchema = z
  .object({
    schemaVersion: z.literal(1),
    timebase: z.discriminatedUnion("kind", [pictureTimebaseSchema, audioTimebaseSchema]),
    prohibitions: z.array(prohibitionSchema).superRefine((prohibitions, ctx) => {
      // Cross-item invariant: a production-scope prohibition is listed once.
      const seen = new Set<string>();
      prohibitions.forEach((prohibition, index) => {
        const key = JSON.stringify([prohibition.kind, prohibition.detail]);
        if (seen.has(key)) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "duplicates an earlier prohibition" });
        }
        seen.add(key);
      });
    }),
    rightsRequirements: z.array(rightsRequirementSchema),
  })
  .strict();

export type Constraints = z.infer<typeof constraintsSchema>;

export function validateConstraints(value: unknown): StudioValidationResult<Constraints> {
  return validateWithZod(constraintsSchema, value);
}
