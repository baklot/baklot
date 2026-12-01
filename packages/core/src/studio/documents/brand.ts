import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_BRAND_SCHEMA_SHA256 = "93d75ce96b15ed143e73e591a76e87c1bffd3596fb37e280dbf36802faf92c0a";

const hexSchema = z.string().regex(/^#[0-9A-F]{6}$/);
const markSchema = z.object({
  id: localIdSchema,
  name: nonEmptyStringSchema,
  vector: z.object({ digest: digestSchema, mediaType: z.literal("image/svg+xml") }).strict(),
  raster: z.object({ digest: digestSchema, mediaType: z.literal("image/png") }).strict().optional(),
  backgrounds: z.array(nonEmptyStringSchema).min(1),
  minWidthPx: positiveIntegerSchema,
  clearSpace: nonEmptyStringSchema,
  colour: nonEmptyStringSchema.optional(),
}).strict();

export const brandSchema = z.object({
  schemaVersion: z.literal(1),
  scope: z.enum(["client", "project"]),
  marks: z.array(markSchema).min(1),
  palette: z.array(z.object({ name: nonEmptyStringSchema, hex: hexSchema, use: nonEmptyStringSchema }).strict()).min(1),
  type: z.array(z.object({ name: nonEmptyStringSchema, role: nonEmptyStringSchema, licenceEvidence: digestSchema }).strict()),
  rules: z.array(nonEmptyStringSchema),
  guide: z.object({ digest: digestSchema }).strict().optional(),
}).strict().superRefine((brand, ctx) => {
  const ids = new Set<string>();
  brand.marks.forEach((mark, i) => {
    if (ids.has(mark.id)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["marks", i, "id"], message: "Mark ids must be unique" });
    ids.add(mark.id);
  });
  const names = new Set<string>();
  brand.palette.forEach((color, i) => {
    if (names.has(color.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["palette", i, "name"], message: "Palette names must be unique" });
    names.add(color.name);
  });
  brand.marks.forEach((mark, i) => mark.backgrounds.forEach((background, j) => {
    if (!names.has(background)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["marks", i, "backgrounds", j], message: "Background must name a palette entry" });
  }));
  brand.marks.forEach((mark, i) => {
    if (mark.colour !== undefined && !names.has(mark.colour)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["marks", i, "colour"], message: "Colour must name a palette entry" });
  });
});

export type Brand = z.infer<typeof brandSchema>;
export function validateBrand(value: unknown): StudioValidationResult<Brand> {
  return validateWithZod(brandSchema, value);
}
