import { z } from "zod";
import { digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const DELIVERY_LINK_SCHEMA_SHA256 = "7502d94c05eaf039100365f80ca9364c3d2d017d8e7bf76597873d82a5fc6c3d";
const linkIdSchema = z.string().regex(/^link_[0-9a-f]{24}$/);
export const deliveryLinkHeadSchema = z.object({ format: z.literal("studio-delivery-links-head-v1"), linkIds: z.array(linkIdSchema) }).strict();
export type DeliveryLinkHead = z.infer<typeof deliveryLinkHeadSchema>;
export const deliveryLinkSchema = z.object({
  schemaVersion: z.literal(1), format: z.literal("studio-delivery-link-v1"), linkId: linkIdSchema, productionId: productionIdSchema,
  file: z.object({ key: nonEmptyStringSchema, label: nonEmptyStringSchema, digest: digestSchema, bytes: nonNegativeIntegerSchema, mediaType: nonEmptyStringSchema, generation: z.string().regex(/^[0-9]+$/), filename: nonEmptyStringSchema }).strict(),
  release: z.object({ decisionId: nonEmptyStringSchema, manifest: z.object({ revision: positiveIntegerSchema, digest: digestSchema }).strict() }).strict().nullable(),
  madeBy: z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict(), madeAt: timestampSchema, expiresAt: timestampSchema,
}).strict().superRefine((value, ctx) => {
  function visit(item: unknown, path: (string | number)[]): void {
    if (typeof item === "string" && item.startsWith("http")) ctx.addIssue({ code: z.ZodIssueCode.custom, path, message: "URLs are not stored in delivery links" });
    else if (item && typeof item === "object") for (const [key, child] of Object.entries(item)) visit(child, [...path, key]);
  }
  visit(value, []);
});
export type DeliveryLink = z.infer<typeof deliveryLinkSchema>;
export function validateDeliveryLink(value: unknown): StudioValidationResult<DeliveryLink> { return validateWithZod(deliveryLinkSchema, value); }
