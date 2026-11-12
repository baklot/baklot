import { z } from "zod";
import {
  artifactRefSchema,
  audioRelationSchema,
  digestSchema,
  editorialTransitionMethodSchema,
  localIdSchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  positiveIntegerSchema,
} from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/timeline.schema.json. The mirror agreement test checks this pin. */
export const TIMELINE_SCHEMA_SHA256 = "bd392ee2ad95f1a9f0ad2d041b0396670d4bc7314ec3666852b271a491f9378f";

/** A deterministic treatment over a join (timeline.schema.json, #/$defs/transitionEffect). The edit decision shares it. */
export const transitionEffectSchema = z
  .object({
    kind: nonEmptyStringSchema,
    parameters: z.record(z.string(), z.unknown()),
  })
  .strict();

const takeItemSchema = z
  .object({
    kind: z.literal("take"),
    shotId: localIdSchema,
    take: artifactRefSchema,
    inFrame: nonNegativeIntegerSchema,
    outFrame: positiveIntegerSchema,
  })
  .strict();

const compositeItemSchema = z
  .object({
    kind: z.literal("composite"),
    shotId: localIdSchema,
    digest: digestSchema,
    durationInFrames: positiveIntegerSchema,
  })
  .strict();

const passageItemSchema = z
  .object({
    kind: z.literal("passage"),
    passageId: localIdSchema,
    digest: digestSchema,
    durationInFrames: positiveIntegerSchema,
  })
  .strict();

const itemSchema = z.discriminatedUnion("kind", [takeItemSchema, compositeItemSchema, passageItemSchema]);

/** An editorial transition between two adjacent items. A cut has no overlap, and a dissolve overlaps at least one frame. */
const transitionSchema = z
  .object({
    from: localIdSchema,
    to: localIdSchema,
    method: editorialTransitionMethodSchema,
    frames: nonNegativeIntegerSchema,
    audioRelation: audioRelationSchema,
    effect: transitionEffectSchema.optional(),
  })
  .strict()
  .superRefine((transition, ctx) => {
    if (transition.method === "cut" && transition.frames !== 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames"], message: "a cut has no overlap, so its frames are zero" });
    }
    if (transition.method === "dissolve" && transition.frames < 1) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["frames"], message: "a dissolve overlaps at least one frame" });
    }
  });

/**
 * The cut's placements and editorial transitions (phase 8, station 32). Refinements in this document: each shotId and
 * passageId appears once; a take's outFrame is greater than its inFrame; transitions[i] joins items[i] to items[i+1],
 * so there is one transition per join. Handle sufficiency and the frames a dissolve may use need the take records, so
 * the timeline gate checks them, not this mirror.
 */
export const timelineSchema = z
  .object({
    schemaVersion: z.literal(1),
    fps: positiveIntegerSchema,
    items: z.array(itemSchema).min(1),
    transitions: z.array(transitionSchema),
  })
  .strict()
  .superRefine((timeline, ctx) => {
    const ids = timeline.items.map((item) => (item.kind === "passage" ? item.passageId : item.shotId));
    const seen = new Set<string>();
    timeline.items.forEach((item, index) => {
      const id = ids[index] ?? "";
      if (seen.has(id)) {
        const field = item.kind === "passage" ? "passageId" : "shotId";
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["items", index, field], message: `${id} appears more than once` });
      }
      seen.add(id);
      if (item.kind === "take" && item.outFrame <= item.inFrame) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["items", index, "outFrame"],
          message: "outFrame is exclusive and greater than inFrame",
        });
      }
    });
    if (timeline.transitions.length !== timeline.items.length - 1) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["transitions"],
        message: `has ${timeline.transitions.length} transitions for ${timeline.items.length} items; transitions[i] joins items[i] to items[i+1]`,
      });
      return;
    }
    timeline.transitions.forEach((transition, index) => {
      if (transition.from !== ids[index]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["transitions", index, "from"], message: "must be the id of the item it leaves" });
      }
      if (transition.to !== ids[index + 1]) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["transitions", index, "to"], message: "must be the id of the item it joins" });
      }
    });
  });

export type Timeline = z.infer<typeof timelineSchema>;

export function validateTimeline(value: unknown): StudioValidationResult<Timeline> {
  return validateWithZod(timelineSchema, value);
}
