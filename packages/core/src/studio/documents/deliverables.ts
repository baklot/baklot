import { z } from "zod";
import { artifactIdSchema, aspectRatioSchema, nonEmptyStringSchema, positiveIntegerSchema, resolutionSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/deliverables.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_DELIVERABLES_SCHEMA_SHA256 = "28e4fb13523ac96576bfd28964349a4a5bcba9d3e81c04aae81107072ad476d5";

const pictureOutputSchema = z
  .object({
    kind: z.literal("picture"),
    aspect: aspectRatioSchema,
    resolution: resolutionSchema,
    fps: positiveIntegerSchema,
    framing: nonEmptyStringSchema.optional(),
  })
  .strict();

const soundOutputSchema = z
  .object({
    kind: z.literal("sound"),
    mixTarget: nonEmptyStringSchema,
  })
  .strict();

/** The picture and sound outputs the production must deliver, keyed by output artifact id. */
export const deliverablesSchema = z
  .object({
    schemaVersion: z.literal(1),
    outputs: z
      .record(artifactIdSchema, z.discriminatedUnion("kind", [pictureOutputSchema, soundOutputSchema]))
      .refine((outputs) => Object.keys(outputs).length >= 1, "must hold at least one output"),
  })
  .strict();

export type Deliverables = z.infer<typeof deliverablesSchema>;

export function validateDeliverables(value: unknown): StudioValidationResult<Deliverables> {
  return validateWithZod(deliverablesSchema, value);
}
