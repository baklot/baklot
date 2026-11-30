import { z } from "zod";
import { creativeStationSchema, operationClassSchema } from "./common.ts";
import { studioGuaranteeCheckedBySchema, studioGuaranteeIdSchema } from "./guarantees.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_TECHNIQUE_SCHEMA_SHA256 = "5b3136d6cb6d6f7cd71803d8c57b599894547f40cb627921e355706824c901cc";
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const text = z.string().min(1);
export const studioTechniqueAskKindSchema = z.enum(["mechanical-change", "turntable", "mark-place", "shot-from-still", "loop", "speak-line", "intro-compose", "time-cut-to-narration", "grade-with-a-filter", "fit-music-to-picture"]);
const step = z.object({ does: text, tool: id.nullable(), command: id.nullable(), operationClass: operationClassSchema.nullable(), person: z.boolean() }).strict();
export const studioTechniqueSchema = z.object({
  schemaVersion: z.literal(1), id, name: text, sentence: text, kind: z.enum(["tools_only", "with_model"]),
  steps: z.array(step).min(1), guarantees: z.array(z.object({ id: studioGuaranteeIdSchema, checkedBy: studioGuaranteeCheckedBySchema }).strict()),
  inputs: z.array(text), stages: z.array(z.union([creativeStationSchema, z.literal("shared-library")])).refine((v) => new Set(v).size === v.length, "must be unique"),
  neverFor: z.array(text), owner: z.enum(["l-agents", "l-prod", "l-edit", "l-auth", "l-assets", "l-ij"]),
  implementation: z.object({ module: text, export: text, asks: z.array(studioTechniqueAskKindSchema).min(1).refine((v) => new Set(v).size === v.length, "must be unique") }).strict().nullable(),
}).strict().superRefine((technique, ctx) => {
  if (technique.kind === "tools_only") for (const [i, part] of technique.steps.entries()) if (part.operationClass !== null) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["steps", i, "operationClass"], message: "a tools-only technique cannot run a model" });
});
export type StudioTechnique = z.infer<typeof studioTechniqueSchema>;
export function validateStudioTechnique(value: unknown): StudioValidationResult<StudioTechnique> { return validateWithZod(studioTechniqueSchema, value); }
