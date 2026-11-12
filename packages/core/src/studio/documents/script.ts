import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/script.schema.json. The mirror agreement test checks this pin. */
export const SCRIPT_SCHEMA_SHA256 = "19149982064c6cb72a021c959df354c3aff2f5a2676b01259cdcbc0e30e89919";

const sceneSchema = z
  .object({
    id: localIdSchema,
    heading: nonEmptyStringSchema,
    argumentPurpose: nonEmptyStringSchema,
    beatIds: z.array(localIdSchema).min(1),
  })
  .strict();

const holdSchema = z
  .object({
    id: localIdSchema,
    frames: positiveIntegerSchema.max(180),
    intent: nonEmptyStringSchema,
  })
  .strict();

const lineSchema = z
  .object({
    id: localIdSchema,
    beatId: localIdSchema,
    text: nonEmptyStringSchema,
    hold: holdSchema.optional(),
  })
  .strict();

/**
 * Scenes and lines (station 16, phase 5). Cross-item invariants in this document: scene ids are unique, a beat id
 * appears at most once across all scenes (each scene's beats are its own run), and line ids are unique.
 * The schema also says a line's beatId names a beat of the beat map, and that every beat belongs to a scene, and that
 * each scene's run is the next consecutive run of the beat map. Those rules name the beat map, another document, so the
 * compile checks them, not this mirror.
 */
export const scriptSchema = z
  .object({
    schemaVersion: z.literal(1),
    scenes: z.array(sceneSchema).min(1),
    lines: z.array(lineSchema).min(1),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const sceneIds = new Set<string>();
    doc.scenes.forEach((scene, index) => {
      if (sceneIds.has(scene.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scenes", index, "id"], message: "duplicates an earlier scene" });
      }
      sceneIds.add(scene.id);
    });
    const beatScene = new Map<string, number>();
    doc.scenes.forEach((scene, sceneIndex) => {
      scene.beatIds.forEach((beatId, position) => {
        if (beatScene.has(beatId)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["scenes", sceneIndex, "beatIds", position],
            message: "already belongs to a scene; a beat is in one scene only",
          });
        }
        beatScene.set(beatId, sceneIndex);
      });
    });
    const lineIds = new Set<string>();
    doc.lines.forEach((line, index) => {
      if (lineIds.has(line.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lines", index, "id"], message: "duplicates an earlier line" });
      }
      lineIds.add(line.id);
    });
  });

export type Script = z.infer<typeof scriptSchema>;

export function validateScript(value: unknown): StudioValidationResult<Script> {
  return validateWithZod(scriptSchema, value);
}
