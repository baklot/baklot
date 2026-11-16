import { z } from "zod";
import { nonEmptyStringSchema, principalSchema, productionIdSchema, timestampSchema, type Principal } from "./common.ts";
import { briefSchema } from "./documents/brief.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const STUDIO_COMMISSION_SCHEMA_SHA256 = "623b55d5f51e15a345df6183439497e48c8c563782e96318cf406d2b8c980cba";

export const studioCommissionSchema = z.object({
  schemaVersion: z.literal(1),
  productionId: productionIdSchema,
  title: nonEmptyStringSchema,
  form: briefSchema.shape.form,
  medium: z.enum(["picture", "audio"]),
  story: briefSchema.shape.story,
  container: z.enum(["standalone", "campaign", "episode"]),
  ask: nonEmptyStringSchema.refine((value) => [...value].length <= 2000, "must be at most 2,000 characters"),
  createdAt: timestampSchema,
  createdBy: principalSchema.refine((value): value is Extract<Principal, { kind: "person" }> => value.kind === "person", "must be a person"),
}).strict().superRefine((commission, ctx) => {
  if (commission.form === "podcast" && commission.medium !== "audio") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["medium"], message: "a podcast is sound only" });
  }
  if (commission.container === "campaign" && commission.form !== "commercial") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["container"], message: "a campaign is commercial" });
  }
  if (commission.container === "standalone" && commission.form !== "film" && commission.form !== "commercial") {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["container"], message: "a standalone production is a film or commercial" });
  }
});

export type StudioCommission = z.infer<typeof studioCommissionSchema>;

export function validateStudioCommission(value: unknown): StudioValidationResult<StudioCommission> {
  return validateWithZod(studioCommissionSchema, value);
}
