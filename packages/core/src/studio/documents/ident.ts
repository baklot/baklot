import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_IDENT_SCHEMA_SHA256 = "7a1dd1b02c12b460949dd6bce2f8cefb44b160f0b70e4acf24d20e4c09ce529d";

export const identSchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(["client", "campaign"]),
  id: localIdSchema,
  name: nonEmptyStringSchema,
  compositionId: z.literal("title-ident"),
  durationFrames: z.number().int().min(1).max(900),
  fps: z.union([z.literal(24), z.literal(25), z.literal(30)]),
  placement: z.enum(["open", "close"]),
  props: z.object({ markId: localIdSchema, line: z.string().min(1).max(80).optional(), background: nonEmptyStringSchema }).strict(),
  music: z.object({ canonKey: nonEmptyStringSchema }).strict().optional(),
}).strict();

export type Ident = z.infer<typeof identSchema>;
export function validateIdent(value: unknown): StudioValidationResult<Ident> {
  return validateWithZod(identSchema, value);
}
