import { z } from "zod";
import { dateSchema, nonEmptyStringSchema, providerIdSchema } from "./studio/common.ts";
import { validateWithZod } from "./studio/validation.ts";

export interface AffiliateLink {
  readonly link: string;
  readonly program: string;
  readonly enrolledOn: string;
  readonly attribution?: string | undefined;
}

const affiliateLink = z.object({
  link: z.string().regex(/^https:\/\//),
  program: nonEmptyStringSchema,
  enrolledOn: dateSchema,
  attribution: nonEmptyStringSchema.optional(),
}).strict();
const registry = z.object({ schemaVersion: z.literal(1), links: z.record(providerIdSchema, affiliateLink.nullable()) }).strict();
export function validateAffiliateLinks(value: unknown) { return validateWithZod(registry, value); }
