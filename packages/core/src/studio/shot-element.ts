import { z } from "zod";
import { artifactTypeSchema, creativeStationSchema, modelCapabilitySchema, operationClassSchema } from "./common.ts";
import { studioGuaranteeCheckedBySchema } from "./guarantees.ts";
import { studioTechniqueAskKindSchema } from "./technique.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_SHOT_ELEMENT_SCHEMA_SHA256 = "a8ed7c2ace971dd9412ce6b7b80784c1a106115eedb065750ab59e367e29c45f";
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const text = z.string().min(1);
const pointer = z.string().regex(/^\//);
const unique = (values: readonly string[]) => new Set(values).size === values.length;
const data = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("params"), schema: z.string().regex(/^contracts\/studio\/shot-element-params\/[a-z][a-z0-9-]*\.schema\.json$/) }).strict(),
  z.object({ kind: z.literal("contract"), pointers: z.array(pointer).min(1) }).strict(),
]);
const checkedBy = z.union([studioGuaranteeCheckedBySchema, z.object({ kind: z.literal("person"), stage: creativeStationSchema }).strict()]);
export const studioShotElementSchema = z.object({
  schemaVersion: z.literal(1), id, name: text.refine((name) => [...name].length <= 32, "must be at most 32 characters"), sentence: text, fixed: z.boolean(),
  form: z.enum(["plan", "made", "modifier"]), modifies: id.nullable(),
  phase: z.object({ stage: creativeStationSchema, rank: z.number().int().nonnegative().safe() }).strict(),
  data,
  binds: z.array(z.object({ reader: z.enum(["board-study", "shot-still", "key-still", "take", "titles", "sound-edit"]), fields: z.array(z.union([pointer, z.literal("*")])).min(1) }).strict()),
  makes: z.object({ artifactType: artifactTypeSchema, idPattern: text }).strict().nullable(),
  ask: studioTechniqueAskKindSchema.nullable(),
  work: z.array(z.object({ stage: creativeStationSchema, operationClass: operationClassSchema.nullable(), quantity: z.enum(["one", "shot-seconds"]), attempts: z.union([z.enum(["still-budget", "video-budget"]), z.number().int().positive().safe()]), tool: id.nullable(), person: z.boolean() }).strict()),
  requires: z.object({
    sources: z.array(z.enum(["generated", "composite", "ui_capture", "source_excerpt"])).refine(unique),
    elements: z.array(id).refine(unique),
    capabilities: z.array(z.object({ operationClass: operationClassSchema, capability: modelCapabilitySchema }).strict()),
    asks: z.array(studioTechniqueAskKindSchema).refine(unique),
  }).strict(),
  checks: z.array(z.object({ id, of: z.enum(["output", "take", "plan"]), checkedBy }).strict()),
  approval: z.object({ rides: z.union([creativeStationSchema, z.literal("intake")]), line: text }).strict(),
  pick: z.object({ when: z.array(text), never: z.array(text) }).strict(),
  licence: z.object({ tools: z.array(z.object({ tool: id, licence: text, source: text }).strict()), models: z.enum(["catalog", "none"]) }).strict(),
  status: z.enum(["built", "blocked", "described"]),
  blockedBy: z.array(z.object({ kind: z.enum(["route", "capability", "licence", "owner_decision", "implementation", "hold"]), ref: text, line: text }).strict()),
}).strict();

export type StudioShotElement = z.infer<typeof studioShotElementSchema>;
export function validateStudioShotElement(value: unknown): StudioValidationResult<StudioShotElement> {
  return validateWithZod(studioShotElementSchema, value);
}
