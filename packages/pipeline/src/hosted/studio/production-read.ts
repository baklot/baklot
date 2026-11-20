import type { ProductionPlanV3, ProductionPlanShotV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioReviewDecision } from "../../../../core/src/studio/review.ts";
import type { WorkflowStatus } from "../workflow-graph.ts";
import { studioShotAttempts, type StudioShotAttempts } from "./attempts.ts";
import { shotUnit, type StudioQualifiedEntry, type StudioRuntime } from "./contract.ts";
import { gateStatusOf, readStudioProductionView, type StudioProductionView } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioCandidate, type StudioCandidate } from "./evaluation.ts";
import { studioProductionSoundBeds, studioProductionVoiceLines, type StudioProductionSoundBed, type StudioProductionVoiceLine } from "./production-audio.ts";
import type { StudioReads } from "./views.ts";

export interface StudioProductionShotRead {
 readonly shot: ProductionPlanShotV3;
 readonly still: StudioCandidate;
 readonly take: StudioCandidate;
 readonly approvedStill: StudioQualifiedEntry | null;
 readonly acceptedTake: StudioQualifiedEntry | null;
 readonly attempts: StudioShotAttempts | null;
 readonly gates: { readonly still: WorkflowStatus | null; readonly technical: WorkflowStatus | null; readonly review: WorkflowStatus | null };
 readonly decisions: readonly StudioReviewDecision[];
}

/** A single coherent evaluation supplies every shot, rather than recomputing the run per card. */
export interface StudioProductionRead {
 readonly view: StudioProductionView;
 readonly plan: ProductionPlanV3 | null;
 readonly shots: readonly StudioProductionShotRead[];
 readonly voiceLines: readonly StudioProductionVoiceLine[];
 readonly soundBeds: readonly StudioProductionSoundBed[];
}

export async function readStudioProductionRead(rt: StudioRuntime, address: StudioAddress, reads: StudioReads): Promise<StudioProductionRead> {
 const view = await readStudioProductionView(rt.db, address, reads.release);
 if (!view.state.plan.ok) return { view, plan: null, shots: [], voiceLines: [], soundBeds: [] };
 const plan = view.state.plan.plan;
 const shots = plan.shots.map((shot): StudioProductionShotRead => {
  const unit = shotUnit(shot.id);
  const qualified = view.state.qualified;
  const candidate = view.evaluation?.candidates[unit.id];
  const graph = view.evaluation?.graph;
  const gate = (name: string): WorkflowStatus | null => graph === undefined ? null : gateStatusOf(graph, unit.id, name) ?? null;
  return {
   shot,
   still: candidate?.still ?? studioCandidate(view.state, "shot-still", shot.id),
   take: candidate?.take ?? studioCandidate(view.state, "take", shot.id),
   approvedStill: qualified?.get("approved")?.get(unit.id) ?? null,
   acceptedTake: qualified?.get("accepted")?.get(unit.id) ?? null,
   attempts: view.run === null ? null : studioShotAttempts({ state: view.state, run: view.run, review: view.review, policy: view.state.policy, shotId: shot.id }),
   gates: { still: gate("still"), technical: gate("technical"), review: gate("review") },
   decisions: view.review.versions.flatMap((record) => record.decisions.filter((decision) => decision.subject.kind === "shot" && decision.subject.shotId === shot.id)),
  };
 });
 return { view, plan, shots, voiceLines: studioProductionVoiceLines(plan), soundBeds: studioProductionSoundBeds(plan) };
}
