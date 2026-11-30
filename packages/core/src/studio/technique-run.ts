import { z } from "zod";
import { artifactIdSchema, digestSchema, positiveIntegerSchema, providerIdSchema, recordIdSchema, timestampSchema } from "./common.ts";
import { studioGuaranteeIdSchema } from "./guarantees.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_TECHNIQUE_RUN_SCHEMA_SHA256 = "ef5e8f9e58799e0614461cee7674a50342552abcff415c9389382310de00f5a9";
export const STUDIO_TECHNIQUE_RUN_FORMAT = "studio-technique-run-v1";
const text = z.string().min(1);
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
const from = z.union([z.object({ kind: z.enum(["stage", "contract", "note"]) }).strict(), z.object({ kind: z.literal("agent"), role: text, reason: text.refine((v) => [...v].length <= 300, "at most 300 characters") }).strict()]);
const measurement = z.object({ guarantee: studioGuaranteeIdSchema, tool: id.optional(), command: id.optional(), argv: z.array(text).optional(), values: z.record(z.string(), z.unknown()).optional(), status: z.enum(["passed", "failed", "pending"]) }).strict().superRefine((value, ctx) => {
  const fields = ["tool", "command", "argv", "values"] as const;
  if (fields.some((field) => value[field] !== undefined)) {
    for (const field of fields) if (value[field] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "command measurement fields must be present together" });
  }
});
export const studioTechniqueRunSchema = z.object({
  schemaVersion: z.literal(1), runId: recordIdSchema, techniqueId: id, registryDigest: digestSchema, implementationDigest: digestSchema.optional(),
  requirements: z.array(z.object({ guarantee: studioGuaranteeIdSchema, from }).strict()),
  tools: z.array(z.object({ id, version: text, argv: z.array(text), reportedRuntime: z.object({ interpreter: text, python: text, cv2: text }).strict().optional() }).strict()),
  models: z.array(z.object({ provider: providerIdSchema, model: text, operationId: recordIdSchema }).strict()),
  measurements: z.array(measurement),
  outputs: z.array(z.object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema }).strict()),
  startedAt: timestampSchema, finishedAt: timestampSchema,
}).strict();
export type StudioTechniqueRun = z.infer<typeof studioTechniqueRunSchema>;
export function validateStudioTechniqueRun(value: unknown): StudioValidationResult<StudioTechniqueRun> { return validateWithZod(studioTechniqueRunSchema, value); }
