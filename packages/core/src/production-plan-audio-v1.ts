import { z } from "zod";
import { artifactIdSchema, digestSchema, localIdSchema, nonEmptyStringSchema, positiveIntegerSchema, prohibitionKindSchema } from "./studio/common.ts";
import { validateWithZod } from "./studio/validation.ts";

export const PRODUCTION_PLAN_AUDIO_V1_SCHEMA_SHA256 = "dbafa66ab44c7bba9da6e8044f7c5895d951abd22a756cd8db200d38caef0551";
const uniqueIds = z.array(localIdSchema).refine((values) => new Set(values).size === values.length, "ids must be unique");
const castMember = z.discriminatedUnion("role", [
  z.object({ id: localIdSchema, name: nonEmptyStringSchema, role: z.literal("narrator"), voiceId: nonEmptyStringSchema }).strict(),
  z.object({ id: localIdSchema, name: nonEmptyStringSchema, role: z.literal("known_person"), personId: localIdSchema }).strict(),
]);
const recording = z.object({
  id: localIdSchema, order: positiveIntegerSchema, segmentId: localIdSchema,
  where: z.string().min(1).refine((value) => [...value].length <= 300, "must be at most 300 characters"),
  speakerIds: uniqueIds.refine((values) => values.length >= 1 && values.length <= 12, "requires one to twelve speakers"),
  lineIds: uniqueIds, targetSamples: positiveIntegerSchema,
}).strict();
export const productionPlanAudioV1Schema = z.object({
  schemaVersion: z.literal(1), medium: z.literal("audio"), title: nonEmptyStringSchema, brief: nonEmptyStringSchema,
  canonVersion: digestSchema, sampleRate: z.number().int().min(8_000).max(192_000),
  durationEnvelope: z.object({ minSamples: positiveIntegerSchema, maxSamples: positiveIntegerSchema }).strict(),
  cast: z.array(castMember).min(1), recordings: z.array(recording).min(1).max(200),
  lines: z.array(z.object({ id: localIdSchema, recordingId: localIdSchema, speakerId: localIdSchema, text: nonEmptyStringSchema }).strict()),
  prohibitions: z.array(z.object({ kind: prohibitionKindSchema, scope: z.literal("production"), detail: nonEmptyStringSchema }).strict()),
  contractDocuments: z.array(z.object({ artifactId: artifactIdSchema, digest: digestSchema }).strict()),
  deliverables: z.array(z.object({ id: artifactIdSchema, output: z.object({ kind: z.literal("sound"), mixTarget: nonEmptyStringSchema }).strict() }).strict()),
}).strict().superRefine((plan, ctx) => {
  if (plan.durationEnvelope.minSamples > plan.durationEnvelope.maxSamples) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["durationEnvelope", "maxSamples"], message: "must not be below minSamples" });
  const ids = new Set<string>();
  const orders = new Set<number>();
  plan.recordings.forEach((item, index) => {
    if (ids.has(item.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["recordings", index, "id"], message: "recording id is duplicated" });
    if (orders.has(item.order)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["recordings", index, "order"], message: "recording order is duplicated" });
    ids.add(item.id); orders.add(item.order);
  });
  plan.contractDocuments.forEach((item, index) => {
    if (index > 0 && plan.contractDocuments[index - 1]!.artifactId >= item.artifactId) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["contractDocuments", index, "artifactId"], message: "must be unique and sorted" });
  });
});
export type ProductionPlanAudioV1 = z.infer<typeof productionPlanAudioV1Schema>;
export function validateProductionPlanAudioV1(value: unknown): { valid: boolean; failures: { field: string; reason: string }[]; plan?: ProductionPlanAudioV1 } {
  const result = validateWithZod(productionPlanAudioV1Schema, value);
  return result.valid ? { valid: true, failures: [], plan: result.value } : result;
}
export function parseProductionPlanAudioV1(value: unknown): ProductionPlanAudioV1 {
  return productionPlanAudioV1Schema.parse(value);
}
