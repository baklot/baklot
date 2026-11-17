import { createHash } from "node:crypto";
import { z } from "zod";
import { isStudioReviewText } from "./review-anchor.ts";
import { artifactIdSchema, creativeStationSchema, digestSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/review-media.schema.json. */
export const STUDIO_REVIEW_MEDIA_SCHEMA_SHA256 = "714b1cf3346c97fc8f50d5f511bd1e4d9cb49e0606e96ea2a81278e9d7f536cc";

const text = z.string().refine(isStudioReviewText, "must be 1 to 500 characters");
const key = z.enum(["DEFAULT_MEDIA", "AS_CUT", "GRADED"]);
const rate = z.number().int().min(1).max(120);
const size = z.number().int().min(1).max(1536);
const person = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const program = z.object({ key, digest: digestSchema, mediaType: text }).strict();
const itemSource = z.object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema, start: nonNegativeIntegerSchema, duration: positiveIntegerSchema }).strict();
const item = z.object({ id: text, label: text, description: text.nullable(), start: nonNegativeIntegerSchema, duration: positiveIntegerSchema, source: itemSource.nullable() }).strict();
const track = z.object({ id: text, kind: z.enum(["Video", "Audio"]), label: text, items: z.array(item) }).strict();
const marker = z.object({ kind: z.enum(["line", "caption"]), id: text, label: text, text, start: nonNegativeIntegerSchema, duration: positiveIntegerSchema }).strict();
const join = z.object({ at: nonNegativeIntegerSchema, before: text, after: text, label: text }).strict();

export const reviewSourceSchema = z.object({
  schemaVersion: z.literal(1), productionId: productionIdSchema, stageId: creativeStationSchema,
  version: positiveIntegerSchema, label: text, title: text, rate: rate.nullable(), frames: positiveIntegerSchema.nullable(),
  programs: z.array(program).min(1).max(2), tracks: z.array(track).max(16), markers: z.array(marker).max(2000), joins: z.array(join).max(200).nullable(),
}).strict().superRefine((source, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  const keys = source.programs.map((p) => p.key);
  if (!(keys.length === 1 && keys[0] === "DEFAULT_MEDIA") && !(keys.length === 2 && keys.includes("AS_CUT") && keys.includes("GRADED"))) issue(["programs"], "choose DEFAULT_MEDIA or both AS_CUT and GRADED");
  if (new Set(source.tracks.map((t) => t.id)).size !== source.tracks.length) issue(["tracks"], "track ids must be unique");
  if (source.tracks.reduce((n, t) => n + t.items.length, 0) > 2000) issue(["tracks"], "at most 2000 items");
  for (const [index, t] of source.tracks.entries()) {
    if (source.frames === null && (t.items.length !== 1 || t.items[0]?.start !== 0)) issue(["tracks", index, "items"], "unknown length requires one item starting at zero");
    const ordered = [...t.items].sort((a, b) => a.start - b.start);
    for (const [i, part] of ordered.entries()) {
      if (source.frames !== null && (part.start >= source.frames || part.duration > source.frames - part.start)) issue(["tracks", index, "items"], "item exceeds the program");
      if (i > 0 && ordered[i - 1]!.duration > part.start - ordered[i - 1]!.start) issue(["tracks", index, "items"], "items overlap");
    }
  }
  if (source.frames !== null) {
    for (const [index, m] of source.markers.entries()) if (m.start >= source.frames || m.duration > source.frames - m.start) issue(["markers", index], "marker exceeds the program");
  }
});

export const reviewMediaRecordSchema = z.object({
  schemaVersion: z.literal(1), id: z.string().regex(/^rm_[a-f0-9]{40}$/), productionId: productionIdSchema,
  stageId: creativeStationSchema, version: positiveIntegerSchema, sourceDigest: digestSchema,
  profile: z.literal("review-h264-v1"), requestedAt: timestampSchema, requestedBy: person.nullable(),
}).strict().superRefine((record, ctx) => {
  const expected = `rm_${createHash("sha256").update(`${record.profile}\n${record.sourceDigest}`).digest("hex").slice(0, 40)}`;
  if (record.id !== expected) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "id does not match profile and source digest" });
});

const file = z.object({ digest: digestSchema, bytes: positiveIntegerSchema }).strict();
const proxy = z.object({ key, digest: digestSchema, mediaType: text, bytes: positiveIntegerSchema, frames: positiveIntegerSchema, width: positiveIntegerSchema.nullable(), height: positiveIntegerSchema.nullable(), audio: z.boolean(), keyframeInterval: positiveIntegerSchema.nullable(), bFrames: z.literal(0), moovFirst: z.boolean() }).strict();
const window = z.object({ at: nonNegativeIntegerSchema, before: text, after: text, label: text, start: nonNegativeIntegerSchema, duration: z.number().int().min(1).max(150), digest: digestSchema, bytes: positiveIntegerSchema }).strict();
const image = { digest: digestSchema, bytes: positiveIntegerSchema, mediaType: z.literal("image/jpeg"), width: size, height: size };
const preview = z.object(image).strict();
const strip = z.object({ ...image, frames: z.array(nonNegativeIntegerSchema).min(1).max(24) }).strict();
export const reviewMediaOutputsSchema = z.object({ rate, frames: positiveIntegerSchema, timeline: file, proxies: z.array(proxy).min(1).max(2), windows: z.array(window).max(200), tool: z.object({ name: z.literal("ffmpeg"), version: text }).strict(), preview: preview.nullable(), strip: strip.nullable() }).strict().superRefine((outputs, ctx) => {
  const samples = outputs.strip?.frames;
  if (!samples) return;
  const intervals = samples.slice(1).map((frame, index) => frame - samples[index]!);
  if (samples.some((frame) => frame >= outputs.frames) || intervals.some((interval) => interval <= 0) || (intervals.length > 1 && Math.max(...intervals) - Math.min(...intervals) > 1)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strip", "frames"], message: "strip frames must be distinct, evenly spaced and within the program" });
  }
});
export const reviewMediaFailureSchema = z.object({ code: z.enum(["source_missing", "source_unreadable", "too_long", "worker_unavailable", "invalid_source"]), detail: text }).strict();
export const reviewMediaStateSchema = z.object({
  schemaVersion: z.literal(1), state: z.enum(["queued", "running", "finished", "failed"]), attempt: nonNegativeIntegerSchema,
  runner: text.nullable(), leaseUntil: timestampSchema.nullable(), updatedAt: timestampSchema,
  outputs: reviewMediaOutputsSchema.nullable(), failure: reviewMediaFailureSchema.nullable(),
}).strict().superRefine((state, ctx) => {
  if ((state.state === "finished") !== (state.outputs !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outputs"], message: "outputs exist exactly when finished" });
  if ((state.state === "failed") !== (state.failure !== null)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["failure"], message: "failure exists exactly when failed" });
});

export type StudioReviewSource = z.infer<typeof reviewSourceSchema>;
export type ReviewMediaRecord = z.infer<typeof reviewMediaRecordSchema>;
export type ReviewMediaState = z.infer<typeof reviewMediaStateSchema>;
export type ReviewMediaOutputs = z.infer<typeof reviewMediaOutputsSchema>;
export type ReviewMediaFailure = z.infer<typeof reviewMediaFailureSchema>;
export function validateReviewSource(value: unknown): StudioValidationResult<StudioReviewSource> { return validateWithZod(reviewSourceSchema, value); }
export function validateReviewMediaRecord(value: unknown): StudioValidationResult<ReviewMediaRecord> { return validateWithZod(reviewMediaRecordSchema, value); }
export function validateReviewMediaState(value: unknown): StudioValidationResult<ReviewMediaState> { return validateWithZod(reviewMediaStateSchema, value); }
export const studioReviewMediaDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/source": validateReviewSource,
  "#/$defs/state": validateReviewMediaState,
  "#/$defs/outputs": (value) => validateWithZod(reviewMediaOutputsSchema, value),
  "#/$defs/failure": (value) => validateWithZod(reviewMediaFailureSchema, value),
};
