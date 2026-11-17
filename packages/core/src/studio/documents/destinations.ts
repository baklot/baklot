import { z } from "zod";
import { localIdSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

/** The sha256 of contracts/studio/documents/destinations.schema.json. */
export const DESTINATIONS_SCHEMA_SHA256 = "69a48c29a09b9967da29eebbbb9c253b10e8a5d92572b0171b6d6566a14b49b5";

const destinationSchema = z.object({
  name: z.string().refine((value) => [...value].length >= 1 && [...value].length <= 80, "must be 1 to 80 characters"),
  deliverables: z.array(localIdSchema).min(1).max(16)
    .refine((ids) => new Set(ids).size === ids.length, "must be unique"),
}).strict();

/** Places and their intended deliverables, keyed by local id. */
export const destinationsSchema = z.object({
  schemaVersion: z.literal(1),
  destinations: z.record(localIdSchema, destinationSchema)
    .refine((destinations) => Object.keys(destinations).length >= 1 && Object.keys(destinations).length <= 32, "must hold 1 to 32 destinations"),
}).strict();
export type Destinations = z.infer<typeof destinationsSchema>;
export function validateDestinations(value: unknown): StudioValidationResult<Destinations> {
  return validateWithZod(destinationsSchema, value);
}
