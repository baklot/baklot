import { z } from "zod";
import { digestSchema, localIdSchema, nonEmptyStringSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const STUDIO_BRAND_SCHEMA_SHA256 = "af3e648c543d4e3d4114d3863215eb44d1a6f4ed266573aa54f6b126424d4ab6";

const hexSchema = z.string().regex(/^#[0-9A-F]{6}$/);
const markSchema = z.object({
  id: localIdSchema,
  name: nonEmptyStringSchema,
  vector: z.object({ digest: digestSchema, mediaType: z.literal("image/svg+xml") }).strict(),
  raster: z.object({ digest: digestSchema, mediaType: z.literal("image/png") }).strict().optional(),
  backgrounds: z.array(nonEmptyStringSchema).min(1),
  minWidthPx: positiveIntegerSchema,
  clearSpace: nonEmptyStringSchema,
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
});

export type Brand = z.infer<typeof brandSchema>;
export function validateBrand(value: unknown): StudioValidationResult<Brand> {
  return validateWithZod(brandSchema, value);
}
