import { z } from "zod";
import { normalizedEmailSchema, opaqueAccountIdSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** SHA-256 of contracts/studio/invitation.schema.json. */
export const STUDIO_INVITATION_SCHEMA_SHA256 = "eb911dac0fbd384d2ee8b22a3964f8644c8d5644e384988d10deff8174116eb6";

const personSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();

export const invitationSchema = z.object({
  schemaVersion: z.literal(1),
  id: z.string().regex(/^inv_[A-Za-z0-9_-]{1,128}$/),
  productionId: productionIdSchema,
  email: normalizedEmailSchema,
  role: z.enum(["approver", "screener", "delegate"]),
  accountId: opaqueAccountIdSchema,
  invitedBy: personSchema,
  createdAt: timestampSchema,
}).strict();

export const invitationWithdrawalSchema = z.object({ by: personSchema, at: timestampSchema }).strict();

export type StudioInvitation = z.infer<typeof invitationSchema>;
export type StudioInvitedRole = StudioInvitation["role"];
export type StudioInvitationWithdrawal = z.infer<typeof invitationWithdrawalSchema>;

export function validateInvitation(value: unknown): StudioValidationResult<StudioInvitation> {
  return validateWithZod(invitationSchema, value);
}

export function validateInvitationWithdrawal(value: unknown): StudioValidationResult<StudioInvitationWithdrawal> {
  return validateWithZod(invitationWithdrawalSchema, value);
}

export const studioInvitationDefValidators: Readonly<Record<string, (value: unknown) => StudioValidationResult<unknown>>> = {
  "#/$defs/person": (value) => validateWithZod(personSchema, value),
  "#/$defs/withdrawal": validateInvitationWithdrawal,
};
