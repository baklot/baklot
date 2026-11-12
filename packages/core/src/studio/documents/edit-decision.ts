import { createHash } from "node:crypto";
import { z } from "zod";
import {
  audioRelationSchema,
  digestSchema,
  editorialTransitionMethodSchema,
  nonNegativeIntegerSchema,
  positiveIntegerSchema,
} from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";
import { placementKindSchema } from "./sound-edit.ts";
import { transitionEffectSchema } from "./timeline.ts";

/** The sha256 of contracts/studio/documents/edit-decision.schema.json. The mirror agreement test checks this pin. */
export const EDIT_DECISION_SCHEMA_SHA256 = "0665539b1ced4e0a19f911595bd03f2abe7bcd78fa8248fd5495393da0880fe9";

const takeSchema = z
  .object({
    digest: digestSchema,
    inFrame: nonNegativeIntegerSchema,
    outFrame: positiveIntegerSchema,
  })
  .strict();

const transitionSchema = z
  .object({
    from: digestSchema,
    to: digestSchema,
    method: editorialTransitionMethodSchema,
    frames: nonNegativeIntegerSchema,
    audioRelation: audioRelationSchema,
    effect: transitionEffectSchema.optional(),
  })
  .strict()
  .superRefine((transition, ctx) => {
    if (transition.method === "effect" && transition.effect === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["effect"], message: "an effect transition carries its effect" });
    }
  });

const placementSchema = z
  .object({
    kind: placementKindSchema,
    digest: digestSchema,
    startFrame: z.number().int(),
    durationInFrames: positiveIntegerSchema,
    volume: z.number().min(0),
    duckTo: z.number().min(0).optional(),
  })
  .strict()
  .superRefine((placement, ctx) => {
    if (placement.kind === "voice" && placement.duckTo === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["duckTo"], message: "a voice placement states the music level under it" });
    }
  });

const captionTimingSourceSchema = z
  .object({
    source: z.literal("narration_cues"),
    digest: digestSchema,
  })
  .strict();

type Placement = z.infer<typeof placementSchema>;

/** The canonical JSON of a value: sorted keys and no spaces. The same form as the converter's canonicalDigest. */
function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("non-finite number in a digested value");
    return JSON.stringify(value);
  }
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (typeof value === "object") {
    const source = value as Record<string, unknown>;
    return `{${Object.keys(source)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(source[key])}`)
      .join(",")}}`;
  }
  throw new Error(`non-JSON value of type ${typeof value}`);
}

/**
 * The caption timing digest: the canonical digest of the voice placements as [{digest, startFrame, durationInFrames}] in
 * cut order (edit-decision.schema.json, captionTimingSource). The schema cannot compute it, so the mirror does.
 */
function captionTimingDigest(placements: readonly Placement[]): string {
  const voices = placements
    .filter((placement) => placement.kind === "voice")
    .map((placement) => ({ digest: placement.digest, startFrame: placement.startFrame, durationInFrames: placement.durationInFrames }));
  return `sha256:${createHash("sha256").update(canonicalJson(voices)).digest("hex")}`;
}

/**
 * What the cut lock binds (phase 8, station 35; 02 section 7.5). Refinements in this document: each transition joins
 * adjacent takes (one transition per join, from and to are their digests); placements are sorted by startFrame and then
 * by digest; the caption timing digest is recomputed from the voice placements.
 */
export const editDecisionSchema = z
  .object({
    schemaVersion: z.literal(1),
    takes: z.array(takeSchema),
    transitions: z.array(transitionSchema),
    placements: z.array(placementSchema),
    captionTimingSource: captionTimingSourceSchema,
  })
  .strict()
  .superRefine((decision, ctx) => {
    const joins = Math.max(decision.takes.length - 1, 0);
    if (decision.transitions.length !== joins) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["transitions"],
        message: `has ${decision.transitions.length} transitions for ${decision.takes.length} takes; each transition joins two adjacent takes`,
      });
    } else {
      decision.transitions.forEach((transition, index) => {
        const from = decision.takes[index];
        const to = decision.takes[index + 1];
        if (from !== undefined && transition.from !== from.digest) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["transitions", index, "from"], message: "must be the digest of the take it leaves" });
        }
        if (to !== undefined && transition.to !== to.digest) {
          ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["transitions", index, "to"], message: "must be the digest of the take it joins" });
        }
      });
    }

    decision.placements.forEach((placement, index) => {
      const previous = decision.placements[index - 1];
      if (previous === undefined) return;
      const inOrder =
        placement.startFrame > previous.startFrame || (placement.startFrame === previous.startFrame && placement.digest >= previous.digest);
      if (!inOrder) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["placements", index, "startFrame"],
          message: "placements are sorted by startFrame, then by digest",
        });
      }
    });

    if (captionTimingDigest(decision.placements) !== decision.captionTimingSource.digest) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["captionTimingSource", "digest"],
        message: "is not the canonical digest of the voice placements in cut order",
      });
    }
  });

export type EditDecision = z.infer<typeof editDecisionSchema>;

export function validateEditDecision(value: unknown): StudioValidationResult<EditDecision> {
  return validateWithZod(editDecisionSchema, value);
}
