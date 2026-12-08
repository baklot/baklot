import { studioShotExtraField } from "./studio-generation-fields.ts";

/** Request limits supplied by the linked pack, not an engine model catalog. */
export interface OxenVideoModelFacts {
  readonly id: string;
  readonly minSeconds: number;
  readonly maxSeconds: number;
  readonly resolutions: readonly string[] | null;
  readonly seedParameter: boolean;
}

const RESOLUTION_LABELS: Readonly<Record<number, string>> = { 360: "360p", 480: "480p", 720: "720p", 768: "768p", 1080: "1080p", 1440: "2k", 2160: "4k" };

export function oxenResolutionOf(model: string, height: number, models: readonly OxenVideoModelFacts[]): string | undefined {
  const facts = models.find((candidate) => candidate.id === model);
  if (facts === undefined || facts.resolutions === null) return undefined;
  return RESOLUTION_LABELS[height] ?? `${height}p`;
}

export interface OxenRequestShapeDraft {
  readonly kind?: string;
  readonly operationClass?: string;
  readonly startFrame?: unknown;
  readonly frames?: number | null;
  readonly fps?: number | null;
  readonly height?: number;
}
export type OxenRequestShapeResult = { readonly usable: true } | { readonly usable: false; readonly reason: "operationClass" | "requestKind" | "extraFields" | "videoModel" | "startFrame" | "durationSeconds" | "resolution" };

export function oxenRequestShape(offer: { readonly model: string; readonly operationClass?: string }, draft: OxenRequestShapeDraft, models: readonly OxenVideoModelFacts[]): OxenRequestShapeResult {
  if (offer.operationClass !== undefined && draft.operationClass !== undefined && offer.operationClass !== draft.operationClass) return { usable: false, reason: "operationClass" };
  if ((offer.operationClass ?? draft.operationClass) !== "shot-video") return { usable: false, reason: "operationClass" };
  if (draft.kind !== undefined) return { usable: false, reason: "requestKind" };
  if (studioShotExtraField(draft) !== null) return { usable: false, reason: "extraFields" };
  const facts = models.find((item) => item.id === offer.model);
  if (!facts) return { usable: false, reason: "videoModel" };
  if (draft.startFrame == null) return { usable: false, reason: "startFrame" };
  const seconds = (draft.frames ?? 0) / (draft.fps ?? 0);
  if (!Number.isInteger(seconds) || seconds < facts.minSeconds || seconds > facts.maxSeconds) return { usable: false, reason: "durationSeconds" };
  if (facts.resolutions !== null) {
    const resolution = oxenResolutionOf(offer.model, draft.height ?? 0, models);
    if (!resolution || !facts.resolutions.some((item) => item.toLowerCase() === resolution.toLowerCase())) return { usable: false, reason: "resolution" };
  }
  return { usable: true };
}
