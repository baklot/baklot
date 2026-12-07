import { z } from "zod";
import { digestSchema } from "../../../../../../core/src/studio/common.ts";

/**
 * The wire format of a studio measure request and its answer, shared by the process that sends it and the inspection
 * worker that reads it. The request is framed in one stream: a four byte big-endian length, that many bytes of JSON (a
 * MeasureEnvelope), then each file's bytes in the envelope's order, each exactly its declared length. The worker answers
 * with one JSON document (a MeasureOutcome). Neither side trusts the other's shape: both parse with these schemas.
 */

export const MEASURE_FORMAT = "studio-measure-v1";
export const MEASURE_MAX_ENVELOPE_BYTES = 1024 * 1024;
export const MEASURE_MAX_FILES = 128;
export const MEASURE_MAX_FILE_BYTES = 2 * 1024 * 1024 * 1024;
/** The most one request carries in all: what the decoder already accepts as one source, so many files cannot exceed the one-file memory bound. */
export const MEASURE_MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;

/** The media types a measure request may carry, and the extension the worker gives each file. */
export const MEASURE_MEDIA_TYPES: Readonly<Record<string, string>> = {
 "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "video/mp4": "mp4", "audio/mp4": "m4a",
 "audio/wav": "wav", "audio/x-wav": "wav", "audio/mpeg": "mp3", "audio/flac": "flac", "audio/x-flac": "flac",
 "application/json": "json", "application/zip": "zip", "text/vtt": "vtt",
};

/** One file of a request: what it is for, what it must hash to, how many bytes, and its words on the Details line. */
export const measureFileSchema = z.object({
 role: z.string().regex(/^[a-z][a-z0-9_:-]{0,63}$/),
 digest: digestSchema,
 bytes: z.number().int().min(1).max(MEASURE_MAX_FILE_BYTES),
 mediaType: z.string().refine((value) => Object.hasOwn(MEASURE_MEDIA_TYPES, value), "is not a measurable media type"),
 label: z.string().min(1).max(500),
}).strict();

export const measureEnvelopeSchema = z.object({
 format: z.literal(MEASURE_FORMAT),
 operation: z.string().regex(/^[a-z][a-z0-9_]*$/),
 files: z.array(measureFileSchema).min(1).max(MEASURE_MAX_FILES),
 /** The documents the expectation was read from, by artifact and revision, shown behind Details. */
 documents: z.array(z.string().max(500)),
 /** The expectation: untrusted JSON that each operation validates before it uses a field. */
 input: z.unknown().refine((value) => value !== undefined, "is required"),
 /** The check ids to run, in report order. */
 checks: z.array(z.string().regex(/^[a-z][a-z0-9_-]*$/)),
}).strict().superRefine((envelope, ctx) => {
 if (new Set(envelope.files.map((file) => file.role)).size !== envelope.files.length) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["files"], message: "roles are unique" });
 }
 if (envelope.files.reduce((total, file) => total + file.bytes, 0) > MEASURE_MAX_TOTAL_BYTES) {
  ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["files"], message: `the files together exceed ${MEASURE_MAX_TOTAL_BYTES} bytes` });
 }
});

/** What a tool check measured. The worker runs no model, so a worker answer never carries a read. */
const measuredSchema = z.object({
 command: z.array(z.string()),
 input: z.array(z.string()),
 sha256: digestSchema,
 values: z.record(z.string(), z.union([z.string(), z.number()])),
 ran: z.string(),
 tool: z.string(),
 toolVersion: z.string(),
 read: z.null(),
}).strict();

const checkSchema = z.object({
 check: z.string().regex(/^[a-z][a-z0-9_-]*$/),
 result: z.enum(["pass", "fail", "held"]),
 reasons: z.array(z.string()),
 measured: measuredSchema,
}).strict();

/**
 * A requested check the subject does not have, answered on purpose: the words of a recording that has no transcript, the bed
 * of a program with no music. It is not a result and decides nothing, but it is an answer: a worker that leaves a requested
 * check out of both lists has not measured it, and the client refuses the whole answer (see unaccountedChecks).
 */
const skippedSchema = z.object({
 check: z.string().regex(/^[a-z][a-z0-9_-]*$/),
 reason: z.string().min(1).max(200),
}).strict();

/** The worker's answer. `measure-unavailable` is a refusal to measure with a reason; a malformed request fails instead. */
export const measureOutcomeSchema = z.discriminatedUnion("kind", [
 z.object({ kind: z.literal("measure"), operation: z.string(), checks: z.array(checkSchema), skipped: z.array(skippedSchema) }).strict(),
 z.object({ kind: z.literal("measure-unavailable"), operation: z.string(), reason: z.string() }).strict(),
]);

/**
 * Why a `measure` answer does not account for exactly the checks that were asked, each once, as a result or a legal skip; null when
 * it does. A gate folds only the rows it is given, so a requested check the answer leaves out passes by silence, and so does one
 * the answer skips unless the request itself makes that skip legal: `legalSkip` says whether it does (see measure-skips.ts).
 */
export function unaccountedChecks(
 asked: readonly string[],
 answer: Pick<Extract<MeasureOutcome, { kind: "measure" }>, "checks" | "skipped">,
 legalSkip: (check: string, reason: string) => boolean,
): string | null {
 for (const item of answer.skipped) if (!legalSkip(item.check, item.reason)) return `${item.check} was skipped as ${item.reason}, which this request does not allow`;
 const wanted = new Set(asked);
 const seen = new Set<string>();
 for (const id of [...answer.checks.map((item) => item.check), ...answer.skipped.map((item) => item.check)]) {
  if (!wanted.has(id)) return `${id} was not asked for`;
  if (seen.has(id)) return `${id} was answered twice`;
  seen.add(id);
 }
 const missing = [...wanted].filter((id) => !seen.has(id));
 return missing.length === 0 ? null : `${missing.join(", ")} ${missing.length === 1 ? "was" : "were"} asked for and not answered`;
}

export type MeasureFile = z.infer<typeof measureFileSchema>;
export type MeasureEnvelope = z.infer<typeof measureEnvelopeSchema>;
export type MeasureOutcome = z.infer<typeof measureOutcomeSchema>;
