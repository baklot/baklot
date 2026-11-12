import { z } from "zod";
import { controlMediumSchema, digestSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

/** The sha256 of contracts/studio/gate-release.schema.json. The mirror agreement test checks this pin. */
export const STUDIO_GATE_RELEASE_SCHEMA_SHA256 = "eef7133a7958d414d2ce7ef9a56679a036bfe17b2cd80a7e05cd7224cdd0ee1c";

const controlMediumKeys: readonly string[] = controlMediumSchema.options;

const instrumentReleaseSchema = z
  .object({
    implementationDigest: digestSchema.nullable(),
    controls: z.record(z.string(), digestSchema).superRefine((controls, ctx) => {
      for (const medium of Object.keys(controls)) {
        if (!controlMediumKeys.includes(medium)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [medium], message: "is not a control medium" });
      }
    }),
  })
  .strict();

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

export type StudioGateRelease = z.infer<typeof gateReleaseSchema>;

export function validateStudioGateRelease(value: unknown): StudioValidationResult<StudioGateRelease> {
  return validateWithZod(gateReleaseSchema, value);
}
