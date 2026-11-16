import { z } from "zod";
import { audioRelationSchema as relationSchema, localIdSchema, nonEmptyStringSchema, transitionIdSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const AUDIO_RELATION_SCHEMA_SHA256 = "9085ab7a42f22511fcf155573a2d670042c6f8da3d5215f409e9b00b8b2ac7a2";

export const audioRelationDocumentSchema = z.object({
  schemaVersion: z.literal(1), id: transitionIdSchema, from: localIdSchema, to: localIdSchema,
  intent: nonEmptyStringSchema, relation: relationSchema,
  overlapSamples: z.number().int().min(1).max(1_920_000).optional(),
}).strict().superRefine((value, ctx) => {
  if (value.id !== `${value.from}~${value.to}`) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "must be from and to joined by ~" });
  const overlaps = value.relation === "j_cut" || value.relation === "l_cut";
  if (overlaps !== (value.overlapSamples !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["overlapSamples"], message: overlaps ? "required for a J-cut or L-cut" : "allowed only for a J-cut or L-cut" });
});
export type AudioRelationDocument = z.infer<typeof audioRelationDocumentSchema>;
export function validateAudioRelation(value: unknown): StudioValidationResult<AudioRelationDocument> {
  return validateWithZod(audioRelationDocumentSchema, value);
}
