import type { ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";

/**
 * Why a shot has no sketch, in the prohibition's own words: the production's imagery ban and the shot's own. The sentence
 * about type and shapes is a diagram's reason and is added only for a shot that is a diagram, so a live-action shot kept
 * out of the sketches is never described as drawn from shapes. Null for a shot that may be sketched.
 */
export function boardExclusion(shot: Pick<ShotContract, "prohibitions" | "visualStatus">, productionDetails: readonly string[]): string | null {
  const own = shot.prohibitions.filter((item) => item.kind === "generated_imagery").map((item) => item.detail);
  const details = [...new Set([...productionDetails, ...own])];
  if (details.length === 0) return null;
  const reason = details.join("; ");
  return `No sketch. Prohibited: ${reason}${/[.!?]$/.test(reason) ? "" : "."}${shot.visualStatus === "deterministic diagram" ? " This shot is drawn from set type and shapes." : ""}`;
}
