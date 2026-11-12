import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/captions.schema.json. The mirror agreement test checks this pin. */
export const CAPTIONS_SCHEMA_SHA256 = "6c9d72e5502d254f1978c327d8a4fb038d831adcad3047da0cecd42ff114730f";

const cueSchema = z
  .object({
    cueId: localIdSchema,
    text: nonEmptyStringSchema,
    fromFrame: nonNegativeIntegerSchema,
    toFrame: positiveIntegerSchema,
  })
  .strict();

/**
 * The cue text and cue timing of the captions (phase 9, station 38; captions.schema.json). The schema states every rule
 * a single document can check, so this mirror adds no refinement. Its description assigns cue id uniqueness and time
 * order to the caption gate, and the timing source (every cue a narration span on the cut) needs the sound edit, so this
 * document cannot check them alone.
 */
export const captionsSchema = z
  .object({
    schemaVersion: z.literal(1),
    timingSource: z.literal("narration_cues"),
    cues: z.array(cueSchema).min(1),
  })
  .strict();

export type Captions = z.infer<typeof captionsSchema>;

export function validateCaptions(value: unknown): StudioValidationResult<Captions> {
  return validateWithZod(captionsSchema, value);
}
