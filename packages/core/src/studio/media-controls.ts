import { z } from "zod";
import mediaControlsContract from "../../../../contracts/studio/media-controls.schema.json";
import { controlMediumSchema, digestSchema, localIdSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, timestampSchema } from "./common.ts";
import { checkIdSchema } from "./gate-release.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_MEDIA_CONTROLS_SCHEMA_SHA256 = "6da61f7d2d4fa555a40a0eef7d2ebaa602ff84255c6d21320a1ea34efbdf1488";

export type StudioControlInput = null | boolean | number | string | StudioControlInput[] | { [key: string]: StudioControlInput };
const jsonValueSchema: z.ZodType<StudioControlInput> = z.lazy(() => z.union([
  z.null(), z.boolean(), z.number().finite(), z.string(), z.array(jsonValueSchema), z.record(z.string(), jsonValueSchema),
]));

export const mediaControlSourceSchema = z.object({ path: nonEmptyStringSchema, sha256: digestSchema, locator: nonEmptyStringSchema }).strict();
export const mediaControlFileSchema = z.object({ role: nonEmptyStringSchema, sha256: digestSchema, mediaType: nonEmptyStringSchema, bytes: nonNegativeIntegerSchema }).strict();
export const mediaControlSubjectSchema = z.object({
  kind: z.enum(["still", "take", "voice-take", "score-take", "sound", "mix", "bundle"]),
  media: z.array(mediaControlFileSchema),
}).strict();
export const mediaControlWhereSchema = z.union([
  z.null(),
  z.object({ fromFrame: nonNegativeIntegerSchema, toFrame: nonNegativeIntegerSchema }).strict(),
  z.object({ fromSeconds: z.number().finite().min(0), toSeconds: z.number().finite().min(0) }).strict(),
]);
export const mediaControlProvenanceSchema = z.object({
  class: z.enum(["recorded", "excerpt", "made", "converted"]),
  decision: nonEmptyStringSchema,
  decidedBy: z.string().refine((value) => mediaControlsContract.$defs.provenance.properties.decidedBy.enum.includes(value), "invalid decider"),
  decidedAt: timestampSchema,
  why: nonEmptyStringSchema,
  source: mediaControlSourceSchema,
  from: nonEmptyStringSchema.optional(),
  tool: nonEmptyStringSchema.optional(),
  command: nonEmptyStringSchema.optional(),
  what: nonEmptyStringSchema.optional(),
  how: nonEmptyStringSchema.optional(),
}).strict().superRefine((provenance, ctx) => {
  const required = provenance.class === "excerpt" ? ["from", "tool", "command"] as const
    : provenance.class === "made" ? ["from", "tool", "command", "what"] as const
    : provenance.class === "converted" ? ["from", "how"] as const : [];
  for (const field of required) {
    if (provenance[field] === undefined) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "is required for this provenance class" });
  }
});
export const mediaControlSchema = z.object({
  id: localIdSchema,
  label: nonEmptyStringSchema,
  check: checkIdSchema,
  expect: z.enum(["pass", "not_pass"]),
  reason: nonEmptyStringSchema.optional(),
  subject: mediaControlSubjectSchema,
  input: jsonValueSchema,
  where: mediaControlWhereSchema,
  provenance: mediaControlProvenanceSchema,
}).strict().superRefine((control, ctx) => {
  if (control.expect === "not_pass" && control.reason === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["reason"], message: "is required for a failing example" });
  }
});
export const mediaControlAbsentSchema = z.object({
  label: nonEmptyStringSchema, sha256: digestSchema, why: nonEmptyStringSchema, source: mediaControlSourceSchema,
}).strict();
export const mediaControlsSchema = z.object({
  schemaVersion: z.literal(1),
  instrument: z.string().regex(/^[a-z][a-z0-9-]*$/),
  medium: controlMediumSchema,
  kind: z.enum(["measurement", "read"]),
  controls: z.array(mediaControlSchema),
  absent: z.array(mediaControlAbsentSchema),
}).strict().superRefine((manifest, ctx) => {
  if (manifest.kind === "read") {
    manifest.controls.forEach((control, index) => {
      if (control.provenance.class === "made") ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["controls", index, "provenance", "class"], message: "a read cannot use a made example" });
    });
  }
});

export type StudioMediaControlSource = z.infer<typeof mediaControlSourceSchema>;
export type StudioMediaControlFile = z.infer<typeof mediaControlFileSchema>;
export type StudioMediaControlSubject = z.infer<typeof mediaControlSubjectSchema>;
export type StudioMediaControlWhere = z.infer<typeof mediaControlWhereSchema>;
export type StudioMediaControlProvenance = z.infer<typeof mediaControlProvenanceSchema>;
export type StudioMediaControl = z.infer<typeof mediaControlSchema>;
export type StudioMediaControlAbsent = z.infer<typeof mediaControlAbsentSchema>;
export type StudioMediaControls = z.infer<typeof mediaControlsSchema>;

export function validateStudioMediaControls(value: unknown): StudioValidationResult<StudioMediaControls> {
  return validateWithZod(mediaControlsSchema, value);
}
