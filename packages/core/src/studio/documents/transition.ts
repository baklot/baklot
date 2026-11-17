import { z } from "zod";
import {
  audioRelationSchema,
  contractTransitionMethodSchema,
  correspondenceSchema,
  localIdSchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  transitionIdSchema,
} from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/transition.schema.json. The mirror agreement test checks this pin. */
export const TRANSITION_SCHEMA_SHA256 = "6ae883333e3c8b2d120787b6130d5cabb73f10b44888e64165146e8dff9526f3";

/**
 * A contract transition between two shots: a match or a generated bridge (phase 6, station 23).
 * Refinements in this document: the id is from and to joined by ~; a match carries correspondence; no other method does.
 */
export const transitionSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: transitionIdSchema,
    from: localIdSchema,
    to: localIdSchema,
    intent: nonEmptyStringSchema,
    method: contractTransitionMethodSchema,
    frames: nonNegativeIntegerSchema,
    correspondence: correspondenceSchema.optional(),
    audioRelation: audioRelationSchema,
    audioOverlapFrames: z.number().int().min(1).max(300).optional(),
    prompt: nonEmptyStringSchema.optional(),
  })
  .strict()
  .superRefine((transition, ctx) => {
    if (transition.id !== `${transition.from}~${transition.to}`) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["id"],
        message: `must be from and to joined by ~ (${transition.from}~${transition.to})`,
      });
    }
    if (transition.method === "match" && transition.correspondence === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["correspondence"], message: "required for a match" });
    }
    if (transition.method !== "match" && transition.correspondence !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["correspondence"], message: "allowed only for a match" });
    }
  });

export type Transition = z.infer<typeof transitionSchema>;

export function validateTransition(value: unknown): StudioValidationResult<Transition> {
  return validateWithZod(transitionSchema, value);
}
