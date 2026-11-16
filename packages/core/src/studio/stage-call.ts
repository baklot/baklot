import { z } from "zod";
import { artifactRefSchema, creativeStationSchema, digestSchema, nonEmptyStringSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/stage-call.schema.json. */
export const STUDIO_STAGE_CALL_SCHEMA_SHA256 = "ec8a1ee0a5fe68f93bd77a82fabad8c04ff852a14d59e1b6bd8e789dff44c4ac";

const personSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const evidenceSchema = z.object({ id: nonEmptyStringSchema, inputDigest: digestSchema }).strict();
const noteIdSchema = z.string().regex(/^note_[A-Za-z0-9_-]{1,123}$/);

export const stageBindingSchema = z.object({
  artifacts: z.array(artifactRefSchema),
  evidence: z.array(evidenceSchema),
  digest: digestSchema,
}).strict().superRefine((binding, ctx) => {
  for (const [field, ids] of [
    ["artifacts", binding.artifacts.map((item) => item.artifactId)],
    ["evidence", binding.evidence.map((item) => item.id)],
  ] as const) {
    if (ids.some((id, index) => index > 0 && ids[index - 1]! >= id)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message: "must be sorted and unique by id" });
    }
  }
});

export const stageCallSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^call_[A-Za-z0-9_-]{1,123}$/),
  productionId: productionIdSchema,
  stageId: creativeStationSchema,
  call: z.enum(["accept", "send_back"]),
  binding: stageBindingSchema,
  version: positiveIntegerSchema.nullable(),
  noteIds: z.array(noteIdSchema),
  actor: personSchema,
  createdAt: timestampSchema,
}).strict().superRefine((call, ctx) => {
  if (new Set(call.noteIds).size !== call.noteIds.length) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["noteIds"], message: "note ids must be unique" });
  if ((call.call === "accept" && call.noteIds.length !== 0) || (call.call === "send_back" && call.noteIds.length === 0)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["noteIds"], message: "send back names notes; accept names none" });
  }
});

export type StageBinding = z.infer<typeof stageBindingSchema>;
export type StageCall = z.infer<typeof stageCallSchema>;
export function validateStageCall(value: unknown): StudioValidationResult<StageCall> {
  return validateWithZod(stageCallSchema, value);
}
export const studioStageCallDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/person": (value) => validateWithZod(personSchema, value),
  "#/$defs/evidence": (value) => validateWithZod(evidenceSchema, value),
  "#/$defs/binding": (value) => validateWithZod(stageBindingSchema, value),
};
