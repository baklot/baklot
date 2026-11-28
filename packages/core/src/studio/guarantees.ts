import { z } from "zod";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_GUARANTEES_SCHEMA_SHA256 = "fcd62bba3add51a88938e3c2bfa20c313ee84eed45eef864193dc6642b6e1fcb";
export const STUDIO_GUARANTEE_IDS = ["still-approved-first", "starts-on-still", "product-shape-exact", "product-pixels-unchanged", "mark-exact", "loop-seamless", "lines-land-on-shots", "music-fits-picture", "edit-stays-in-place", "same-every-episode", "one-filter-every-shot", "speech-matches-line", "model-size-measured", "operation-exact", "sketch-per-shot", "sketch-keeps-the-look"] as const;
export const studioGuaranteeIdSchema = z.enum(STUDIO_GUARANTEE_IDS);
const text = z.string().min(1);
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
export const studioGuaranteeCheckedBySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("measurement"), tool: id, command: id }).strict(),
  z.object({ kind: z.literal("agent"), role: text }).strict(),
  z.object({ kind: z.literal("admission") }).strict(),
  z.object({ kind: z.literal("instrument"), id }).strict(),
]);
const guarantee = z.object({ says: text, check: text, checkedBy: studioGuaranteeCheckedBySchema.optional() }).strict();
export const studioGuaranteesSchema = z.object({
  schemaVersion: z.literal(1), guarantees: z.object({
    "still-approved-first": guarantee,
    "starts-on-still": guarantee,
    "product-shape-exact": guarantee,
    "product-pixels-unchanged": guarantee,
    "mark-exact": guarantee,
    "loop-seamless": guarantee,
    "lines-land-on-shots": guarantee,
    "music-fits-picture": guarantee,
    "edit-stays-in-place": guarantee,
    "same-every-episode": guarantee,
    "one-filter-every-shot": guarantee,
    "speech-matches-line": guarantee,
    "model-size-measured": guarantee,
    "operation-exact": guarantee,
    "sketch-per-shot": guarantee,
    "sketch-keeps-the-look": guarantee,
  }).strict()
}).strict();
export type StudioGuaranteeId = z.infer<typeof studioGuaranteeIdSchema>;
export type StudioGuaranteeCheckedBy = z.infer<typeof studioGuaranteeCheckedBySchema>;
export type StudioGuarantees = z.infer<typeof studioGuaranteesSchema>;
export function validateStudioGuarantees(value: unknown): StudioValidationResult<StudioGuarantees> { return validateWithZod(studioGuaranteesSchema, value); }
