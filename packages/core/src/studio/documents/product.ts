import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_PRODUCT_SCHEMA_SHA256 = "aaab48e972ac651da4a99b31bf41ad7e0d65aafcb78c08edbe577de81b05ce50";

const dimensionsSchema = z.object({ widthMm: z.number().positive(), heightMm: z.number().positive(), depthMm: z.number().positive() }).strict();
const modelSchema = z.object({
  digest: digestSchema,
  format: z.literal("glb"),
  origin: z.enum(["client_file", "generated"]),
  generator: z.object({ provider: nonEmptyStringSchema, model: nonEmptyStringSchema, operationId: nonEmptyStringSchema }).strict().optional(),
  measured: dimensionsSchema,
}).strict().superRefine((model, ctx) => {
  if ((model.origin === "generated") !== (model.generator !== undefined)) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["generator"], message: "Generator details are required exactly for generated models" });
  }
});

export const productSchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(["client", "campaign", "production"]),
  id: localIdSchema,
  name: nonEmptyStringSchema,
  size: z.object({
    widthMm: z.number().positive(), heightMm: z.number().positive(), depthMm: z.number().positive(),
    tolerancePercent: z.number().positive().max(50), source: nonEmptyStringSchema,
  }).strict(),
  model: modelSchema.nullable(),
  photos: z.array(z.object({ digest: digestSchema, view: z.enum(["front", "back", "left", "right", "top", "three_quarter"]) }).strict()),
  finishes: z.array(z.object({ name: nonEmptyStringSchema, hex: z.string().regex(/^#[0-9A-F]{6}$/) }).strict()),
  mustShow: z.array(nonEmptyStringSchema),
  neverShow: z.array(nonEmptyStringSchema),
}).strict();

export type Product = z.infer<typeof productSchema>;
export function validateProduct(value: unknown): StudioValidationResult<Product> {
  return validateWithZod(productSchema, value);
}
