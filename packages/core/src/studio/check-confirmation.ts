import { z } from "zod";
import { controlMediumSchema, digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, normalizedEmailSchema, timestampSchema } from "./common.ts";
import { checkArmingSchema, checkCallIdSchema, checkIdSchema, checkJudgeSchema } from "./gate-release.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_CHECK_CONFIRMATION_SCHEMA_SHA256 = "8b1cacb41181fa92af98076af4ecec0fa890c6dbb08791ae0c78d7c0e89bcc37";

export const checkConfirmationSchema = z.object({
  schemaVersion: z.literal(1),
  instrument: z.string().regex(/^[a-z][a-z0-9-]*$/),
  medium: controlMediumSchema,
  callId: checkCallIdSchema,
  recordDigest: digestSchema,
  manifestDigest: digestSchema,
  runId: nonEmptyStringSchema,
  runDigest: digestSchema,
  confirmedAt: timestampSchema,
  confirmedBy: normalizedEmailSchema,
  checks: z.array(checkIdSchema).superRefine((checks, ctx) => {
    const seen = new Set<string>();
    checks.forEach((check, index) => {
      if (seen.has(check)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "a check is named once" });
      seen.add(check);
    });
  }),
  judge: checkJudgeSchema.nullable(),
  goodCount: nonNegativeIntegerSchema.optional(),
  badCount: nonNegativeIntegerSchema.optional(),
}).strict();

export type StudioCheckConfirmation = z.infer<typeof checkConfirmationSchema>;

export function validateStudioCheckConfirmation(value: unknown): StudioValidationResult<StudioCheckConfirmation> {
  return validateWithZod(checkConfirmationSchema, value);
}

/** The release requires sorted checks; verifying their confirmation also requires the stored call. */
export function hasStudioReleaseOrderedChecks(value: unknown): value is StudioCheckConfirmation {
  const parsed = checkConfirmationSchema.safeParse(value);
  if (!parsed.success) return false;
  const confirmation = parsed.data;
  return checkArmingSchema.safeParse({
    confirmation: { callId: confirmation.callId, recordDigest: confirmation.recordDigest },
    checks: confirmation.checks,
    judge: confirmation.judge,
  }).success;
}
