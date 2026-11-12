import { z } from "zod";
import { nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/direction-book.schema.json. The mirror agreement test checks this pin. */
export const DIRECTION_BOOK_SCHEMA_SHA256 = "ae3aef741d2546c6a5d2e23a6a9193e550e4b0cd4ef960d307fa50539525aee8";

const cameraMoveSchema = z.enum(["static", "push_in", "pull_back", "pan_left", "pan_right", "tilt_up", "tilt_down", "orbit", "tracking"]);

/**
 * The production's look, camera language and grade intent (phase 6, station 20). Cross-item invariants: camera moves
 * and shot types are unique. Shot types name a catalog id in the shot grammar, which the compile checks.
 */
export const directionBookSchema = z
  .object({
    schemaVersion: z.literal(1),
    look: nonEmptyStringSchema,
    gradeIntent: nonEmptyStringSchema.optional(),
    cameraLanguage: z
      .array(cameraMoveSchema)
      .min(1)
      .refine((moves) => new Set(moves).size === moves.length, "must be unique"),
    // The schema states minLength 1 for shot type ids, not the whitespace rule of nonEmptyString.
    shotTypes: z
      .array(z.string().min(1))
      .min(1)
      .refine((shotTypes) => new Set(shotTypes).size === shotTypes.length, "must be unique"),
    rules: z.array(nonEmptyStringSchema),
    shotDefaults: z.array(nonEmptyStringSchema),
  })
  .strict();

export type DirectionBook = z.infer<typeof directionBookSchema>;

export function validateDirectionBook(value: unknown): StudioValidationResult<DirectionBook> {
  return validateWithZod(directionBookSchema, value);
}
