import { z } from "zod";
import { localIdSchema } from "../common.ts";
import { STUDIO_LOUDNESS_STANDARDS } from "../loudness-standards.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/mix.schema.json. The mirror agreement test checks this pin. */
export const MIX_SCHEMA_SHA256 = "bdaddf7b2808833ad9d6e2a352f732f406e0d7e5531f31964e8f0179a940f5f7";

/**
 * The delivery loudness envelope (mix.schema.json, #/$defs/loudnessExpectation). The master spec shares it, so both
 * documents state the same four fields and the same bounds.
 */
export const loudnessExpectationSchema = z
  .object({
    targetLufs: z.number(),
    toleranceLu: z.number().min(0),
    maxLoudnessRangeLu: z.number().min(0).nullable(),
    maxTruePeakDbfs: z.number(),
  })
  .strict();

/**
 * The selected standard, matching program target and gain for each stem.
 */
export const mixSchema = z
  .object({
    schemaVersion: z.literal(2),
    standard: localIdSchema,
    program: loudnessExpectationSchema,
    rule: z.enum(["normalize", "linear"]),
    stems: z.object({
      voice: z.object({ gainDb: z.number().min(-30).max(12).multipleOf(0.1) }).strict(),
      score: z.object({ gainDb: z.number().min(-30).max(12).multipleOf(0.1) }).strict(),
      bed: z.object({ gainDb: z.number().min(-30).max(12).multipleOf(0.1) }).strict(),
      effect: z.object({ gainDb: z.number().min(-30).max(12).multipleOf(0.1) }).strict(),
    }).strict(),
  })
  .strict()
  .superRefine((mix, ctx) => {
    const standard = STUDIO_LOUDNESS_STANDARDS.standards.find((item) => item.id === mix.standard);
    if (standard === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["standard"], message: "the loudness standard is not known" });
      return;
    }
    for (const key of ["targetLufs", "toleranceLu", "maxTruePeakDbfs", "maxLoudnessRangeLu"] as const) {
      if (mix.program[key] !== standard[key]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["program", key], message: "must match the selected standard" });
      }
    }
  });

export type Mix = z.infer<typeof mixSchema>;

export function validateMix(value: unknown): StudioValidationResult<Mix> {
  return validateWithZod(mixSchema, value);
}
