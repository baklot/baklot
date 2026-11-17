import { z } from "zod";
import { localIdSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const RECORDING_PLAN_SCHEMA_SHA256 = "58cff5c4c18e3997fa031b6ab0efd330351239044ac09002363875715d422fa8";
const ids = z.array(localIdSchema).refine((values) => new Set(values).size === values.length, "ids must be unique");
const where = z.string().min(1).refine((value) => [...value].length <= 300, "must be at most 300 characters");
export const recordingPlanSchema = z.object({
  schemaVersion: z.literal(1),
  recordings: z.array(z.object({
    id: localIdSchema, order: positiveIntegerSchema, segmentId: localIdSchema, where,
    speakerIds: ids.refine((values) => values.length >= 1 && values.length <= 12, "requires one to twelve speakers"),
    lineIds: ids, targetSeconds: z.number().finite().gt(0).max(14_400),
  }).strict()).min(1).max(200),
}).strict().superRefine((value, ctx) => {
  const idsSeen = new Set<string>();
  const ordersSeen = new Set<number>();
  value.recordings.forEach((recording, index) => {
    if (idsSeen.has(recording.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["recordings", index, "id"], message: "recording id is duplicated" });
    if (ordersSeen.has(recording.order)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["recordings", index, "order"], message: "recording order is duplicated" });
    idsSeen.add(recording.id);
    ordersSeen.add(recording.order);
  });
});
export type RecordingPlan = z.infer<typeof recordingPlanSchema>;
export function validateRecordingPlan(value: unknown): StudioValidationResult<RecordingPlan> {
  return validateWithZod(recordingPlanSchema, value);
}
