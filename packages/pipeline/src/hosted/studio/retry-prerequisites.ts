import { shotUnit, type StudioBindingState } from "./contract.ts";
import type { StudioEvaluation } from "./evaluation.ts";
import { studioApprovedShotStudy, type StudioApprovedShotStudy } from "./graph.ts";
import type { StudioReviewState } from "./review.ts";

type RetryView = {
 readonly state: StudioBindingState;
 readonly review: StudioReviewState;
 readonly evaluation?: StudioEvaluation | null;
};

/** A retry needs the current approved sketch; a take also needs the current approved still of that shot. */
export function studioRetryBlock(view: RetryView, shotId: string, kind: "still" | "take", study?: StudioApprovedShotStudy): "storyboard" | "still" | null {
 const approvedStudy = study ?? studioApprovedShotStudy({ ...view, evaluation: view.evaluation ?? null }, shotId);
 if (!approvedStudy.ok) return "storyboard";
 if (kind === "take") {
  const approved = view.state.qualified?.get("approved")?.get(shotUnit(shotId).id);
  if (approved === undefined || "unavailable" in approved) return "still";
  const still = view.state.artifacts.get(approved.artifactId);
  if (still === undefined || still.type !== "shot-still" || still.digest !== approved.digest || !still.artifactId.startsWith(`shot-still/${shotId}/`)) return "still";
 }
 return null;
}
