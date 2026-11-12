import { z } from "zod";
import { localIdSchema, nonEmptyStringSchema, positiveIntegerSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/beats.schema.json. The mirror agreement test checks this pin. */
export const BEATS_SCHEMA_SHA256 = "4d83647abf4486c836a61bf2e818286b86e782d48310fc91054f37aedc626d62";

const beatSchema = z
  .object({
    id: localIdSchema,
    order: positiveIntegerSchema,
    purpose: nonEmptyStringSchema,
  })
  .strict();

/**
 * The beat map (station 13, phase 4). Cross-item invariant in this document: beat ids are unique, and order values are
 * unique. The schema also says the order values run 1 to n. That needs the complete beat map, so the compile checks it,
 * not this mirror: the committed valid fixtures are subsets that keep their episode positions (orders 44 to 49), and
 * they must pass the mirror.
 */
export const beatsSchema = z
  .object({
    schemaVersion: z.literal(1),
    beats: z.array(beatSchema).min(1),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const ids = new Set<string>();
    const orders = new Set<number>();
    doc.beats.forEach((beat, index) => {
      if (ids.has(beat.id)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["beats", index, "id"], message: "duplicates an earlier beat" });
      }
      ids.add(beat.id);
      if (orders.has(beat.order)) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["beats", index, "order"], message: "duplicates an earlier beat's order" });
      }
      orders.add(beat.order);
    });
  });

export type Beats = z.infer<typeof beatsSchema>;

export function validateBeats(value: unknown): StudioValidationResult<Beats> {
  return validateWithZod(beatsSchema, value);
}
