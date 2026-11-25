import type { ProductionPlanV3, ProductionPlanShotV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioEscalationApplied } from "../../../../core/src/studio/escalation-applied.ts";
import type { StudioReviewDecision } from "../../../../core/src/studio/review.ts";
import type { WorkflowStatus } from "../workflow-graph.ts";
import { loadStudioAppliedEscalations } from "./applied-escalations.ts";
import { studioShotAttempts, type StudioShotAttempts } from "./attempts.ts";
import { shotUnit, type StudioArtifactSnapshot, type StudioQualifiedEntry, type StudioRuntime } from "./contract.ts";
import { gateStatusOf, readStudioProductionView, type StudioProductionView } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioCandidate, type StudioCandidate } from "./evaluation.ts";
import { studioProductionSoundBeds, studioProductionVoiceLines, type StudioProductionSoundBed, type StudioProductionVoiceLine } from "./production-audio.ts";
import { readStudioProductionChecks, type StudioShotCheck } from "./production-checks.ts";
import type { StudioReviewState } from "./review.ts";
import type { StudioReads } from "./views.ts";

/**
 * The take a person's choice to hold the approved still or cut licensed footage made. `in_flight`: it is the shot's current take
 * and no check and no person has failed it, so the shot is not owed another call. `failed`: it is current and was failed or sent
 * back. `gone`: it is not the shot's current take any more.
 */
export interface StudioProductionTransform {
 readonly decisionId: string;
 readonly kind: "still_frame" | "stock";
 readonly takeArtifactId: string;
 readonly state: "in_flight" | "failed" | "gone";
}

/** A round of takes judged this take and holds a reject on the shot, with or without a note. */
export function takeRejectedByRound(review: StudioReviewState, shotId: string, takeDigest: string): boolean {
 return review.versions.some((record) => record.version.stage === "take"
  && (record.version.round?.items.some((item) => item.shotId === shotId && "takeDigest" in item && item.takeDigest === takeDigest) ?? false)
  && record.decisions.some((decision) => decision.decision === "reject" && decision.subject.kind === "shot" && decision.subject.shotId === shotId));
}

/** A round of stills judged this still and holds a reject on the shot. A round of takes also names a still: only a still round judges it. */
export function stillRejectedByRound(review: StudioReviewState, shotId: string, stillDigest: string): boolean {
 return review.versions.some((record) => {
  if (record.version.stage !== "still") return false;
  const judged = record.version.round?.items.some((item) => item.shotId === shotId && "stillDigest" in item && item.stillDigest === stillDigest) ?? false;
  return judged && record.decisions.some((decision) => decision.decision === "reject" && decision.subject.kind === "shot" && decision.subject.shotId === shotId);
 });
}

/**
 * Whether the shot's current still or take still waits on a person: it passed its free checks, no round sent it back, and nobody
 * accepted it. Used tries stop more generation. They never take a passing candidate away from its review.
 */
export function candidateAwaitsReview(review: StudioReviewState, item: StudioProductionShotRead, context: "still" | "take"): boolean {
 if (context === "still") {
  const unapproved = item.approvedStill === null || !("artifactId" in item.approvedStill);
  return item.still.ok && item.still.current && unapproved && item.gates.still === "waiting_human" && !stillRejectedByRound(review, item.shot.id, item.still.digest);
 }
 const unaccepted = item.acceptedTake === null || !("artifactId" in item.acceptedTake);
 return item.take.ok && item.take.current && unaccepted && item.gates.technical === "passed" && item.gates.review !== "failed" && !takeRejectedByRound(review, item.shot.id, item.take.digest);
}

function transformOf(applied: readonly StudioEscalationApplied[], shotId: string, take: StudioCandidate, gates: StudioProductionShotRead["gates"], review: StudioReviewState): StudioProductionTransform | null {
 let last: StudioEscalationApplied | undefined;
 for (const marker of applied) {
  if (marker.shotId !== shotId || marker.outcome.kind !== "execute_substitution" || "model" in marker.outcome) continue;
  if (last === undefined || marker.appliedAt > last.appliedAt || (marker.appliedAt === last.appliedAt && marker.decisionId > last.decisionId)) last = marker;
 }
 if (last === undefined || last.outcome.kind !== "execute_substitution" || (last.outcome.substitution !== "still_frame" && last.outcome.substitution !== "stock")) return null;
 const takeArtifactId = `take/${shotId}/${last.afterAttempt + 1}`;
 const current = take.ok && take.current && take.artifactId === takeArtifactId;
 const failed = current && (gates.technical === "failed" || gates.review === "failed" || takeRejectedByRound(review, shotId, take.digest));
 return { decisionId: last.decisionId, kind: last.outcome.substitution, takeArtifactId, state: !current ? "gone" : failed ? "failed" : "in_flight" };
}

export interface StudioProductionShotRead {
 readonly shot: ProductionPlanShotV3;
 readonly still: StudioCandidate;
 readonly take: StudioCandidate;
 readonly stillHistory: readonly StudioArtifactSnapshot[];
 readonly approvedStill: StudioQualifiedEntry | null;
 readonly acceptedTake: StudioQualifiedEntry | null;
 readonly attempts: StudioShotAttempts | null;
 /** The take the newest held-still or licensed-footage choice made, or null when the shot has none. */
 readonly transform: StudioProductionTransform | null;
 readonly gates: { readonly still: WorkflowStatus | null; readonly technical: WorkflowStatus | null; readonly review: WorkflowStatus | null };
 readonly checks: readonly StudioShotCheck[];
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
 const applied = await loadStudioAppliedEscalations(rt.db, address, view.review);
 const checks = await readStudioProductionChecks(rt, address, view);
 const decisions = new Map<string, StudioReviewDecision[]>();
 for (const record of view.review.versions) for (const decision of record.decisions) {
  if (decision.subject.kind !== "shot") continue;
  const items = decisions.get(decision.subject.shotId) ?? [];
  items.push(decision);
  decisions.set(decision.subject.shotId, items);
 }
 const history = new Map<string, StudioArtifactSnapshot[]>();
 for (const artifact of view.state.artifacts.values()) {
  if (artifact.type !== "shot-still") continue;
  const parts = artifact.artifactId.split("/");
  if (parts.length !== 3 || !parts[1] || !/^[1-9][0-9]*$/.test(parts[2] ?? "")) continue;
  const items = history.get(parts[1]) ?? [];
  items.push(artifact);
  history.set(parts[1], items);
 }
 for (const items of history.values()) items.sort((a, b) => Number(a.artifactId.split("/")[2]) - Number(b.artifactId.split("/")[2]));
 const shots = plan.shots.map((shot): StudioProductionShotRead => {
  const unit = shotUnit(shot.id);
  const qualified = view.state.qualified;
  const candidate = view.evaluation?.candidates[unit.id];
  const graph = view.evaluation?.graph;
  const gate = (name: string): WorkflowStatus | null => graph === undefined ? null : gateStatusOf(graph, unit.id, name) ?? null;
  const take = candidate?.take ?? studioCandidate(view.state, "take", shot.id);
  const gates = { still: gate("still"), technical: gate("technical"), review: gate("review") };
  return {
   shot,
   still: candidate?.still ?? studioCandidate(view.state, "shot-still", shot.id),
   take,
   stillHistory: history.get(shot.id) ?? [],
   approvedStill: qualified?.get("approved")?.get(unit.id) ?? null,
   acceptedTake: qualified?.get("accepted")?.get(unit.id) ?? null,
   attempts: view.run === null ? null : studioShotAttempts({ state: view.state, run: view.run, review: view.review, policy: view.state.policy, shotId: shot.id, applied }),
   transform: transformOf(applied, shot.id, take, gates, view.review),
   gates,
   checks: checks.get(unit.id) ?? [],
   decisions: decisions.get(shot.id) ?? [],
  };
 });
 return { view, plan, shots, voiceLines: studioProductionVoiceLines(plan), soundBeds: studioProductionSoundBeds(plan) };
}
