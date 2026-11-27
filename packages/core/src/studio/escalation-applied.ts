import { z } from "zod";
import { artifactRefSchema, localIdSchema, modelRefSchema, nonNegativeIntegerSchema, recordIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/escalation-applied.schema.json. */
export const STUDIO_ESCALATION_APPLIED_SCHEMA_SHA256 = "ec187f4d13ac19c5ebbfa02e56a3c0b5928f2e8c235a9a98e725b60cb4d0395c";

const outcomeSchema = z.union([
  z.object({ kind: z.literal("execute_substitution"), substitution: z.enum(["same_family", "alternate_model"]), model: modelRefSchema }).strict(),
  z.object({ kind: z.literal("execute_substitution"), substitution: z.enum(["still_frame", "stock"]) }).strict(),
  z.object({ kind: z.literal("amend_contract") }).strict(),
  z.object({ kind: z.literal("stop_shot") }).strict(),
]);

export const studioEscalationAppliedSchema = z.object({
  schemaVersion: z.literal(1),
  format: z.literal("studio-escalation-applied-v1"),
  decisionId: recordIdSchema,
  shotId: localIdSchema,
  outcome: outcomeSchema,
  context: z.enum(["still", "take"]),
  afterAttempt: nonNegativeIntegerSchema,
  routing: artifactRefSchema.optional(),
  ceilingMicros: z.number().int().positive().optional(),
  appliedAt: timestampSchema,
}).strict().superRefine((record, ctx) => {
  const hasModel = record.outcome.kind === "execute_substitution" && "model" in record.outcome;
  if (hasModel !== (record.routing !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["routing"], message: "routing is present exactly when the outcome names a model" });
  }
  if (hasModel !== (record.ceilingMicros !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["ceilingMicros"], message: "ceilingMicros is present exactly when the outcome names a model" });
  }
  if (record.routing !== undefined && record.routing.artifactId !== `routing/shot/${record.shotId}`) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["routing", "artifactId"], message: "routing must belong to this shot" });
  }
});

export type StudioEscalationApplied = z.infer<typeof studioEscalationAppliedSchema>;
export function validateStudioEscalationApplied(value: unknown): StudioValidationResult<StudioEscalationApplied> {
  return validateWithZod(studioEscalationAppliedSchema, value);
}
