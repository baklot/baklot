import { z } from "zod";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const PICTURE_TREATMENT_SCHEMA_SHA256 = "9bb1fde2300788334f80c54f8e2edb6eb0a51265de4361b462e4b75b91c76b1a";

const channel = z.number().min(-0.3).max(0.3).multipleOf(0.001);
const rgb = z.object({ r: channel, g: channel, b: channel }).strict();
export const pictureFilterSchema = z.object({
  colorbalance: z.object({ shadows: rgb, midtones: rgb, highlights: rgb }).strict(),
  eq: z.object({
    contrast: z.number().min(0.7).max(1.3).multipleOf(0.001),
    brightness: z.number().min(-0.1).max(0.1).multipleOf(0.001),
    saturation: z.number().min(0.6).max(1.4).multipleOf(0.001),
    gamma: z.number().min(0.8).max(1.25).multipleOf(0.001),
  }).strict(),
}).strict();
export type PictureFilter = z.infer<typeof pictureFilterSchema>;

export const pictureTreatmentSchema = z.object({
  schemaVersion: z.literal(2),
  look: z.string().min(1).max(300),
  gradeIntent: z.string().min(1).max(600),
  filter: pictureFilterSchema,
}).strict();
export type PictureTreatment = z.infer<typeof pictureTreatmentSchema>;

export function validatePictureTreatment(value: unknown): StudioValidationResult<PictureTreatment> {
  return validateWithZod(pictureTreatmentSchema, value);
}
