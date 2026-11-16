import { z } from "zod";
import { dateSchema, localIdSchema, nonEmptyStringSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of the schema and the data file mirrored below. */
export const STUDIO_LOUDNESS_STANDARDS_SCHEMA_SHA256 = "508f1508ac793d0f72e17392aa1760ce0b13410eb1f076f9d67e6f7abebb5fae";
export const STUDIO_LOUDNESS_STANDARDS_DATA_SHA256 = "0fc52cbb7617de1316632b03d71922d2d57b6e43d4eb0926a8c9c0a51439051b";

const standardSchema = z.object({
  id: localIdSchema,
  name: nonEmptyStringSchema,
  targetLufs: z.number(),
  toleranceLu: z.number().min(0),
  maxTruePeakDbfs: z.number(),
  maxLoudnessRangeLu: z.number().min(0).nullable(),
  source: z.object({
    url: nonEmptyStringSchema,
    read: dateSchema,
    quote: z.array(nonEmptyStringSchema).min(1),
  }).strict(),
}).strict();

export const studioLoudnessStandardsSchema = z.object({
  schemaVersion: z.literal(1),
  standards: z.array(standardSchema).min(1),
}).strict().superRefine((catalog, ctx) => {
  const seen = new Set<string>();
  catalog.standards.forEach((standard, index) => {
    if (seen.has(standard.id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["standards", index, "id"], message: "duplicates an earlier standard id" });
    }
    seen.add(standard.id);
  });
});

export type StudioLoudnessStandards = z.infer<typeof studioLoudnessStandardsSchema>;
export type StudioLoudnessStandard = z.infer<typeof standardSchema>;

/** Runtime copy of contracts/studio/loudness-standards.json; the contract test checks the copy and both pins. */
export const STUDIO_LOUDNESS_STANDARDS: StudioLoudnessStandards = studioLoudnessStandardsSchema.parse({
  schemaVersion: 1,
  standards: [
    {
      id: "ebu-r128",
      name: "Television and streaming (EBU R 128)",
      targetLufs: -23,
      toleranceLu: 0.2,
      maxTruePeakDbfs: -1,
      maxLoudnessRangeLu: null,
      source: {
        url: "https://tech.ebu.ch/docs/r/r128v5_0.pdf",
        read: "2026-11-16",
        quote: [
          "that the Programme Loudness Level shall be normalised to a Target Level of −23.0 LUFS.",
          "Where attaining the Target Level is not achievable practically (for example, live programmes), a tolerance of ±1.0 LU is permitted.",
          "that for the implementation of Loudness workflows (for example, in Quality Control environments) a tolerance of ±0.2 LU is allowed in order to take account of measurement errors;",
          "that the True Peak Level of a programme shall not exceed −1 dBTP (dB True Peak) during production (linear audio), measured with a meter compliant with ITU-R BS.1770 and EBU Tech 3341.",
          "that the measure Loudness Range (measured in compliance with EBU Tech 3342 [6]) may be used to evaluate the loudness variation of a programme",
        ],
      },
    },
    {
      id: "apple-podcasts",
      name: "Podcasts (Apple Podcasts)",
      targetLufs: -16,
      toleranceLu: 1,
      maxTruePeakDbfs: -1,
      maxLoudnessRangeLu: null,
      source: {
        url: "https://podcasters.apple.com/support/893-audio-requirements",
        read: "2026-11-16",
        quote: [
          "we recommend that the audio signals are preconditioned so the overall loudness remains around -16 dB LKFS, with a +/- 1 dB tolerance, and that the true-peak value doesn’t exceed -1 dB FS.",
        ],
      },
    },
  ],
});

export function validateStudioLoudnessStandards(value: unknown): StudioValidationResult<StudioLoudnessStandards> {
  return validateWithZod(studioLoudnessStandardsSchema, value);
}

export const studioLoudnessStandardsDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/standard": (value) => validateWithZod(standardSchema, value),
};
