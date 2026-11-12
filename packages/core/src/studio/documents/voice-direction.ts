import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/voice-direction.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_VOICE_DIRECTION_SCHEMA_SHA256 = "3df32295daf88120ad57405f320214c6579378357f8ed74a25665153cfdb3ecb";

const voiceLineSchema = z
  .object({
    lineId: localIdSchema,
    speakerId: localIdSchema,
    delivery: nonEmptyStringSchema.optional(),
    pauses: nonEmptyStringSchema.optional(),
  })
  .strict();

/**
 * Which cast member speaks each line, and how. The joins to the script (lineId) and to the cast (speakerId) are
 * checked by the compile (L7), not here. lineId is unique within the document, a refinement the schema states in prose.
 */
export const voiceDirectionSchema = z
  .object({
    schemaVersion: z.literal(1),
    lines: z.array(voiceLineSchema).min(1).superRefine((lines, ctx) => {
      const seen = new Set<string>();
      lines.forEach((line, index) => {
        if (seen.has(line.lineId)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index, "lineId"], message: "duplicates an earlier lineId" });
        seen.add(line.lineId);
      });
    }),
  })
  .strict();

export type VoiceDirection = z.infer<typeof voiceDirectionSchema>;

export function validateVoiceDirection(value: unknown): StudioValidationResult<VoiceDirection> {
  return validateWithZod(voiceDirectionSchema, value);
}
