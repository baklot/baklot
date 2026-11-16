import { z } from "zod";
import { controlMediumSchema, digestSchema, modelRefSchema, nonEmptyStringSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/gate-release.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_GATE_RELEASE_SCHEMA_SHA256 = "2e8e7757ab5717bef2866152a2ae6d85299fd17faa00748894774dc3dff60658";

const controlMediumKeys: readonly string[] = controlMediumSchema.options;

/** A record keyed by control medium, as the schema's propertyNames require. */
function byMedium<T extends z.ZodTypeAny>(value: T) {
  return z.record(z.string(), value).superRefine((record, ctx) => {
    for (const medium of Object.keys(record)) {
      if (!controlMediumKeys.includes(medium)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [medium], message: "is not a control medium" });
    }
  });
}

/** A check an instrument reports: a key of its registry entry's labels. */
export const checkIdSchema = z.string().regex(/^[a-z][a-z0-9_-]*$/);

/** The id of a check call record: check-call- and the studioDigest of its challenge id. */
export const checkCallIdSchema = z.string().regex(/^check-call-sha256:[a-f0-9]{64}$/);

/** The model a read decides on, its catalog identity or null, and its instructions digest. */
export const checkJudgeSchema = z
  .object({ model: modelRefSchema, identity: nonEmptyStringSchema.nullable(), instructionsDigest: digestSchema })
  .strict();

/** The call record that arms a set, and the digest it binds. */
export const checkConfirmationRefSchema = z.object({ callId: checkCallIdSchema, recordDigest: digestSchema }).strict();

/** One armed set: its confirmation, sorted unique checks and judge or null. */
export const checkArmingSchema = z
  .object({
    confirmation: checkConfirmationRefSchema,
    checks: z.array(checkIdSchema).superRefine((checks, ctx) => {
      for (let index = 1; index < checks.length; index++) {
        if (checks[index - 1]! >= checks[index]!) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "checks are sorted and each is named once" });
      }
    }),
    judge: checkJudgeSchema.nullable(),
  })
  .strict();

const instrumentReleaseSchema = z
  .object({
    implementationDigest: digestSchema.nullable(),
    controls: byMedium(digestSchema),
    armed: byMedium(checkArmingSchema)
      .refine((armed) => Object.keys(armed).length > 0, "names at least one medium")
      .optional(),
  })
  .strict()
  .superRefine((entry, ctx) => {
    for (const medium of Object.keys(entry.armed ?? {})) {
      if (!Object.hasOwn(entry.controls, medium)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["controls", medium], message: "an armed medium has its control digest" });
    }
  });

/** The graph sha is checked by the pipeline test, which can read the graph constant. This mirror checks the shape. */
export const gateReleaseSchema = z
  .object({
    schemaVersion: z.literal(1),
    graphSha256: z.string().regex(/^[a-f0-9]{64}$/),
    instruments: z
      .record(z.string().regex(/^[a-z][a-z0-9-]*$/), instrumentReleaseSchema)
      .refine((instruments) => Object.keys(instruments).length > 0, "must name at least one instrument"),
  })
  .strict();

export type StudioCheckJudge = z.infer<typeof checkJudgeSchema>;
export type StudioCheckConfirmationRef = z.infer<typeof checkConfirmationRefSchema>;
export type StudioCheckArming = z.infer<typeof checkArmingSchema>;
export type StudioGateRelease = z.infer<typeof gateReleaseSchema>;

export function validateStudioGateRelease(value: unknown): StudioValidationResult<StudioGateRelease> {
  return validateWithZod(gateReleaseSchema, value);
}
