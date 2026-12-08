import { digestBytes } from "../fingerprint.ts";
import { z } from "zod";
import { artifactIdSchema, artifactRefSchema, digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, positiveIntegerSchema, principalSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";
export const DELIVERY_WORK_SCHEMA_SHA256 = "17b678d931adebd6dbe24dd974ecf01c8c3b9e97cd8e44a98fc9329ae2c54db7";
export const DELIVERY_FAILURE_CODES = ["program_missing", "spec_missing", "cannot_upscale", "aspect_differs", "rate_differs", "true_peak", "loudness", "loudness_range", "frames_differ", "format_differs", "worker_unavailable", "source_unreadable", "too_long", "produce_not_locked", "handoff_invalid", "handoff_too_large", "store_failed", "gate_unavailable", "export_too_large", "files_mismatch", "records_missing"] as const;
export type DeliveryFailureCode = typeof DELIVERY_FAILURE_CODES[number];
export type StudioExportState = "none" | "running" | "stale" | "failed" | "finished";
const workId = z.string().regex(/^dw_[0-9a-f]{64}$/);
const kind = z.enum(["masters", "package", "export"]);
export function deliveryWorkId(productionId: string, kind: "masters" | "package" | "export", inputDigest: string, attempt: number, epoch: string | null = null): string {
  return `dw_${digestBytes(JSON.stringify([productionId, kind, inputDigest, attempt, epoch])).slice("sha256:".length)}`;
}
export const deliveryWorkHeadSchema = z.object({ format: z.literal("studio-delivery-work-head-v1"), workIds: z.array(workId).max(2000), latest: z.object({ masters: workId.nullable(), package: workId.nullable(), export: workId.nullable() }).strict() }).strict();
export type DeliveryWorkHead = z.infer<typeof deliveryWorkHeadSchema>;
const count = nonNegativeIntegerSchema;
const reference = z.object({ revision: positiveIntegerSchema, digest: digestSchema }).strict();
const fence = z.object({ history: z.object({ sequence: count, tailDigest: digestSchema.nullable() }).strict(), review: z.object({ sequence: count.nullable() }).strict(), artifacts: z.string() }).strict();
export const deliveryFactsSchema = z.object({ container: nonEmptyStringSchema, videoCodec: nonEmptyStringSchema.nullable(), audioCodec: nonEmptyStringSchema, width: count.nullable(), height: count.nullable(), fps: count.nullable(), frames: count.nullable(), sampleRate: count, channels: count, sampleCount: count.nullable(), integratedLufs: z.number(), loudnessRangeLu: z.number(), truePeakDbfs: z.number() }).strict();
export type DeliveryFacts = z.infer<typeof deliveryFactsSchema>;
const masters = z.object({ kind: z.literal("masters"), masters: z.array(z.object({ deliverableId: nonEmptyStringSchema, master: z.object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema, bytes: count }).strict(), program: artifactRefSchema, specification: artifactRefSchema, facts: deliveryFactsSchema, gainDb: z.number(), files: z.array(z.object({ kind: z.enum(["captions", "transcript", "chapters"]), digest: digestSchema, bytes: count, mediaType: nonEmptyStringSchema, name: nonEmptyStringSchema }).strict()), commands: z.object({ encode: nonEmptyStringSchema, probe: nonEmptyStringSchema, loudness: nonEmptyStringSchema }).strict(), tool: z.object({ name: z.literal("ffmpeg"), version: nonEmptyStringSchema }).strict(), ranAt: timestampSchema }).strict()) }).strict();
const packageOutputs = z.object({ kind: z.literal("package"), produceLock: z.object({ revision: positiveIntegerSchema }).strict().nullable(), manifest: reference, handoff: z.object({ digest: digestSchema, bytes: count, contentDigest: digestSchema, contentBytes: count, name: nonEmptyStringSchema, tracks: count, clips: count, media: count }).strict(), gate: z.object({ actionId: nonEmptyStringSchema, result: z.enum(["pass", "fail", "held"]) }).strict().nullable() }).strict();
const exportOutputs = z.object({ kind: z.literal("export"), number: positiveIntegerSchema, digest: digestSchema, bytes: count, name: nonEmptyStringSchema, fence, counts: z.object({ records: count, revisions: count, files: count, fileBytes: count }).strict(), check: z.object({ files: count, bytes: count, mismatched: z.array(digestSchema), missing: z.array(digestSchema), request: z.object({ expected: count, found: count, missing: z.array(z.string()) }).strict() }).strict() }).strict();
export type MastersOutputs = z.infer<typeof masters>;
export type PackageOutputs = z.infer<typeof packageOutputs>;
export type ExportOutputs = z.infer<typeof exportOutputs>;
export const deliveryWorkSchema = z.object({ schemaVersion: z.literal(1), format: z.literal("studio-delivery-work-v1"), workId, productionId: productionIdSchema, kind, startedBy: z.object({ kind: z.enum(["stage_call", "decision", "version", "request", "again", "resume"]), id: nonEmptyStringSchema, at: timestampSchema, person: principalSchema.nullable() }).strict(), attempt: positiveIntegerSchema, inputDigest: digestSchema, epoch: z.string().nullable().optional(), state: z.enum(["queued", "running", "finished", "failed", "superseded"]), launchAccepted: z.boolean().optional(), lease: z.object({ owner: z.literal("studio-delivery"), claimId: nonEmptyStringSchema, until: timestampSchema }).strict().nullable(), runner: nonEmptyStringSchema.nullable(), outputs: z.discriminatedUnion("kind", [masters, packageOutputs, exportOutputs]).nullable(), failure: z.object({ code: z.enum(DELIVERY_FAILURE_CODES), detail: z.string().min(1).max(500), deliverableId: nonEmptyStringSchema.nullable() }).strict().nullable(), queuedAt: timestampSchema, updatedAt: timestampSchema, finishedAt: timestampSchema.nullable() }).strict().superRefine((record, ctx) => {
 if (record.outputs && record.outputs.kind !== record.kind) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outputs"], message: "outputs kind must match work kind" });
 if (record.state === "finished" && (!record.outputs || record.failure)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outputs"], message: "finished work needs outputs and no failure" });
 if (record.state === "failed" && !record.failure) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure"], message: "failed work needs a failure" });
});
export type DeliveryWork = z.infer<typeof deliveryWorkSchema>;
export function validateDeliveryWork(value: unknown): StudioValidationResult<DeliveryWork> { return validateWithZod(deliveryWorkSchema, value); }
