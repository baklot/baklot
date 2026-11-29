import { shotUnit, type StudioBindingState } from "../contract.ts";

/**
 * Where a stitched passage's segment gets its still (L-IJ 3.3): segment k after the first starts on the last frame of segment k-1's
 * accepted take. `null` for a shot that is not a later segment of a stitched passage (it makes its still as any shot does), and an
 * `unavailable` reason while the previous segment has no accepted take: the still waits, it is not made from anything else.
 */
export type StudioPassageStillSource =
  | { readonly kind: "previous_take"; readonly fromShotId: string; readonly take: { readonly artifactId: string; readonly digest: string } }
  | { readonly unavailable: string };

export function passageStillSource(state: StudioBindingState, shotId: string): StudioPassageStillSource | null {
  if (!state.plan.ok) return null;
  for (const passage of state.plan.plan.passages) {
    if (passage.construction !== "stitched") continue;
    const at = passage.segments.indexOf(shotId);
    if (at < 1) continue;
    const fromShotId = passage.segments[at - 1]!;
    const entry = state.qualified?.get("accepted")?.get(shotUnit(fromShotId).id);
    if (entry === undefined || "unavailable" in entry) return { unavailable: `${fromShotId} has no accepted take for ${shotId} to start on` };
    return { kind: "previous_take", fromShotId, take: { artifactId: entry.artifactId, digest: entry.digest } };
  }
  return null;
}
