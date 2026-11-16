import { z } from "zod";
import { artifactIdSchema, artifactRefSchema, digestSchema, localIdSchema, nonEmptyStringSchema, positiveIntegerSchema, resolutionSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/delivery-manifest.schema.json. */
export const DELIVERY_MANIFEST_SCHEMA_SHA256 = "e9bc4f1884b864042c111661d1298822613eee6e3e9afaea124e49fb6fe0a3b6";

const masterSchema = z.object({
  artifactId: artifactIdSchema.refine((id) => id.startsWith("master/"), "must name a master"),
  digest: digestSchema,
  byteCount: positiveIntegerSchema,
}).strict();
const legacyLoudnessSchema = z.object({
  integratedLufs: z.number(),
  loudnessRangeLu: z.number().min(0).optional(),
  truePeakDbfs: z.number(),
}).strict();
const loudnessSchema = z.object({
  integratedLufs: z.number(),
  loudnessRangeLu: z.number().min(0),
  truePeakDbfs: z.number(),
}).strict();
const fileSchema = z.object({
  digest: digestSchema,
  byteCount: positiveIntegerSchema,
  mediaType: z.enum(["text/vtt", "application/json"]),
  name: nonEmptyStringSchema,
}).strict();
const legacyOutputSchema = z.object({
  deliverableId: localIdSchema,
  master: masterSchema,
  raster: resolutionSchema,
  frameCount: positiveIntegerSchema,
  measuredLoudness: legacyLoudnessSchema,
  specification: artifactRefSchema,
}).strict();
const legacyManifestSchema = z.object({
  schemaVersion: z.literal(1),
  outputs: z.record(localIdSchema, legacyOutputSchema).refine((outputs) => Object.keys(outputs).length > 0, "must hold at least one output"),
}).strict();
const pictureOutputSchema = z.object({
  deliverableId: localIdSchema,
  kind: z.literal("picture"),
  master: masterSchema,
  raster: resolutionSchema,
  fps: positiveIntegerSchema,
  frameCount: positiveIntegerSchema,
  measuredLoudness: loudnessSchema,
  specification: artifactRefSchema,
  captions: fileSchema.nullable(),
}).strict();
const soundOutputSchema = z.object({
  deliverableId: localIdSchema,
  kind: z.literal("sound"),
  master: masterSchema,
  sampleRate: positiveIntegerSchema,
  channels: positiveIntegerSchema,
  sampleCount: positiveIntegerSchema,
  measuredLoudness: loudnessSchema,
  specification: artifactRefSchema,
  transcript: fileSchema.nullable(),
  chapters: fileSchema.nullable(),
}).strict();
const currentManifestSchema = z.object({
  schemaVersion: z.literal(1),
  editDecision: z.object({ revision: positiveIntegerSchema, digest: digestSchema }).strict(),
  handoff: z.object({
    digest: digestSchema,
    byteCount: positiveIntegerSchema,
    contentDigest: digestSchema,
    name: nonEmptyStringSchema,
    deliverableId: localIdSchema,
  }).strict(),
  outputs: z.record(localIdSchema, z.discriminatedUnion("kind", [pictureOutputSchema, soundOutputSchema]))
    .refine((outputs) => Object.keys(outputs).length > 0, "must hold at least one output"),
}).strict().superRefine((manifest, ctx) => {
  for (const [key, output] of Object.entries(manifest.outputs)) {
    if (output.deliverableId !== key) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outputs", key, "deliverableId"], message: "must equal its output key" });
    if (output.master.artifactId !== `master/${key}`) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outputs", key, "master", "artifactId"], message: "must name this output's master" });
    if (output.specification.artifactId !== `master-spec/${key}`) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["outputs", key, "specification", "artifactId"], message: "must name this output's specification" });
  }
  if (!Object.hasOwn(manifest.outputs, manifest.handoff.deliverableId)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["handoff", "deliverableId"], message: "must name an output" });
  }
});

/** A current delivery manifest or an unchanged legacy manifest already accepted by the studio contract. */
export const deliveryManifestSchema = z.union([currentManifestSchema, legacyManifestSchema]);
export type DeliveryManifest = z.infer<typeof deliveryManifestSchema>;
export function validateDeliveryManifest(value: unknown): StudioValidationResult<DeliveryManifest> {
  return validateWithZod(deliveryManifestSchema, value);
}

/** New writes use the current shape; legacy manifests remain readable through the full mirror above. */
export type CurrentDeliveryManifest = z.infer<typeof currentManifestSchema>;
export function validateCurrentDeliveryManifest(value: unknown): StudioValidationResult<CurrentDeliveryManifest> {
  return validateWithZod(currentManifestSchema, value);
}
