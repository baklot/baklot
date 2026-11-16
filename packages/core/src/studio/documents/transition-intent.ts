import { z } from "zod";
import { audioRelationSchema, editorialTransitionMethodSchema, localIdSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, transitionIdSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const TRANSITION_INTENT_SCHEMA_SHA256 = "fd980c4c5d734d269cb5ece02a911175065387c15cc5f51311333e33204ce7f0";
export const transitionIntentSchema = z.object({
  schemaVersion: z.literal(1), id: transitionIdSchema, from: localIdSchema, to: localIdSchema,
  intent: nonEmptyStringSchema, method: editorialTransitionMethodSchema, frames: nonNegativeIntegerSchema,
  audioRelation: audioRelationSchema, audioOverlapFrames: z.number().int().min(1).max(300).optional(),
  effect: z.object({ kind: nonEmptyStringSchema, parameters: z.record(z.unknown()) }).strict().optional(),
}).strict().superRefine((value, ctx) => {
  if (value.id !== `${value.from}~${value.to}`) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "must be from and to joined by ~" });
  if ((value.method === "effect") !== (value.effect !== undefined)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["effect"], message: value.method === "effect" ? "required for an effect" : "allowed only for an effect" });
});
export type TransitionIntent = z.infer<typeof transitionIntentSchema>;
export function validateTransitionIntent(value: unknown): StudioValidationResult<TransitionIntent> {
  return validateWithZod(transitionIntentSchema, value);
}
