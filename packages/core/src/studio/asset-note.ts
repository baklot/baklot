import { z } from "zod";
import { opaqueAccountIdSchema, principalSchema, timestampSchema } from "./common.ts";
import { studioAssetRefSchema } from "./asset-ref.ts";
import { sharedProposalIdSchema } from "./shared-proposal.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_ASSET_NOTE_SCHEMA_SHA256 = "45a5ec8213add0e30093bd136f113cd7618675fe3dd3cca3d7d3bd9165ca0060";
const noteId = z.string().regex(/^note_[A-Za-z0-9_-]{1,123}$/);
const person = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
const body = z.string().min(1).refine((value) => [...value].length <= 2000);
export const assetNoteSchema = z.object({ schemaVersion: z.literal(1), id: noteId, asset: studioAssetRefSchema, madeOn: z.object({ proposalId: sharedProposalIdSchema }).strict().nullable(), author: person, body, createdAt: timestampSchema }).strict();
export const assetNoteAnswerSchema = z.object({ schemaVersion: z.literal(1), noteId, author: principalSchema, body, createdAt: timestampSchema, proposalId: sharedProposalIdSchema.nullable() }).strict();
export const assetNoteWithdrawalSchema = z.object({ schemaVersion: z.literal(1), noteId, by: person, at: timestampSchema }).strict();
export type AssetNote = z.infer<typeof assetNoteSchema>;
export type AssetNoteAnswer = z.infer<typeof assetNoteAnswerSchema>;
export type AssetNoteWithdrawal = z.infer<typeof assetNoteWithdrawalSchema>;
export function validateAssetNote(value: unknown): StudioValidationResult<AssetNote> { return validateWithZod(assetNoteSchema, value); }
export function validateAssetNoteAnswer(value: unknown): StudioValidationResult<AssetNoteAnswer> { return validateWithZod(assetNoteAnswerSchema, value); }
export function validateAssetNoteWithdrawal(value: unknown): StudioValidationResult<AssetNoteWithdrawal> { return validateWithZod(assetNoteWithdrawalSchema, value); }
export const studioAssetNoteDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/answer": validateAssetNoteAnswer, "#/$defs/withdrawal": validateAssetNoteWithdrawal,
};
