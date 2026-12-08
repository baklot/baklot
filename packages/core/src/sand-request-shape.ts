import type { CatalogEntry } from "./provider-catalog-entry.ts";
import { studioShotExtraField } from "./studio-generation-fields.ts";

/** Pilot wire: https://platform.sand.ai/docs/ark-generations/ */
export interface SandRequestShapeDraft {
  readonly kind?: string;
  readonly operationClass?: string;
  readonly startFrame?: unknown;
  readonly width?: number;
  readonly height?: number;
  readonly aspect?: string;
  readonly fps?: number | null;
  readonly frames?: number | null;
  readonly durationSeconds?: number | null;
  readonly audioMode?: string | null;
}

export type SandRequestShapeResult = { readonly usable: true } | { readonly usable: false; readonly reason: string };

/** Only admit the documented, silent first-frame pilot when the catalog also supports the request. */
export function sandRequestShape(entry: CatalogEntry, draft: SandRequestShapeDraft): SandRequestShapeResult {
  if (entry.provider !== "sand" || entry.model !== "magi-2" || !entry.operationClasses.includes("shot-video")) return { usable: false, reason: "videoModel" };
  if (draft.operationClass !== "shot-video") return { usable: false, reason: "operationClass" };
  if (draft.kind !== undefined) return { usable: false, reason: "requestKind" };
  if (studioShotExtraField(draft) !== null) return { usable: false, reason: "extraFields" };
  if (draft.startFrame == null) return { usable: false, reason: "startFrame" };
  if (draft.width !== 1920 || draft.height !== 1080 || draft.aspect !== "16:9") return { usable: false, reason: "resolution" };
  if (draft.audioMode !== "none") return { usable: false, reason: "audioMode" };
  if (draft.fps !== 25 || !Number.isSafeInteger(draft.frames) || draft.frames == null) return { usable: false, reason: "fps" };
  const seconds = draft.frames / draft.fps;
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 30 || draft.durationSeconds !== seconds) return { usable: false, reason: "durationSeconds" };
  const { durationSeconds, aspectRatios, resolutions } = entry.limits;
  if (!("value" in durationSeconds) || seconds < durationSeconds.value.min || seconds > durationSeconds.value.max) return { usable: false, reason: "durationSeconds" };
  if (!("value" in aspectRatios) || !aspectRatios.value.includes("16:9")) return { usable: false, reason: "aspectRatio" };
  if (!("value" in resolutions) || !resolutions.value.some(({ width, height }) => width === draft.width && height === draft.height)) return { usable: false, reason: "resolution" };
  return { usable: true };
}
