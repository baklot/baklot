import { createHash } from "node:crypto";
import { z } from "zod";
import { artifactIdSchema, creativeStationSchema, digestSchema, nonEmptyStringSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { studioProgramOutcomeSchema } from "./program-render.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_EDITORIAL_RENDER_SCHEMA_SHA256 = "344ee5764dccfec985fe7fcd52f32d1527b5b855c1597bd64f8c0efa7011eb94";
const renderId = z.string().regex(/^render_[0-9a-f]{32}$/);
const nonnegative = z.number().int().min(0);
const positive = z.number().int().min(1);
const artifactRef = z.object({ artifactId: artifactIdSchema, revision: positive, digest: digestSchema }).strict();
const kind = z.enum(["probe", "pauses", "cut", "reel", "graded", "mix", "titled", "finished"]);
const profile = z.enum(["probe-v1", "cut-v1", "mix-v1", "finished-v1"]);
/** The work epoch a render was requested under: the id of the hold in force, or null before any hold. */
const workEpoch = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/).nullable();

/** Identity version 2 separates subjects while the plan digest continues to identify reusable output. */
export function studioEditorialRenderId(kind: string, planDigest: string, subject: { readonly stageId: string; readonly version: number | null; readonly candidateId: string | null }): string {
  return `render_${createHash("sha256").update(JSON.stringify([kind, planDigest, [subject.stageId, subject.version, subject.candidateId]])).digest("hex").slice(0, 32)}`;
}

function legacyRenderId(kind: string, planDigest: string): string {
  return `render_${createHash("sha256").update(JSON.stringify([kind, planDigest])).digest("hex").slice(0, 32)}`;
}

export const studioEditorialRenderSchema = z.object({
  format: z.literal("studio-editorial-render-v1"), schemaVersion: z.literal(1), renderId,
  productionId: productionIdSchema, kind, profile, planDigest: digestSchema, identityVersion: z.literal(2).optional(),
  subject: z.object({ stageId: creativeStationSchema, version: positive.nullable(), candidateId: nonEmptyStringSchema.nullable() }).strict(),
  inputs: z.array(artifactRef),
  writes: z.object({ artifactId: z.enum(["cut-proxy", "program-mix", "finished-cut"]), inputs: z.array(artifactRef), inputDigest: digestSchema }).strict().nullable(),
  state: z.enum(["queued", "running", "finished", "failed"]), attempt: nonnegative,
  lease: z.object({ runner: nonEmptyStringSchema, untilMs: nonnegative }).strict().nullable(),
  outcome: studioProgramOutcomeSchema.nullable(), timeline: z.object({ digest: digestSchema }).strict().nullable(),
  failure: z.object({ code: z.enum(["invalid_plan", "input_mismatch", "too_large", "short_source", "unsupported_join", "render_failed", "timeout", "worker_unavailable", "source_missing"]), detail: z.string().max(500) }).strict().nullable(),
  worker: z.object({ service: z.literal("studio-assembly"), vcpu: z.literal(8), memoryGib: z.literal(16) }).strict(),
  workEpoch,
  createdAt: timestampSchema, updatedAt: timestampSchema,
}).strict().superRefine((record, ctx) => {
  const expected = record.identityVersion === 2 ? studioEditorialRenderId(record.kind, record.planDigest, record.subject) : legacyRenderId(record.kind, record.planDigest);
  if (record.renderId !== expected) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["renderId"], message: "does not match the render identity" });
  }
});
export const studioEditorialRenderIndexSchema = z.object({
  format: z.literal("studio-editorial-render-index-v1"), schemaVersion: z.literal(1),
  bySubject: z.record(z.string().regex(/^[a-z][a-z0-9-]*\/[A-Za-z0-9_-]+$/), renderId), byPlan: z.record(digestSchema, renderId).optional(), open: z.array(renderId),
}).strict();
export const studioEditorialMediaFactsSchema = z.object({
  format: z.literal("studio-media-facts-v1"), schemaVersion: z.literal(1), digest: digestSchema, mediaType: nonEmptyStringSchema,
  frames: nonnegative.nullable(), rate: z.number().min(0).nullable(), durationSeconds: z.number().min(0),
  width: positive.nullable(), height: positive.nullable(), audio: z.boolean(),
  silences: z.array(z.object({ start: z.number().min(0), end: z.number().min(0) }).strict()).nullable(),
  renderId, probedAt: timestampSchema,
  tool: z.object({ name: nonEmptyStringSchema, version: nonEmptyStringSchema }).strict(),
}).strict();
export const studioEditorialRecordSchema = z.union([studioEditorialRenderSchema, studioEditorialRenderIndexSchema, studioEditorialMediaFactsSchema]);
export type StudioEditorialRender = z.infer<typeof studioEditorialRenderSchema>;
export type StudioEditorialRenderIndex = z.infer<typeof studioEditorialRenderIndexSchema>;
export type StudioEditorialMediaFacts = z.infer<typeof studioEditorialMediaFactsSchema>;
export type StudioEditorialRecord = z.infer<typeof studioEditorialRecordSchema>;
export function validateStudioEditorialRender(value: unknown): StudioValidationResult<StudioEditorialRender> { return validateWithZod(studioEditorialRenderSchema, value); }
export function validateStudioEditorialRenderIndex(value: unknown): StudioValidationResult<StudioEditorialRenderIndex> { return validateWithZod(studioEditorialRenderIndexSchema, value); }
export function validateStudioEditorialMediaFacts(value: unknown): StudioValidationResult<StudioEditorialMediaFacts> { return validateWithZod(studioEditorialMediaFactsSchema, value); }
export function validateStudioEditorialRecord(value: unknown): StudioValidationResult<StudioEditorialRecord> { return validateWithZod(studioEditorialRecordSchema, value); }
export const studioEditorialRenderDefValidators = {
  "#/$defs/render": validateStudioEditorialRender,
  "#/$defs/index": validateStudioEditorialRenderIndex,
  "#/$defs/mediaFacts": validateStudioEditorialMediaFacts,
} as const;
