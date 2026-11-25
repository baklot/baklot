import { z } from "zod";
import {
  artifactRefSchema,
  localIdSchema,
  nonEmptyStringSchema,
  nonNegativeIntegerSchema,
  positiveIntegerSchema,
} from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/sound-edit.schema.json. The mirror agreement test checks this pin. */
export const SOUND_EDIT_SCHEMA_SHA256 = "f5d29de87b5bd5f56135a681a9ebcfbe052f12b5214a52153739fdb6cfcc2e6e";

/** A placement kind (sound-edit.schema.json, #/$defs/placementKind). The edit decision shares it. */
export const placementKindSchema = z.enum(["voice", "score", "bed", "effect"]);

const placementSchema = z
  .object({
    kind: placementKindSchema,
    artifact: artifactRefSchema,
    anchor: z
      .object({
        shotId: localIdSchema,
        offsetFrames: z.number().int(),
      })
      .strict(),
    sourceInFrame: nonNegativeIntegerSchema,
    durationInFrames: positiveIntegerSchema,
    volume: z.number().min(0).max(4),
    duckTo: z.number().min(0).max(4).optional(),
    fadeInFrames: nonNegativeIntegerSchema,
    fadeOutFrames: nonNegativeIntegerSchema,
    loop: z.boolean().optional(),
  })
  .strict()
  .superRefine((placement, ctx) => {
    if (placement.kind === "voice" && placement.duckTo === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["duckTo"], message: "a voice placement states the music level under it" });
    }
    if (placement.kind !== "voice" && placement.duckTo !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["duckTo"], message: "only a voice placement sets the music level under it" });
    }
    if (placement.kind === "bed" && placement.loop === undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["loop"], message: "a bed states whether it loops" });
    }
    if (placement.kind !== "bed" && placement.loop !== undefined) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["loop"], message: "only a bed can loop" });
    }
    if (placement.fadeInFrames + placement.fadeOutFrames > placement.durationInFrames) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["fadeOutFrames"], message: "the combined fades cannot exceed the placement duration" });
    }
  });

/**
 * Placements are keyed by id and anchored to the timeline. The mirror checks the spans and kind-specific fields.
 * Anchor resolution and speech overlap need the timeline and are checked separately.
 */
export const soundEditSchema = z
  .object({
    schemaVersion: z.literal(2),
    placements: z
      .record(z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/), placementSchema)
      .refine((placements) => Object.keys(placements).length > 0, "must name at least one placement"),
    intentionalSilences: z.array(
      z
        .object({
          startFrame: nonNegativeIntegerSchema,
          endFrame: positiveIntegerSchema,
          reason: nonEmptyStringSchema,
        })
        .strict()
        .refine((silence) => silence.endFrame > silence.startFrame, { path: ["endFrame"], message: "the end follows the start" }),
    ),
    duckRampFrames: z.number().int().min(1).max(60),
  })
  .strict();

export type SoundEdit = z.infer<typeof soundEditSchema>;

export function validateSoundEdit(value: unknown): StudioValidationResult<SoundEdit> {
  return validateWithZod(soundEditSchema, value);
}
