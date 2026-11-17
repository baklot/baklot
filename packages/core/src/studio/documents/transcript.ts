import { z } from "zod";
import { artifactRefSchema, localIdSchema, nonNegativeIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const TRANSCRIPT_SCHEMA_SHA256 = "9d076e0775f1829e9ba1b4039092f3385ee69e1f2d3157078620c586215c8118";
export const transcriptSchema = z.object({
  schemaVersion: z.literal(1), recordingId: localIdSchema, recording: artifactRefSchema,
  words: z.array(z.object({
    text: z.string().min(1).refine((value) => [...value].length <= 100, "must be at most 100 characters"),
    startMs: nonNegativeIntegerSchema, endMs: nonNegativeIntegerSchema,
  }).strict().superRefine((word, ctx) => {
    if (word.endMs < word.startMs) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["endMs"], message: "must not precede startMs" });
  })).max(200_000),
  text: z.string().refine((value) => [...value].length <= 2_000_000, "must be at most 2000000 characters"),
}).strict();
export type Transcript = z.infer<typeof transcriptSchema>;
export function validateTranscript(value: unknown): StudioValidationResult<Transcript> {
  return validateWithZod(transcriptSchema, value);
}
