import { z } from "zod";
import { audioRelationSchema, digestSchema, editorialTransitionMethodSchema, localIdSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, transitionIdSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const TRANSITION_INTENT_SCHEMA_SHA256 = "0530fbb66a56209486cb5aef70956209929406a066fccd5e3ebd80cc2a179fb2";
/** The effects the renderer draws (L-IJ 3.6). */
export const TRANSITION_EFFECT_KINDS = ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"] as const;
export const transitionIntentSchema = z.object({
  schemaVersion: z.literal(1), id: transitionIdSchema, from: localIdSchema, to: localIdSchema,
  intent: nonEmptyStringSchema, method: editorialTransitionMethodSchema, frames: nonNegativeIntegerSchema,
  audioRelation: audioRelationSchema, audioOverlapFrames: z.number().int().min(1).max(300).optional(),
  replacesContractDigest: digestSchema.optional(),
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

/**
 * An intent stored before the effect vocabulary, the audio overlap rule and the frames rule were enforced: an effect names any kind and carries
 * any parameters, the audio overlap is optional whatever the relation, and a cut or a dissolve carries any frame count.
 */
export type StoredTransitionIntent = Omit<TransitionIntent, "effect"> & { readonly effect?: { readonly kind: string; readonly parameters: Readonly<Record<string, unknown>> } | undefined };
const storedTransitionIntentSchema = z.object({
  schemaVersion: z.literal(1), id: transitionIdSchema, from: localIdSchema, to: localIdSchema,
  intent: nonEmptyStringSchema, method: editorialTransitionMethodSchema, frames: nonNegativeIntegerSchema,
  audioRelation: audioRelationSchema, audioOverlapFrames: z.number().int().min(1).max(300).optional(),
  replacesContractDigest: digestSchema.optional(),
  effect: z.object({ kind: nonEmptyStringSchema, parameters: z.record(z.unknown()) }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.id !== `${value.from}~${value.to}`) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "must be from and to joined by ~" });
  if ((value.method === "effect") !== (value.effect !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["effect"], message: value.method === "effect" ? "required for an effect" : "allowed only for an effect" });
});
/**
 * For a document already stored: the rules stored documents were held to when they were written, so a production made before the newer rules still
 * reads. A revision written now is held to `validateTransitionIntent`.
 */
export function validateStoredTransitionIntent(value: unknown): StudioValidationResult<StoredTransitionIntent> {
  return validateWithZod(storedTransitionIntentSchema, value);
}
