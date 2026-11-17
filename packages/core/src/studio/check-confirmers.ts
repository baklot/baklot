import { z } from "zod";
import { normalizedEmailSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_CHECK_CONFIRMERS_SCHEMA_SHA256 = "9a78e4399c5995a3eb077da1d212806cf7a862a53b711b69c04211d1b14f3f7d";

export const checkConfirmersSchema = z.object({
  schemaVersion: z.literal(1),
  confirmers: z.array(normalizedEmailSchema).superRefine((confirmers, ctx) => {
    const seen = new Set<string>();
    confirmers.forEach((email, index) => {
      if (seen.has(email)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: [index], message: "a confirmer is named once" });
      seen.add(email);
    });
  }).optional(),
}).strict();

export type StudioCheckConfirmers = z.infer<typeof checkConfirmersSchema>;

export function validateStudioCheckConfirmers(value: unknown): StudioValidationResult<StudioCheckConfirmers> {
  return validateWithZod(checkConfirmersSchema, value);
}

/** A missing, invalid, or empty list authorizes nobody. */
export function isStudioCheckConfirmer(value: unknown, email: string): boolean {
  const parsed = checkConfirmersSchema.safeParse(value);
  return parsed.success && (parsed.data.confirmers?.includes(email) ?? false);
}
