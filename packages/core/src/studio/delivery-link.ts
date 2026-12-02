import { z } from "zod";
import { digestSchema, nonEmptyStringSchema, nonNegativeIntegerSchema, opaqueAccountIdSchema, positiveIntegerSchema, productionIdSchema, timestampSchema } from "./common.ts";
import { validateWithZod, type StudioValidationResult } from "./validation.ts";

export const DELIVERY_LINK_SCHEMA_SHA256 = "9611556b65153a824156f33f5b11e81151edc78e0728ec5cb53bc9999664dc1a";
/** The most links one production's head can name. */
export const DELIVERY_LINK_HEAD_MAX = 2000;
const linkIdSchema = z.string().regex(/^link_[0-9a-f]{24}$/);
export const deliveryLinkHeadSchema = z.object({ format: z.literal("studio-delivery-links-head-v1"), linkIds: z.array(linkIdSchema).max(DELIVERY_LINK_HEAD_MAX) }).strict();
export type DeliveryLinkHead = z.infer<typeof deliveryLinkHeadSchema>;
/** `master:<deliverableId>`, `captions:<deliverableId>`, `transcript:<deliverableId>`, `chapters:<deliverableId>`, `handoff` or `export:<workId>`. */
export const deliveryLinkFileKeySchema = z.string().regex(/^(?:(?:master|captions|transcript|chapters):[A-Za-z0-9][A-Za-z0-9._-]*|handoff|export:dw_[0-9a-f]{64})$/);
const personSchema = z.object({ kind: z.literal("person"), accountId: opaqueAccountIdSchema }).strict();
export const deliveryLinkSchema = z.object({
  schemaVersion: z.literal(1), format: z.literal("studio-delivery-link-v1"), linkId: linkIdSchema, productionId: productionIdSchema,
  file: z.object({ key: deliveryLinkFileKeySchema, label: nonEmptyStringSchema, digest: digestSchema, bytes: nonNegativeIntegerSchema, mediaType: nonEmptyStringSchema, generation: z.string().regex(/^[0-9]+$/), filename: nonEmptyStringSchema }).strict(),
  release: z.object({ decisionId: nonEmptyStringSchema, manifest: z.object({ revision: positiveIntegerSchema, digest: digestSchema }).strict() }).strict().nullable(),
  export: z.object({ number: positiveIntegerSchema, workId: z.string().regex(/^dw_[0-9a-f]{64}$/) }).strict().nullable(),
  madeBy: personSchema, madeAt: timestampSchema, expiresAt: timestampSchema,
  revoked: z.object({ at: timestampSchema, by: personSchema }).strict().nullable(),
}).strict().superRefine((value, ctx) => {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: z.ZodIssueCode.custom, path, message });
  if ((value.release === null) === (value.export === null)) issue(["export"], "exactly one of release and export must be set");
  const exported = value.file.key.startsWith("export:");
  if (exported && value.export === null) issue(["export"], "an export key needs its export");
  if (!exported && value.export !== null) issue(["export"], "only an export key may name an export");
  if (exported && value.export !== null && value.file.key !== `export:${value.export.workId}`) issue(["file", "key"], "the export key must name the export's work");
  function visit(item: unknown, path: (string | number)[]): void {
    if (typeof item === "string" && item.startsWith("http")) issue(path, "URLs are not stored in delivery links");
    else if (item && typeof item === "object") for (const [key, child] of Object.entries(item)) visit(child, [...path, key]);
  }
  visit(value, []);
});
export type DeliveryLink = z.infer<typeof deliveryLinkSchema>;
export function validateDeliveryLink(value: unknown): StudioValidationResult<DeliveryLink> { return validateWithZod(deliveryLinkSchema, value); }
