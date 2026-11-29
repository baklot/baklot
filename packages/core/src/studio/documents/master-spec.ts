import { z } from "zod";
import { localIdSchema, positiveIntegerSchema, resolutionSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";
import { loudnessExpectationSchema } from "./mix.ts";

/** The sha256 of contracts/studio/documents/master-spec.schema.json. The mirror agreement test checks this pin. */
export const MASTER_SPEC_SCHEMA_SHA256 = "a2154af42d9829ffe009a0344d3c8b68465ee7cc6f0366a5aedb42dc095708c1";

const common = {
  schemaVersion: z.literal(1),
  deliverableId: localIdSchema,
  loudness: loudnessExpectationSchema,
};

const pictureSchema = z.object({
  ...common,
  kind: z.literal("picture"),
  container: z.literal("mp4"),
  codec: z.literal("h264"),
  colour: z.literal("bt709"),
  raster: resolutionSchema,
  fps: positiveIntegerSchema,
  audio: z.object({ codec: z.literal("aac"), sampleRate: z.literal(48000), channels: z.literal(2) }).strict(),
  captionFormat: z.enum(["webvtt", "none"]),
}).strict();

const soundSchema = z.object({
  ...common,
  kind: z.literal("sound"),
  container: z.enum(["m4a", "mp3", "wav"]),
  codec: z.enum(["aac", "mp3", "pcm_s24le"]),
  sampleRate: z.union([z.literal(44100), z.literal(48000)]),
  channels: z.union([z.literal(1), z.literal(2)]),
  transcript: z.enum(["webvtt", "none"]),
  chapters: z.enum(["podcast-json", "none"]),
}).strict();

export const masterSpecSchema = z.discriminatedUnion("kind", [pictureSchema, soundSchema]).superRefine((value, ctx) => {
  const { targetLufs, toleranceLu, maxLoudnessRangeLu, maxTruePeakDbfs } = value.loudness;
  for (const [field, invalid] of [
    ["targetLufs", targetLufs < -40 || targetLufs > -5],
    ["toleranceLu", toleranceLu > 20],
    ["maxLoudnessRangeLu", maxLoudnessRangeLu !== null && maxLoudnessRangeLu > 20],
    ["maxTruePeakDbfs", maxTruePeakDbfs > 0],
  ] as const) {
    if (invalid) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["loudness", field], message: "Outside the supported loudness envelope" });
  }
  if (value.kind === "sound" && ({ m4a: "aac", mp3: "mp3", wav: "pcm_s24le" } as const)[value.container] !== value.codec) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["codec"], message: "Codec does not match container" });
  }
});

export type MasterSpec = z.infer<typeof masterSpecSchema>;
export type PictureMasterSpec = Extract<MasterSpec, { kind: "picture" }>;
export type SoundMasterSpec = Extract<MasterSpec, { kind: "sound" }>;

export function validateMasterSpec(value: unknown): StudioValidationResult<MasterSpec> {
  return validateWithZod(masterSpecSchema, value);
}
