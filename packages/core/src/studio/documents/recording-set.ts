import { z } from "zod";
import { artifactRefSchema, localIdSchema } from "../common.ts";
import { validateWithZod, type StudioValidationResult } from "../validation.ts";

export const RECORDING_SET_SCHEMA_SHA256 = "4a503397bc98edf2552e246f0e2b4d1ecd71a9e2de35dcf49b128201b8f776d9";
export const recordingSetSchema = z.object({
  schemaVersion: z.literal(1),
  items: z.array(z.object({ recordingId: localIdSchema, file: artifactRefSchema.nullable() }).strict()),
}).strict();
export type RecordingSet = z.infer<typeof recordingSetSchema>;
export function validateRecordingSet(value: unknown): StudioValidationResult<RecordingSet> {
  return validateWithZod(recordingSetSchema, value);
}
