import { z } from "zod";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/mix.schema.json. The mirror agreement test checks this pin. */
export const MIX_SCHEMA_SHA256 = "593b4b4c68ece7aae2d9a4552c5cda4ee54c7a6422b4b7a0bd8511003cf10ac7";

/**
 * The delivery loudness envelope (mix.schema.json, #/$defs/loudnessExpectation). The master spec shares it, so both
 * documents state the same four fields and the same bounds.
 */
export const loudnessExpectationSchema = z
  .object({
    targetLufs: z.number(),
    toleranceLu: z.number().min(0),
    maxLoudnessRangeLu: z.number().min(0),
    maxTruePeakDbfs: z.number(),
  })
  .strict();

/**
 * The program loudness target and the rule the rendered mix is measured against (phase 9, station 37). The schema
 * states every rule a single document can check, so this mirror adds no refinement.
 */
export const mixSchema = z
  .object({
    schemaVersion: z.literal(1),
    program: loudnessExpectationSchema,
    rule: z.enum(["normalize", "linear"]),
  })
  .strict();

export type Mix = z.infer<typeof mixSchema>;

export function validateMix(value: unknown): StudioValidationResult<Mix> {
  return validateWithZod(mixSchema, value);
}
