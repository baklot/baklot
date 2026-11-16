import { z } from "zod";
import { dateSchema, digestSchema, localIdSchema, nonEmptyStringSchema, principalSchema, recordIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_RIGHTS_SCHEMA_SHA256 = "10b30206279165179202854343a6f15079bb7ddfcb9282d6a9f68ac2e5acbdb2";

export const rightsRecordSchema = z.object({
  schemaVersion: z.literal(1),
  useId: recordIdSchema,
  kind: z.enum(["likeness", "voice", "consent", "source_licence", "music_licence"]),
  subject: nonEmptyStringSchema,
  scope: z.enum(["production", "shot", "cue", "client", "series", "campaign"]),
  scopeId: localIdSchema.optional(),
  evidenceDigest: digestSchema,
  terms: z.object({ commercialUse: z.enum(["allowed", "prohibited"]), territory: nonEmptyStringSchema.optional(), expires: dateSchema.optional() }).strict(),
  recordedBy: principalSchema,
  recordedAt: timestampSchema,
  status: z.enum(["active", "withdrawn"]),
  withdrawnAt: timestampSchema.nullable(),
  withdrawnBy: principalSchema.nullable(),
  cites: recordIdSchema.nullable(),
}).strict().superRefine((entry, ctx) => {
  if (entry.scope !== "production" && entry.scopeId === undefined) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["scopeId"], message: "A non-production scope requires its id" });
  }
  if (entry.status === "active" && (entry.withdrawnAt !== null || entry.withdrawnBy !== null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["status"], message: "An active grant has no withdrawal" });
  }
  if (entry.status === "withdrawn" && (entry.withdrawnAt === null || entry.withdrawnBy === null)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["status"], message: "A withdrawn grant needs its time and principal" });
  }
});

export type RightsRecord = z.infer<typeof rightsRecordSchema>;
export function validateRightsRecord(value: unknown): StudioValidationResult<RightsRecord> {
  return validateWithZod(rightsRecordSchema, value);
}
