import { z } from "zod";
import { artifactRefSchema, digestSchema } from "../../../../core/src/studio/common.ts";

/**
 * The measurement of one animatic render and the evidence shape the animatic instrument reads. They live here, apart from
 * the instrument, so the record that carries them (animatic-record.ts) stays outside the instrument registry's closure:
 * the production port's types must not reach an instrument module.
 */
export const studioAnimaticMeasurementSchema = z.object({
  format: z.literal("studio-animatic-measurement-v1"),
  animatic: artifactRefSchema,
  plan: z.object({ revision: z.number().int().positive(), digest: digestSchema, frames: z.number().int().positive(), fps: z.number().finite().positive() }).strict(),
  frames: z.number().int().nonnegative(),
  fps: z.number().finite().positive(),
  endGapFrames: z.number().int(),
  integratedLufs: z.number().finite(),
  truePeakDbtp: z.number().finite(),
  lines: z.array(z.object({ lineId: z.string().min(1), startFrame: z.number().int().nonnegative(), endFrame: z.number().int().positive(), meanVolumeDb: z.number().finite() }).strict()),
  bundleDigest: digestSchema,
  commands: z.array(z.object({ id: z.string().min(1), line: z.string().min(1), inputs: z.array(z.string().min(1)), outputSha256: digestSchema }).strict()).min(1),
}).strict();
export type StudioAnimaticMeasurement = z.infer<typeof studioAnimaticMeasurementSchema>;

/**
 * Files the timeline names that the media store holds under their digest. A file listed here is verified by its
 * digest alone: the store checks the bytes when it takes them, so the gate need not read a bundle's media again.
 */
export type StudioAnimaticStoredMedia = Readonly<Record<string, { readonly digest: string; readonly bytes: number }>>;

export type StudioAnimaticEvidence = {
  readonly measurement: unknown;
  readonly planRevision: number;
  readonly timelineBytes: Uint8Array;
  readonly mediaBytes: Readonly<Record<string, Uint8Array>>;
  readonly storedMedia?: StudioAnimaticStoredMedia | undefined;
};
