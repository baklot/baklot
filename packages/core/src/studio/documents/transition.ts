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
export const TRANSITION_SCHEMA_SHA256 = "2f5ad2e775efb165077a2faac2d6e54e6c897a51826a404cd49dc7b0b3b9f34b";

const transitionShape = z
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
  .strict();

type TransitionShape = z.infer<typeof transitionShape>;

function refineTransition(transition: TransitionShape, ctx: z.RefinementCtx, requirePrompt: boolean): void {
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
  if (requirePrompt && transition.method === "generated_bridge" && transition.prompt === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["prompt"], message: "required for a generated bridge" });
  }
  if (transition.method !== "match" && transition.correspondence !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["correspondence"], message: "allowed only for a match" });
  }
}

/**
 * A contract transition between two shots: a match or a generated bridge (phase 6, station 23).
 * Refinements in this document: the id is from and to joined by ~; a match carries correspondence; no other method does; a generated bridge
 * carries its prompt. What is written is held to all of them.
 */
export const transitionSchema = transitionShape.superRefine((transition, ctx) => refineTransition(transition, ctx, true));

/**
 * What was stored before a generated bridge had to carry its prompt still reads: the same document without that one refinement. A stored
 * bridge with no prompt reads as a bridge with no prompt (it is held, and a request for it is refused where the prompt is used), and the next
 * revision written for it is the strict kind.
 */
export const transitionStoredSchema = transitionShape.superRefine((transition, ctx) => refineTransition(transition, ctx, false));

export type Transition = z.infer<typeof transitionSchema>;

export function validateTransition(value: unknown): StudioValidationResult<Transition> {
  return validateWithZod(transitionSchema, value);
}

/** For a document already stored: every rule that stored documents were ever held to, and not the ones added since. */
export function validateStoredTransition(value: unknown): StudioValidationResult<Transition> {
  return validateWithZod(transitionStoredSchema, value);
}
