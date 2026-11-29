import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema } from "./common.ts";
import { pictureFilterSchema } from "./documents/picture-treatment.ts";
import { TRANSITION_EFFECT_KINDS } from "./documents/transition-intent.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_PROGRAM_RENDER_SCHEMA_SHA256 = "ee50c60cc177a60dc7ab4dcd89dea4a255d03282a58855f9a08512a626546b41";
const nonnegative = z.number().int().min(0);
const positive = z.number().int().min(1);
const gain = z.number().min(-30).max(12).multipleOf(0.1);
const span = z.object({ startFrame: nonnegative, endFrame: positive }).strict();
const title = z.object({
  id: localIdSchema, text: z.string().min(1).max(120),
  placement: z.enum(["upper-third", "center", "lower-third"]),
  face: z.enum(["serif", "sans"]), size: z.enum(["title", "credit"]),
  fromFrame: nonnegative, toFrame: positive,
}).strict();
const item = z.object({
  id: localIdSchema, input: digestSchema, inFrame: nonnegative, outFrame: positive,
  grade: pictureFilterSchema.nullable(),
}).strict();
const join = z.object({ after: nonnegative, method: z.enum(["cut", "dissolve", "effect"]), effect: z.enum(TRANSITION_EFFECT_KINDS).optional(), frames: nonnegative }).strict();
const placement = z.object({
  id: localIdSchema, kind: z.enum(["voice", "score", "bed", "effect"]), input: digestSchema,
  sourceInFrame: nonnegative, startFrame: z.number().int(), durationInFrames: positive,
  volume: z.number().min(0).max(4), duckTo: z.number().min(0).max(4).nullable(),
  fadeInFrames: nonnegative, fadeOutFrames: nonnegative, loop: z.boolean().optional(),
}).strict();
const soundMix = z.object({
  placements: z.array(placement).max(2000), silences: z.array(span), duckRampFrames: z.number().int().min(1).max(60),
  stems: z.object({ voice: gain, score: gain, bed: gain, effect: gain }).strict().nullable(),
  loudness: z.object({
    rule: z.enum(["normalize", "linear"]), targetLufs: z.number(), toleranceLu: z.number().min(0),
    maxTruePeakDbfs: z.number(), maxLoudnessRangeLu: z.number().min(0).nullable(),
  }).strict().nullable(),
}).strict();
const soundProgram = z.object({ program: digestSchema }).strict();

export const studioProgramPlanSchema = z.object({
  schemaVersion: z.literal(1),
  kind: z.enum(["probe", "pauses", "cut", "reel", "graded", "mix", "titled", "finished"]),
  profile: z.enum(["probe-v1", "cut-v1", "mix-v1", "finished-v1"]),
  fps: z.number().int().min(1).max(120),
  width: z.number().int().min(16).max(7680).multipleOf(2).nullable(),
  height: z.number().int().min(16).max(4320).multipleOf(2).nullable(),
  frames: z.number().int().min(1).max(216000).nullable(),
  picture: z.object({ items: z.array(item).max(2000), joins: z.array(join), titles: z.array(title) }).strict().nullable(),
  sound: z.union([soundMix, soundProgram]).nullable(),
  textFree: z.boolean(),
  measure: z.object({
    frames: z.boolean(), loudness: z.boolean(), stems: z.boolean(), levels: z.boolean(), joins: z.boolean(),
    spans: z.array(z.object({ id: localIdSchema, of: z.union([z.literal("program"), digestSchema]), startFrame: z.number().int(), durationInFrames: positive }).strict()),
    pauses: z.array(digestSchema), probe: z.array(digestSchema),
  }).strict(),
  archive: z.object({ timeline: digestSchema }).strict().nullable(),
  inputs: z.array(z.object({ digest: digestSchema, mediaType: nonEmptyStringSchema, bytes: nonnegative }).strict()).max(256),
}).strict().superRefine((plan, ctx) => {
  const issue = (path: (string | number)[], message: string): void => {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  };
  const named = new Set<string>();
  if (plan.picture !== null) {
    const { items, joins, titles } = plan.picture;
    if (joins.length !== Math.max(0, items.length - 1)) issue(["picture", "joins"], "there is one join per adjacent pair");
    items.forEach((item, i) => {
      named.add(item.input);
      if (item.outFrame <= item.inFrame) issue(["picture", "items", i, "outFrame"], "the end follows the start");
    });
    joins.forEach((join, i) => {
      if (join.after !== i) issue(["picture", "joins", i, "after"], "joins follow picture order");
      const named = join.method === "effect";
      if ((join.method === "cut" && join.frames !== 0) || (join.method !== "cut" && join.frames === 0)) {
        issue(["picture", "joins", i, "frames"], "cuts have zero frames and dissolves and effects have at least one");
      }
      if (named !== (join.effect !== undefined)) issue(["picture", "joins", i, "effect"], named ? "an effect join names its effect" : "only an effect join names an effect");
    });
    titles.forEach((title, i) => {
      if (title.toFrame <= title.fromFrame) issue(["picture", "titles", i, "toFrame"], "the end follows the start");
      if (titles.slice(0, i).some((earlier) => earlier.placement === title.placement && earlier.fromFrame < title.toFrame && title.fromFrame < earlier.toFrame)) {
        issue(["picture", "titles", i, "fromFrame"], "titles at the same placement cannot overlap");
      }
    });
  }
  if (plan.sound !== null) {
    if ("program" in plan.sound) named.add(plan.sound.program);
    else {
      plan.sound.placements.forEach((placement, i) => {
        named.add(placement.input);
        if ((placement.kind === "voice") !== (placement.duckTo !== null)) issue(["sound", "placements", i, "duckTo"], "only voice carries a ducking level");
        if ((placement.kind === "bed") !== (placement.loop !== undefined)) issue(["sound", "placements", i, "loop"], "only beds carry a loop choice");
        if (placement.fadeInFrames + placement.fadeOutFrames > placement.durationInFrames) issue(["sound", "placements", i, "fadeOutFrames"], "the combined fades cannot exceed the placement duration");
      });
      plan.sound.silences.forEach((silence, i) => {
        if (silence.endFrame <= silence.startFrame) issue(["sound", "silences", i, "endFrame"], "the end follows the start");
      });
    }
  }
  for (const measured of plan.measure.spans) if (measured.of !== "program") named.add(measured.of);
  for (const digest of [...plan.measure.pauses, ...plan.measure.probe]) named.add(digest);
  if (plan.archive !== null) named.add(plan.archive.timeline);
  const inputs = new Set<string>();
  let bytes = 0;
  plan.inputs.forEach((input, i) => {
    if (inputs.has(input.digest)) issue(["inputs", i, "digest"], "each input digest appears once");
    if (!named.has(input.digest)) issue(["inputs", i, "digest"], "the plan does not name this input");
    inputs.add(input.digest);
    bytes += input.bytes;
  });
  if (bytes > 4 * 1024 * 1024 * 1024) issue(["inputs"], "inputs exceed 4 GiB");
  for (const digest of named) if (!inputs.has(digest)) issue(["inputs"], "a named input is missing");
});

const nullableNumber = z.number().min(0).nullable();
export const studioProgramOutcomeSchema = z.object({
  schemaVersion: z.literal(1), status: z.enum(["ok", "refused", "failed"]),
  reason: z.enum(["invalid_plan", "input_mismatch", "too_large", "short_source", "unsupported_join", "render_failed", "timeout"]).nullable(),
  detail: z.string().max(500),
  outputs: z.array(z.object({ name: z.enum(["program", "preview", "audio", "text-free", "archive"]), digest: digestSchema, bytes: nonnegative, mediaType: nonEmptyStringSchema }).strict()),
  facts: z.object({ frames: positive, fps: z.number().min(0), width: positive.nullable(), height: positive.nullable(), videoCodec: z.string().nullable(), audioCodec: z.string().nullable(), sampleRate: positive.nullable(), channels: positive.nullable() }).strict().nullable(),
  measurements: z.array(z.object({ id: localIdSchema, command: nonEmptyStringSchema, argv: z.array(z.string()), input: digestSchema, values: z.record(z.string(), z.unknown()) }).strict()),
  probes: z.array(z.object({ digest: digestSchema, frames: nonnegative.nullable(), rate: nullableNumber, durationSeconds: z.number().min(0), width: positive.nullable(), height: positive.nullable(), audio: z.boolean() }).strict()),
  silences: z.array(z.object({ digest: digestSchema, spans: z.array(z.object({ start: z.number().min(0), end: z.number().min(0) }).strict()) }).strict()),
  tool: z.object({ name: z.literal("ffmpeg"), version: nonEmptyStringSchema }).strict(), wallMs: nonnegative,
}).strict();

export const studioProgramRenderSchema = z.union([studioProgramPlanSchema, studioProgramOutcomeSchema]);
export type StudioProgramPlan = z.infer<typeof studioProgramPlanSchema>;
export type StudioProgramOutcome = z.infer<typeof studioProgramOutcomeSchema>;
export type StudioProgramRender = z.infer<typeof studioProgramRenderSchema>;
export function validateStudioProgramPlan(value: unknown): StudioValidationResult<StudioProgramPlan> { return validateWithZod(studioProgramPlanSchema, value); }
export function validateStudioProgramOutcome(value: unknown): StudioValidationResult<StudioProgramOutcome> { return validateWithZod(studioProgramOutcomeSchema, value); }
export function validateStudioProgramRender(value: unknown): StudioValidationResult<StudioProgramRender> { return validateWithZod(studioProgramRenderSchema, value); }
export const studioProgramRenderDefValidators = {
  "#/$defs/plan": validateStudioProgramPlan,
  "#/$defs/outcome": validateStudioProgramOutcome,
} as const;
