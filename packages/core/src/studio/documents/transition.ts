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
export const TRANSITION_SCHEMA_SHA256 = "98ea59b658fed77ed3ccae6aae8a9e36b803ecfcc6da1199925964fc56ad1a9b";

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

function refineTransition(transition: TransitionShape, ctx: z.RefinementCtx, strictWrite: boolean): void {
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
  if (strictWrite && transition.method === "generated_bridge" && transition.prompt === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["prompt"], message: "required for a generated bridge" });
  }
  if (transition.method !== "match" && transition.correspondence !== undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["correspondence"], message: "allowed only for a match" });
  }
  if (strictWrite) {
    const overlapped = transition.audioRelation === "j_cut" || transition.audioRelation === "l_cut";
    if (overlapped !== (transition.audioOverlapFrames !== undefined)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["audioOverlapFrames"], message: overlapped ? "required for a J-cut and an L-cut" : "allowed only for a J-cut and an L-cut" });
    }
  }
}

/**
 * A contract transition between two shots: a match or a generated bridge (phase 6, station 23).
 * A match carries correspondence; a generated bridge carries its prompt; and only a J-cut or L-cut carries its required overlap.
 * What is written is held to all of them.
 */
export const transitionSchema = transitionShape.superRefine((transition, ctx) => refineTransition(transition, ctx, true));

/**
 * What was stored before the prompt and overlap rules still reads. A bridge without a prompt is held, and a missing overlap is
 * repaired before acceptance; the next revision written for either is the strict kind.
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
