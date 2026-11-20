import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioRetiredStudy } from "./board-index-record.ts";

/** A digest is permitted when a visible media reference to it is not a retired or prohibited study. */
export function studioHasVisibleUnretiredMedia(
  value: unknown,
  digest: string,
  retired: readonly StudioRetiredStudy[],
  prohibitions: readonly ProductionPlanV3["prohibitions"][number][] | null,
): boolean {
  if (Array.isArray(value)) return value.some((item) => studioHasVisibleUnretiredMedia(item, digest, retired, prohibitions));
  if (value === null || typeof value !== "object") return false;
  const item = value as Record<string, unknown>;
  if (item.digest === digest && typeof item.artifactId === "string" && typeof item.revision === "number" && typeof item.url === "string" && typeof item.kind === "string") {
    const isRetired = retired.some((entry) => entry.study.artifactId === item.artifactId && entry.study.revision === item.revision && entry.study.digest === digest);
    const shot = /^board-study\/([A-Za-z0-9][A-Za-z0-9._-]*)$/.exec(item.artifactId)?.[1];
    const prohibited = shot !== undefined && (prohibitions === null || prohibitions.some((entry) => entry.kind === "generated_imagery" && (entry.scope === "production" || entry.shotId === shot)));
    if (!isRetired && !prohibited) return true;
  }
  return Object.values(item).some((entry) => studioHasVisibleUnretiredMedia(entry, digest, retired, prohibitions));
}
