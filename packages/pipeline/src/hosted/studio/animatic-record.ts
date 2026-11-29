import { createHash } from "node:crypto";
import { z } from "zod";
import { digestSchema } from "../../../../core/src/studio/common.ts";
import { studioAgentWorkStartedBySchema } from "../../../../core/src/studio/agent-work.ts";
import { reviewSourceSchema } from "../../../../core/src/studio/review-media.ts";
import { hostedProductionPath } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { studioArtifactRevisionPath } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { studioAnimaticMeasurementSchema, type StudioAnimaticEvidence } from "./animatic-measurement.ts";

/**
 * What the gate needs to judge an animatic: the measurement taken from its render, the OTIO timeline file it names, and
 * the files that timeline refers to. The record sits beside the `animatic` revision, as the board index sits beside the
 * board, so the binding state carries it with no read of the media store.
 */
export const STUDIO_ANIMATIC_EVIDENCE_FORMAT = "studio-animatic-evidence-v1";
/** The timeline file travels inside its record, which a state document bounds. */
export const STUDIO_ANIMATIC_TIMELINE_MAX_BYTES = 192 * 1024;

const MEDIA_PATH = /^media\/[a-f0-9]{64}\.(mp4|mp3|wav|flac|m4a|json|png|jpg)$/;
const fileSchema = z.object({ digest: digestSchema, bytes: z.number().int().positive(), mediaType: z.string().min(1).max(200) }).strict();
export const studioListeningCueSheetSchema = z.object({
  rate: z.number().int().min(8000).max(192000),
  totalSamples: z.number().int().positive().safe(),
  lines: z.array(z.object({
    lineId: z.string().min(1), recordingId: z.string().min(1),
    startSample: z.number().int().nonnegative().safe(), endSample: z.number().int().positive().safe(),
  }).strict()),
  relations: z.array(z.object({
    from: z.string().min(1), to: z.string().min(1), relation: z.enum(["none", "j_cut", "l_cut", "continuous_bed"]),
    overlapSamples: z.number().int().nonnegative().safe(), atSample: z.number().int().nonnegative().safe(),
  }).strict()),
}).strict().superRefine((sheet, ctx) => {
  const ids = new Set<string>();
  for (const [index, line] of sheet.lines.entries()) {
    if (ids.has(line.lineId) || line.startSample >= line.endSample || line.endSample > sheet.totalSamples) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["lines", index], message: "line identity or sample range is invalid" });
    ids.add(line.lineId);
  }
  for (const [index, relation] of sheet.relations.entries()) {
    if (relation.atSample >= sheet.totalSamples || ((relation.relation === "j_cut" || relation.relation === "l_cut") !== (relation.overlapSamples > 0))) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["relations", index], message: "relation timing is invalid" });
  }
});
export type StudioListeningCueSheet = z.infer<typeof studioListeningCueSheetSchema>;

export const studioAnimaticEvidenceSchema = z.object({
  format: z.literal(STUDIO_ANIMATIC_EVIDENCE_FORMAT),
  planRevision: z.number().int().positive(),
  measurement: studioAnimaticMeasurementSchema,
  /** The OTIO timeline file, UTF-8 JSON. Its sha256 is the `animatic` revision's digest. */
  timeline: z.string().min(2),
  /** Every file the timeline names, taken into the media store under its digest before the revision was written. */
  media: z.record(z.string(), fileSchema),
  /** The render the measurement was taken from, and the picture and sound it made. */
  audio: z.object({ cueSheet: studioListeningCueSheetSchema, reviewSource: reviewSourceSchema, deliveryDirectionApplied: z.literal(false).optional(), startedBy: studioAgentWorkStartedBySchema.optional() }).strict().optional(),
  render: z.object({ renderId: z.string().regex(/^render_[0-9a-f]{32}$/), program: fileSchema }).strict(),
}).strict();
export type StudioAnimaticEvidenceRecord = z.infer<typeof studioAnimaticEvidenceSchema>;

export function studioAnimaticEvidencePath(address: StudioAddress, revision: number): string {
  return `${studioArtifactRevisionPath(address.accountId, address.productionId, "animatic", revision)}/animaticEvidence/current`;
}

/**
 * The pointer to the animatic's render in flight: the one document the maker keeps between asking for a render and
 * recording its result. The work index reads whether it exists (a production with one is still open work); nothing else
 * outside the maker reads it.
 */
export function studioAnimaticWorkPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/animaticWork/current`;
}

/** The record is authoritative only when its timeline hashes to the revision's digest and every file path names its digest. */
export function parseStudioAnimaticEvidence(value: unknown, digest: string): StudioAnimaticEvidenceRecord {
  const parsed = studioAnimaticEvidenceSchema.safeParse(value);
  if (!parsed.success) throw new StateValueIntegrityError("animatic evidence is invalid");
  const record = parsed.data;
  const timeline = new TextEncoder().encode(record.timeline);
  if (timeline.byteLength > STUDIO_ANIMATIC_TIMELINE_MAX_BYTES || `sha256:${createHash("sha256").update(timeline).digest("hex")}` !== digest
    || record.measurement.animatic.digest !== digest || record.measurement.bundleDigest !== digest) {
    throw new StateValueIntegrityError("animatic evidence does not match its revision");
  }
  for (const [path, file] of Object.entries(record.media)) {
    if (!MEDIA_PATH.test(path) || path.slice("media/".length, "media/".length + 64) !== file.digest.slice("sha256:".length)) {
      throw new StateValueIntegrityError("animatic evidence names a file that does not match its digest");
    }
  }
  return record;
}

export async function readStudioAnimaticEvidence(reader: StudioReader, address: StudioAddress, revision: number, digest: string): Promise<StudioAnimaticEvidenceRecord | null> {
  const raw = await reader.get<unknown>(studioAnimaticEvidencePath(address, revision));
  return raw === null ? null : parseStudioAnimaticEvidence(raw, digest);
}

/** The shape the instrument reads: the timeline as bytes, and the files the store holds. */
export function studioAnimaticInstrumentEvidence(record: StudioAnimaticEvidenceRecord): StudioAnimaticEvidence {
  return {
    measurement: record.measurement,
    planRevision: record.planRevision,
    timelineBytes: new TextEncoder().encode(record.timeline),
    mediaBytes: {},
    storedMedia: Object.fromEntries(Object.entries(record.media).map(([path, file]) => [path, { digest: file.digest, bytes: file.bytes }])),
  };
}
