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
export const SOUND_EDIT_SCHEMA_SHA256 = "279cf00a05839085292bdab3a96fb5db1e933e1f9526456de7bdcfe83b1a6813";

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

/**
 * Every voice, score, bed and effect placement, keyed by placementId, and the intentional silences (phase 8, station 34).
 * The schema states every rule a single document can check. Anchors resolving to shots, speech overlap and silences
 * inside placements need the timeline, so the gates and the derivation check them, not this mirror. Adds no refinement.
 */
export const soundEditSchema = z
  .object({
    schemaVersion: z.literal(1),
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
        .strict(),
    ),
  })
  .strict();

export type SoundEdit = z.infer<typeof soundEditSchema>;

export function validateSoundEdit(value: unknown): StudioValidationResult<SoundEdit> {
  return validateWithZod(soundEditSchema, value);
}
