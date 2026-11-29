import { z } from "zod";
import { audioRelationSchema, editorialTransitionMethodSchema, localIdSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, transitionIdSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const TRANSITION_INTENT_SCHEMA_SHA256 = "766e8a2fb7aedfbafb0ffe3dd639c669eefe2f1a58dd82bd3635383077a1ea9d";
/** The effects the renderer draws (L-IJ 3.6). */
export const TRANSITION_EFFECT_KINDS = ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"] as const;
export const transitionIntentSchema = z.object({
  schemaVersion: z.literal(1), id: transitionIdSchema, from: localIdSchema, to: localIdSchema,
  intent: nonEmptyStringSchema, method: editorialTransitionMethodSchema, frames: nonNegativeIntegerSchema,
  audioRelation: audioRelationSchema, audioOverlapFrames: z.number().int().min(1).max(300).optional(),
  effect: z.object({ kind: z.enum(TRANSITION_EFFECT_KINDS), parameters: z.object({}).strict() }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.id !== `${value.from}~${value.to}`) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "must be from and to joined by ~" });
  const overlapped = value.audioRelation === "j_cut" || value.audioRelation === "l_cut";
  if (overlapped !== (value.audioOverlapFrames !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["audioOverlapFrames"], message: overlapped ? "required for a J-cut and an L-cut" : "allowed only for a J-cut and an L-cut" });
  if ((value.method === "cut") !== (value.frames === 0)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames"], message: value.method === "cut" ? "a cut has 0 frames" : "a dissolve and an effect have at least 1 frame" });
  if ((value.method === "effect") !== (value.effect !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["effect"], message: value.method === "effect" ? "required for an effect" : "allowed only for an effect" });
});
export type TransitionIntent = z.infer<typeof transitionIntentSchema>;
export function validateTransitionIntent(value: unknown): StudioValidationResult<TransitionIntent> {
  return validateWithZod(transitionIntentSchema, value);
}
