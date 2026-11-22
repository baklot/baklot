import { z } from "zod";
import { digestSchema, nonNegativeIntegerSchema, positiveIntegerSchema, recordIdSchema } from "./common.ts";
import type { StudioToolCommand } from "./tool-command.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_RENDER_JOB_SCHEMA_SHA256 = "15251bcced5767a459a4f4180a8490243bd3df20142c47ca6fa1f2fd4e8be91d";
const text = z.string().min(1);
const id = z.string().regex(/^[a-z][a-z0-9-]*$/);
/** Caller-supplied file parameters are names, never options or paths. */
export function isSafeStudioToolFileName(value: string): boolean {
  return value !== "" && value !== "." && value !== ".." && !value.startsWith("-") && !/[\/\\\u0000-\u001f\u007f-\u009f]/.test(value);
}
export const studioRenderInputSchema = z.object({ name: text, digest: digestSchema, bytes: z.number().int().min(1).max(536870912), mediaType: z.enum(["model/gltf-binary","image/png","image/jpeg","image/webp","image/svg+xml","video/mp4","audio/mp4","audio/wav","audio/x-wav","audio/mpeg","audio/flac","audio/x-flac"]) }).strict();
const output = z.object({ name: text, digest: digestSchema, bytes: positiveIntegerSchema, mediaType: text }).strict();
export const studioRenderJobSchema = z.object({ schemaVersion: z.literal(1), jobId: recordIdSchema, command: z.string().regex(/^[a-z][a-z0-9-]*\/[a-z][a-z0-9-]*$/), params: z.record(z.string(), z.union([z.string(), z.number()])), inputs: z.array(studioRenderInputSchema).max(16), deadlineMs: z.number().int().min(1).max(600000) }).strict().superRefine((job, ctx) => {
  if (job.inputs.reduce((sum, input) => sum + input.bytes, 0) > 1073741824) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["inputs"], message: "inputs exceed 1 GiB" });
});
export const studioRenderOutcomeSchema = z.object({ schemaVersion: z.literal(1), jobId: recordIdSchema, status: z.enum(["ok", "refused", "failed"]), reason: text.nullable(), outputs: z.array(output), values: z.record(z.string(), z.unknown()), tool: z.object({ id, version: text }).strict(), argv: z.array(text), wallMs: nonNegativeIntegerSchema }).strict();
export type StudioRenderInput = z.infer<typeof studioRenderInputSchema>;
export type StudioRenderJob = z.infer<typeof studioRenderJobSchema>;
export type StudioRenderOutcome = z.infer<typeof studioRenderOutcomeSchema>;
export function validateStudioRenderJob(value: unknown, commands: readonly StudioToolCommand[]): StudioValidationResult<StudioRenderJob> {
  const result = validateWithZod(studioRenderJobSchema, value);
  if (!result.valid) return result;
  const command = commands.find((c) => c.tool + "/" + c.id === result.value.command);
  if (!command) return { valid: false, failures: [{ field: "command", reason: "unknown command" }] };
  const failures: { field: string; reason: string }[] = [];
  const params = result.value.params;
  for (const name of Object.keys(params)) if (!Object.hasOwn(command.params, name)) failures.push({ field: "params." + name, reason: "undeclared parameter" });
  for (const [name, rule] of Object.entries(command.params)) {
    const v = params[name];
    const field = "params." + name;
    if (!Object.hasOwn(params, name)) { failures.push({ field, reason: "missing parameter" }); continue; }
    if (rule.kind === "number" ? typeof v !== "number" : typeof v !== "string") { failures.push({ field, reason: "wrong parameter type" }); continue; }
    if (typeof v === "string" && (rule.kind === "input" || rule.kind === "output") && !isSafeStudioToolFileName(v)) { failures.push({ field, reason: "must be a safe file name" }); continue; }
    if (typeof v === "number" && (!Number.isFinite(v) || (rule.min !== null && v < rule.min) || (rule.max !== null && v > rule.max))) failures.push({ field, reason: "outside parameter bounds" });
    if (typeof v === "string" && rule.pattern !== null) {
      try { if (!new RegExp(rule.pattern).test(v)) failures.push({ field, reason: "does not match parameter pattern" }); }
      catch { failures.push({ field, reason: "invalid parameter pattern" }); }
    }
  }
  return failures.length ? { valid: false, failures } : result;
}
export function validateStudioRenderOutcome(value: unknown): StudioValidationResult<StudioRenderOutcome> { return validateWithZod(studioRenderOutcomeSchema, value); }
