import { z } from "zod";
import { anchorSchema, creativeStationSchema, digestSchema, opaqueAccountIdSchema, positiveIntegerSchema, principalSchema, productionIdSchema, timestampSchema, type Principal } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/stage-note.schema.json. */
export const STUDIO_STAGE_NOTE_SCHEMA_SHA256 = "375fef96d14f7ac89e9a577a7a6bfdbb5afec2e0c7a84379fe11be59161bd866";

const personSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const bodySchema = z.string().min(1).refine((body) => [...body].length <= 2000, "must be at most 2000 characters");
const answerAuthorSchema = principalSchema.refine((principal): principal is Exclude<Principal, { kind: "system" }> => principal.kind !== "system", "an answer is made by a person or an agent");

export const stageNoteSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^note_[A-Za-z0-9_-]{1,123}$/),
  productionId: productionIdSchema,
  stageId: creativeStationSchema,
  madeOn: z.object({ version: positiveIntegerSchema.nullable(), bindingDigest: digestSchema }).strict(),
  anchor: anchorSchema.nullable(),
  author: personSchema,
  body: bodySchema,
  createdAt: timestampSchema,
}).strict();

export const stageNoteAnswerSchema = z.object({
  author: answerAuthorSchema,
  body: bodySchema,
  createdAt: timestampSchema,
  version: positiveIntegerSchema.nullable(),
}).strict();
export const stageNoteWithdrawalSchema = z.object({ by: personSchema, at: timestampSchema }).strict();

export type StageNoteAnchor = z.infer<typeof anchorSchema>;
export type StageNote = z.infer<typeof stageNoteSchema>;
export type StageNoteAnswer = z.infer<typeof stageNoteAnswerSchema>;
export type StageNoteWithdrawal = z.infer<typeof stageNoteWithdrawalSchema>;
export function validateStageNote(value: unknown): StudioValidationResult<StageNote> { return validateWithZod(stageNoteSchema, value); }
export function validateStageNoteAnswer(value: unknown): StudioValidationResult<StageNoteAnswer> { return validateWithZod(stageNoteAnswerSchema, value); }
export function validateStageNoteWithdrawal(value: unknown): StudioValidationResult<StageNoteWithdrawal> { return validateWithZod(stageNoteWithdrawalSchema, value); }
export const studioStageNoteDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/person": (value) => validateWithZod(personSchema, value),
  "#/$defs/body": (value) => validateWithZod(bodySchema, value),
  "#/$defs/answer": validateStageNoteAnswer,
  "#/$defs/withdrawal": validateStageNoteWithdrawal,
};
