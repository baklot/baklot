import { z } from "zod";
import { dateSchema, nonEmptyStringSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_CAPTION_RULES_SCHEMA_SHA256 = "ada0100dd0542f3e131ed893e94d9fcd3b7fdd7bbb18691e44ac2610831dd395";
export const STUDIO_CAPTION_RULES_DATA_SHA256 = "d4cbec639ddd0e9ea86aaa731e947d8bac40d0764e49f0e4127cce751dce30e1";

export const studioCaptionRulesSchema = z.object({
  schemaVersion: z.literal(1),
  maxCharactersPerLine: z.number().int().min(1),
  maxLines: z.number().int().min(1),
  minDurationSeconds: z.number().positive(),
  maxDurationSeconds: z.number().positive(),
  pause: z.object({ noiseDb: z.number(), minSeconds: z.number().positive() }).strict(),
  sources: z.array(z.object({
    url: nonEmptyStringSchema,
    read: dateSchema,
    quote: z.array(nonEmptyStringSchema).min(1),
  }).strict()).min(1),
}).strict();

export type StudioCaptionRules = z.infer<typeof studioCaptionRulesSchema>;

/** Runtime copy of contracts/studio/caption-rules.json. */
export const STUDIO_CAPTION_RULES: StudioCaptionRules = studioCaptionRulesSchema.parse({
  "schemaVersion": 1,
  "maxCharactersPerLine": 42,
  "maxLines": 2,
  "minDurationSeconds": 0.8333,
  "maxDurationSeconds": 7,
  "pause": {
    "noiseDb": -40,
    "minSeconds": 0.25
  },
  "sources": [
    {
      "url": "https://partnerhelp.netflixstudios.com/hc/en-us/articles/215758617-Timed-Text-Style-Guide-General-Requirements",
      "read": "2026-11-16",
      "quote": [
        "Minimum duration: 5/6 (five-sixths) of a second per subtitle event (e.g. 20 frames for 24fps)",
        "Maximum duration: 7 seconds per subtitle event",
        "2 lines maximum"
      ]
    },
    {
      "url": "https://partnerhelp.netflixstudios.com/hc/en-us/articles/217350977-English-USA-Timed-Text-Style-Guide",
      "read": "2026-11-16",
      "quote": [
        "42 characters per line",
        "Maximum two lines."
      ]
    }
  ]
});

export function validateStudioCaptionRules(value: unknown): StudioValidationResult<StudioCaptionRules> {
  return validateWithZod(studioCaptionRulesSchema, value);
}
