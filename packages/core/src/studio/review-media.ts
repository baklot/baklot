import { createHash } from "node:crypto";
import { z } from "zod";
import { isStudioReviewText } from "./review-anchor.ts";
import { artifactIdSchema, creativeStationSchema, digestSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/review-media.schema.json. */
export const STUDIO_REVIEW_MEDIA_SCHEMA_SHA256 = "decac9c92592addfb036569a51c121e50a7b6d4c3af042025173b777c89dfec2";

export const REVIEW_MAX_ITEM_CLIPS = 240;
export const REVIEW_MAX_STAGED_FILES = 6 + 200 + 3 * REVIEW_MAX_ITEM_CLIPS;
export const REVIEW_WHOLE_AUDIO_MAX_BYTES = 2 * 1024 * 1024;
export const REVIEW_SOUND_MAX_BYTES = 64 * 1024 * 1024;
export const REVIEW_ITEMS_MAX_BYTES = 4 * 1024 * 1024;
export const REVIEW_OUTPUTS_MAX_BYTES = 4 * 1024 * 1024;
export const REVIEW_FILES_MAX_BYTES = 1024 * 1024;
export const REVIEW_MEDIA_PERMANENT_CODES = ["too_long", "invalid_source", "source_unreadable"] as const;
export type StudioReviewPermanentCode = typeof REVIEW_MEDIA_PERMANENT_CODES[number];
export function isStudioReviewPermanentCode(code: string): code is StudioReviewPermanentCode {
  return (REVIEW_MEDIA_PERMANENT_CODES as readonly string[]).includes(code);
}

const profileSchema = z.enum(["review-h264-v1", "review-h264-v2"]);
export type StudioReviewProfile = z.infer<typeof profileSchema>;
export function studioReviewMediaId(profile: StudioReviewProfile, sourceDigest: string): string {
  profileSchema.parse(profile);
  digestSchema.parse(sourceDigest);
  return `rm_${createHash("sha256").update(`${profile}\n${sourceDigest}`).digest("hex").slice(0, 40)}`;
}

const text = z.string().refine(isStudioReviewText, "must be 1 to 500 characters");
const key = z.enum(["DEFAULT_MEDIA", "AS_CUT", "GRADED", "AUDIO"]);
const rate = z.number().int().min(1).max(120);
const size = z.number().int().min(1).max(1536);
const person = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const program = z.union([
  z.object({ key, digest: digestSchema, mediaType: text }).strict(),
  z.object({
    key: z.literal("DEFAULT_MEDIA"), mediaType: z.literal("audio/mp4"),
    parts: z.array(z.object({
      digest: digestSchema,
      mediaType: z.enum(["audio/mp4", "audio/mpeg", "audio/wav", "audio/x-wav", "audio/flac", "audio/x-flac"]),
    }).strict()).min(2).max(500),
  }).strict(),
]);
/** Identity of the ordered source files, independent of their transport and of the encoded copy. */
export function studioReviewPartsDigest(parts: readonly { readonly digest: string; readonly mediaType: string }[]): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(parts.map(({ digest, mediaType }) => [digest, mediaType]))).digest("hex")}`;
}
const itemSource = z.object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema, start: nonNegativeIntegerSchema, duration: positiveIntegerSchema }).strict();
const item = z.object({ id: text, label: text, description: text.nullable(), start: nonNegativeIntegerSchema, duration: positiveIntegerSchema, source: itemSource.nullable() }).strict();
const track = z.object({ id: text, kind: z.enum(["Video", "Audio"]), label: text, items: z.array(item) }).strict();
const marker = z.object({ kind: z.enum(["line", "caption"]), id: text, label: text, text, start: nonNegativeIntegerSchema, duration: positiveIntegerSchema }).strict();
const join = z.object({ at: nonNegativeIntegerSchema, before: text, after: text, label: text }).strict();

export const reviewSourceSchema = z.object({
  schemaVersion: z.literal(1), productionId: productionIdSchema, stageId: creativeStationSchema,
  version: positiveIntegerSchema, label: text, title: text, rate: rate.nullable(), frames: positiveIntegerSchema.nullable(),
  programs: z.array(program).min(1).max(2), tracks: z.array(track).max(16), markers: z.array(marker).max(2000), joins: z.array(join).max(200).nullable(),
  itemClips: z.literal(true).optional(),
}).strict().superRefine((source, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  const keys = source.programs.map((p) => p.key);
  const primaryAndAudio = keys.length === 2 && keys[0] === "DEFAULT_MEDIA" && keys[1] === "AUDIO"
    && source.programs[0]?.mediaType === "video/mp4" && source.programs[1]?.mediaType === "audio/mp4";
  if (!(keys.length === 1 && keys[0] === "DEFAULT_MEDIA") && !(keys.length === 2 && keys.includes("AS_CUT") && keys.includes("GRADED")) && !primaryAndAudio) issue(["programs"], "choose DEFAULT_MEDIA alone, DEFAULT_MEDIA with AUDIO, or both AS_CUT and GRADED");
  if (new Set(source.tracks.map((t) => t.id)).size !== source.tracks.length) issue(["tracks"], "track ids must be unique");
  if (source.tracks.reduce((n, t) => n + t.items.length, 0) > 2000) issue(["tracks"], "at most 2000 items");
  if (source.itemClips) {
    const pairs = new Set<string>();
    let count = 0;
    for (const t of source.tracks) for (const part of t.items) if (part.source !== null) {
      count++;
      const pair = JSON.stringify([t.id, part.id]);
      if (pairs.has(pair)) issue(["tracks"], "sourced item identities must be unique within each track");
      pairs.add(pair);
    }
    if (count < 1 || count > REVIEW_MAX_ITEM_CLIPS) issue(["tracks"], "item clips require 1 to 240 sourced items");
  }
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
  profile: profileSchema, requestedAt: timestampSchema, requestedBy: person.nullable(),
}).strict().superRefine((record, ctx) => {
  if (!digestSchema.safeParse(record.sourceDigest).success) return;
  const expected = studioReviewMediaId(record.profile, record.sourceDigest);
  if (record.id !== expected) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["id"], message: "id does not match profile and source digest" });
});

const file = z.object({ digest: digestSchema, bytes: positiveIntegerSchema }).strict();
const proxy = z.object({ key, digest: digestSchema, mediaType: text, bytes: positiveIntegerSchema, frames: positiveIntegerSchema, width: positiveIntegerSchema.nullable(), height: positiveIntegerSchema.nullable(), audio: z.boolean(), keyframeInterval: positiveIntegerSchema.nullable(), bFrames: z.literal(0), moovFirst: z.boolean() }).strict();
const windowFields = { at: nonNegativeIntegerSchema, start: nonNegativeIntegerSchema, duration: z.number().int().min(1).max(150), digest: digestSchema, bytes: positiveIntegerSchema };
const window = z.union([
  z.object({ ...windowFields, before: text, after: text, label: text }).strict(),
  z.object(windowFields).strict(),
]);
const image = { digest: digestSchema, bytes: positiveIntegerSchema, mediaType: z.literal("image/jpeg"), width: size, height: size };
const preview = z.object(image).strict();
const strip = z.object({ ...image, frames: z.array(nonNegativeIntegerSchema).min(1).max(24) }).strict();
function reviewMediaValueRefSchema<const Kind extends "review-media-items" | "review-media-outputs" | "review-media-files">(kind: Kind, maxBytes: number) {
  return z.object({
    format: z.literal("json-pages-v1"), kind: z.literal(kind), digest: digestSchema,
    bytes: positiveIntegerSchema.max(maxBytes), pageCount: positiveIntegerSchema,
  }).strict().superRefine((ref, ctx) => {
    if (ref.pageCount !== Math.ceil(ref.bytes / 65_536)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["pageCount"], message: "page count must match the byte length" });
  });
}
export const reviewMediaItemsRefSchema = reviewMediaValueRefSchema("review-media-items", REVIEW_ITEMS_MAX_BYTES);
export const reviewMediaOutputsRefSchema = reviewMediaValueRefSchema("review-media-outputs", REVIEW_OUTPUTS_MAX_BYTES);
export const reviewMediaFilesRefSchema = reviewMediaValueRefSchema("review-media-files", REVIEW_FILES_MAX_BYTES);
const itemRef = reviewMediaItemsRefSchema;

function stripFramesValid(samples: readonly number[], frames: number): boolean {
  const intervals = samples.slice(1).map((frame, index) => frame - samples[index]!);
  return !samples.some((frame) => frame >= frames) && !intervals.some((interval) => interval <= 0)
    && (intervals.length <= 1 || Math.max(...intervals) - Math.min(...intervals) <= 1);
}

export const reviewMediaItemSchema = z.object({
  track: text, id: text,
  source: z.object({ artifactId: artifactIdSchema, revision: positiveIntegerSchema, digest: digestSchema }).strict(),
  digest: digestSchema, bytes: positiveIntegerSchema.max(2 * 1024 * 1024 * 1024),
  mediaType: z.enum(["video/mp4", "audio/mp4"]), frames: positiveIntegerSchema.max(216_000), rate,
  preview: preview.nullable(), strip: strip.nullable(),
}).strict().superRefine((entry, ctx) => {
  if (entry.mediaType === "audio/mp4" && (entry.preview !== null || entry.strip !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["preview"], message: "audio items cannot have picture previews or strips" });
  }
  if (entry.strip && !stripFramesValid(entry.strip.frames, entry.frames)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strip", "frames"], message: "strip frames must be distinct, evenly spaced and within the item" });
  }
});
export const reviewMediaItemsSchema = z.array(reviewMediaItemSchema).min(1).max(REVIEW_MAX_ITEM_CLIPS).superRefine((entries, ctx) => {
  const pairs = new Set<string>();
  for (const [index, entry] of entries.entries()) {
    const pair = JSON.stringify([entry.track, entry.id]);
    if (pairs.has(pair)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "item identities must be unique within each track" });
    pairs.add(pair);
  }
});
export const reviewMediaStagedFilesSchema = z.array(z.object({
  digest: digestSchema, generation: positiveIntegerSchema, bytes: positiveIntegerSchema.max(2 * 1024 * 1024 * 1024), mediaType: text,
}).strict()).min(1).max(REVIEW_MAX_STAGED_FILES).superRefine((files, ctx) => {
  for (let i = 1; i < files.length; i++) if (files[i - 1]!.digest >= files[i]!.digest) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: [i, "digest"], message: "file digests must be strictly increasing" });
  }
});

export const reviewMediaOutputsSchema = z.object({ rate, frames: positiveIntegerSchema, timeline: file, proxies: z.array(proxy).min(1).max(2), windows: z.array(window).max(200), tool: z.object({ name: z.literal("ffmpeg"), version: text }).strict(), preview: preview.nullable(), strip: strip.nullable(), items: itemRef.optional(), sound: z.object({ digest: digestSchema, bytes: positiveIntegerSchema.max(REVIEW_SOUND_MAX_BYTES) }).strict().optional() }).strict().superRefine((outputs, ctx) => {
  const samples = outputs.strip?.frames;
  if (!samples) return;
  if (!stripFramesValid(samples, outputs.frames)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["strip", "frames"], message: "strip frames must be distinct, evenly spaced and within the program" });
  }
});

const soundTarget = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("program"), key }).strict(),
  z.object({ kind: z.literal("item"), track: text, id: text }).strict(),
]);
const soundSource = z.object({ digest: digestSchema, mediaType: z.enum(["video/mp4", "audio/mp4", "audio/mpeg", "audio/wav"]) }).strict();
const word = z.object({
  text: z.string().min(1).max(100), startMs: nonNegativeIntegerSchema, endMs: nonNegativeIntegerSchema,
  probability: z.number().finite().min(0).max(1).nullable(), voiced: z.boolean(),
}).strict();
const speech = z.discriminatedUnion("state", [
  z.object({
    state: z.literal("measured"), tool: z.object({ name: z.literal("whisper.cpp"), version: text }).strict(),
    transcript: file, decodedMs: z.number().finite().positive(), text: z.string().max(2_000_000), words: z.array(word).max(200_000)
  }).strict(),
  z.object({ state: z.literal("skipped") }).strict(),
  z.object({ state: z.literal("unavailable"), code: z.enum(["invalid_source", "source_unreadable", "source_missing", "too_long", "worker_unavailable", "duration_unavailable"]), detail: text }).strict(),
]);
const loudness = z.object({
  integratedLufs: z.number().finite().nullable(), loudnessRangeLu: z.number().finite().nonnegative(), truePeakDbtp: z.number().finite().nullable(),
}).strict();
const soundEntry = z.discriminatedUnion("audio", [
  z.object({ target: soundTarget, source: soundSource, audio: z.literal(false) }).strict(),
  z.object({ target: soundTarget, source: soundSource, audio: z.literal(true), durationUs: positiveIntegerSchema, loudness: loudness.nullable(), speech }).strict(),
]);
export const reviewSoundSchema = z.object({
  format: z.literal("studio-review-sound-v1"), recordId: z.string().regex(/^rm_[a-f0-9]{40}$/),
  entries: z.array(soundEntry).min(1).max(REVIEW_MAX_ITEM_CLIPS + 1),
}).strict().superRefine((sound, ctx) => {
  const pairs = new Set<string>();
  for (const [index, entry] of sound.entries.entries()) {
    if ((index === 0) !== (entry.target.kind === "program")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "target"], message: "the program must be first, followed only by items" });
    }
    if (entry.target.kind === "item") {
      const pair = JSON.stringify([entry.target.track, entry.target.id]);
      if (pairs.has(pair)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "target"], message: "item identities must be unique within each track" });
      pairs.add(pair);
    }
    if (!entry.audio) continue;
    if ((entry.source.mediaType === "video/mp4") !== (entry.loudness === null)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "loudness"], message: "audio programs have loudness; video programs do not" });
    }
    if (entry.speech.state === "skipped" && entry.source.mediaType === "video/mp4") {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "speech"], message: "video sound cannot skip transcription" });
    }
    if (entry.speech.state !== "measured") continue;
    const measured = entry.speech;
    if (measured.decodedMs > entry.durationUs / 1000 + 140) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "speech", "decodedMs"], message: "decoded duration exceeds the measured audio duration" });
    }
    let previousStart = 0, previousEnd = 0;
    for (const [wordIndex, w] of measured.words.entries()) {
      if (w.startMs < previousStart || w.endMs < previousEnd || w.endMs < w.startMs || w.endMs > measured.decodedMs + 10) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "speech", "words", wordIndex], message: "word times must be ordered and within the decoded audio" });
      }
      previousStart = w.startMs;
      previousEnd = w.endMs;
    }
    if (measured.text !== measured.words.map((w) => w.text).join(" ")) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["entries", index, "speech", "text"], message: "text must match the ordered words" });
    }
  }
});

export const studioReviewRenditionSchema = z.discriminatedUnion("role", [
  z.object({ role: z.literal("proxy"), key }).strict(),
  z.object({ role: z.literal("window"), at: nonNegativeIntegerSchema }).strict(),
  z.object({ role: z.literal("preview") }).strict(),
  z.object({ role: z.literal("strip") }).strict(),
  z.object({ role: z.literal("item"), track: text, id: text, index: digestSchema }).strict(),
  z.object({ role: z.literal("item-strip"), track: text, id: text, index: digestSchema }).strict(),
  z.object({ role: z.literal("speech") }).strict(),
]);
export type StudioReviewRendition = Readonly<z.infer<typeof studioReviewRenditionSchema>>;
export const studioReviewRenditionRefSchema = z.object({
  reviewMediaId: z.string().regex(/^rm_[a-f0-9]{40}$/), stageId: creativeStationSchema, version: positiveIntegerSchema,
  rendition: studioReviewRenditionSchema, digest: digestSchema, mediaType: text, bytes: positiveIntegerSchema,
}).strict();
export type StudioReviewRenditionRef = Readonly<z.infer<typeof studioReviewRenditionRefSchema>>;
export type StudioReviewItem = z.infer<typeof reviewMediaItemSchema>;
export type StudioReviewItems = { readonly ref: Readonly<z.infer<typeof itemRef>>; readonly entries: readonly StudioReviewItem[] };
export type StudioReviewSound = z.infer<typeof reviewSoundSchema>;
export type StudioReviewSoundEntry = StudioReviewSound["entries"][number];

/** The caller must load and verify the immutable item ref in the production scope before using this matcher. */
export function studioReviewRenditionFile(outputs: ReviewMediaOutputs, rendition: StudioReviewRendition, items: StudioReviewItems | null = null): { digest: string; bytes: number; mediaType: string } | null {
  const checked = studioReviewRenditionSchema.safeParse(rendition);
  if (!checked.success) return null;
  const selection = checked.data;
  if (selection.role === "speech") return outputs.sound ? { ...outputs.sound, mediaType: "application/json" } : null;
  if (selection.role === "preview" || selection.role === "strip") {
    const selected = outputs[selection.role];
    return selected ? { digest: selected.digest, bytes: selected.bytes, mediaType: selected.mediaType } : null;
  }
  if (selection.role === "proxy") {
    const matches = outputs.proxies.filter((entry) => entry.key === selection.key);
    const selected = matches.length === 1 ? matches[0] : undefined;
    return selected ? { digest: selected.digest, bytes: selected.bytes, mediaType: selected.mediaType } : null;
  }
  if (selection.role === "window") {
    const matches = outputs.windows.filter((entry) => entry.at === selection.at);
    const selected = matches.length === 1 ? matches[0] : undefined;
    return selected ? { digest: selected.digest, bytes: selected.bytes, mediaType: "video/mp4" } : null;
  }
  if (!items || !outputs.items || !itemRef.safeParse(items.ref).success || !itemRef.safeParse(outputs.items).success ||
    selection.index !== outputs.items.digest || items.ref.digest !== outputs.items.digest ||
    items.ref.bytes !== outputs.items.bytes || items.ref.pageCount !== outputs.items.pageCount) return null;
  const matches = items.entries.filter((entry) => entry.track === selection.track && entry.id === selection.id);
  const selected = matches.length === 1 ? matches[0] : undefined;
  if (!selected) return null;
  const result = selection.role === "item-strip" ? selected.strip : selected;
  return result ? { digest: result.digest, bytes: result.bytes, mediaType: result.mediaType } : null;
}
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
  "#/$defs/itemIndexRef": (value) => validateWithZod(reviewMediaItemsRefSchema, value),
  "#/$defs/outputsRef": (value) => validateWithZod(reviewMediaOutputsRefSchema, value),
  "#/$defs/filesRef": (value) => validateWithZod(reviewMediaFilesRefSchema, value),
  "#/$defs/items": (value) => validateWithZod(reviewMediaItemsSchema, value),
  "#/$defs/stagedFiles": (value) => validateWithZod(reviewMediaStagedFilesSchema, value),
  "#/$defs/sound": (value) => validateWithZod(reviewSoundSchema, value),
  "#/$defs/failure": (value) => validateWithZod(reviewMediaFailureSchema, value),
};
