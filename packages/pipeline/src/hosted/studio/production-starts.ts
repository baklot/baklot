import type { ProductionPlanShotV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioCeilingItem } from "./ceiling-types.ts";
import type { StudioShotStartItem } from "./shot-elements.ts";

function plannedAt(items: readonly StudioShotStartItem[], stageId: "sources" | "takes"): StudioCeilingItem[] {
 return items.filter((item) => item.stageId === stageId).map(({ element: _element, ...item }) => item);
}

/** The driver and forecasts use the same mode and paid class for every picture step. */
export function studioShotWork(shot: Pick<ProductionPlanShotV3, "stillSource">, kind: "still" | "take"):
 | { readonly mode: "transform"; readonly operationClass: null }
 | { readonly mode: "generation"; readonly operationClass: "shot-still" | "shot-video" } {
 return shot.stillSource === "generated"
  ? { mode: "generation", operationClass: kind === "still" ? "shot-still" : "shot-video" }
  : { mode: "transform", operationClass: null };
}

export interface StudioSourceStartShot {
 readonly shot: ProductionPlanShotV3;
 /** A passed current take does not need another generation on this call. */
 readonly hasPassedTake: boolean;
 /** Count remaining after this call's rejection; retries cannot exceed this budget. */
 readonly stillAttemptsRemaining: number;
 /** An open note, whether on the whole still or a region, sends the shot back. */
 readonly note: "region" | "still" | null;
 /** The shared element enumeration for this exact shot and remaining attempts, when a contract exists. */
 readonly planned?: readonly StudioShotStartItem[] | undefined;
}

/**
 * What admission bills for a shot's take: the plan's duration with both handles in it (plan-compile puts (targetFrames + 2 x
 * handleFrames) / fps in the requirements), in whole seconds. Every forecast of a take, a read of it or a lip sync uses this.
 */
export function studioShotVideoSeconds(shot: ProductionPlanShotV3): number {
 const seconds = Math.ceil(shot.requirements.durationSeconds);
 if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error(`invalid duration for ${shot.id}`);
 return seconds;
}

/** Forecast all paid production operations covered by one Sources round call. */
export function studioSourcesStartItems(input: {
 readonly call: "accept" | "send_back";
 readonly shots: readonly StudioSourceStartShot[];
}): readonly StudioCeilingItem[] {
 if (input.call === "accept" && input.shots.some((item) => item.note !== null)) throw new Error("a still with an open note cannot be accepted");
 const items: StudioCeilingItem[] = [];
 for (const { shot, hasPassedTake, stillAttemptsRemaining, note, planned } of input.shots) {
  if (!Number.isSafeInteger(stillAttemptsRemaining) || stillAttemptsRemaining < 0) throw new Error(`invalid still budget for ${shot.id}`);
  if (planned !== undefined) {
   if (note !== null && stillAttemptsRemaining > 0) items.push(...plannedAt(planned, "sources"));
   else if (note === null && !hasPassedTake) items.push(...plannedAt(planned, "takes"));
   continue;
  }
  if (note !== null) {
   const work = studioShotWork(shot, "still");
   if (work.operationClass !== null && stillAttemptsRemaining > 0) {
    items.push({ stageId: "sources", operationClass: work.operationClass, subject: shot.id, quantity: 1, attempts: stillAttemptsRemaining });
   }
   continue;
  }
  const work = studioShotWork(shot, "take");
  if (hasPassedTake || work.operationClass === null) continue;
  const seconds = studioShotVideoSeconds(shot);
  items.push({ stageId: "takes", operationClass: work.operationClass, subject: shot.id, quantity: seconds, attempts: 2 });
  // The lip sync of a speaking shot is counted once, by `studioLipSyncCallItems`, which names the shots whose voice is recorded.
 }
 return items;
}

/** Takes, Accept: the picture reviewer reads each take, but only when an agent decides the review gate. A person's round costs nothing. */
export function studioTakesAcceptStartItems(input: {
 readonly agentReviews: boolean;
 readonly shots: readonly { readonly shot: ProductionPlanShotV3; readonly hasTake: boolean }[];
}): readonly StudioCeilingItem[] {
 if (!input.agentReviews) return [];
 return input.shots.filter((item) => item.hasTake).map(({ shot }) => ({ stageId: "shot-review", operationClass: "model-review", subject: shot.id, quantity: studioShotVideoSeconds(shot), attempts: 1 }));
}

/** Takes or Shot review, Send back: one generated take for each noted shot. Local transforms have no provider cost. */
export function studioTakesSendBackStartItems(input: {
 readonly shots: readonly { readonly shot: ProductionPlanShotV3; readonly noted: boolean; readonly planned?: readonly StudioShotStartItem[] | undefined }[];
}): readonly StudioCeilingItem[] {
 return input.shots.flatMap(({ shot, noted, planned }) => {
  if (planned !== undefined) return noted ? plannedAt(planned, "takes") : [];
  const work = studioShotWork(shot, "take");
  return noted && work.operationClass !== null
   ? [{ stageId: "takes", operationClass: work.operationClass, subject: shot.id, quantity: studioShotVideoSeconds(shot), attempts: 1 }]
   : [];
 });
}

/** Escalation, a model: one more take, or one more still, with two tries. Every other choice costs nothing. */
export function studioEscalationStartItems(input: {
 readonly shot: ProductionPlanShotV3;
 readonly context: "still" | "take";
 readonly model: boolean;
 readonly planned?: readonly StudioShotStartItem[] | undefined;
}): readonly StudioCeilingItem[] {
 if (!input.model) return [];
 if (input.planned !== undefined && input.shot.stillSource === "generated") return plannedAt(input.planned, input.context === "still" ? "sources" : "takes");
 return input.context === "still"
  ? [{ stageId: "sources", operationClass: "shot-still", subject: input.shot.id, quantity: 1, attempts: 2 }]
  : [{ stageId: "takes", operationClass: "shot-video", subject: input.shot.id, quantity: studioShotVideoSeconds(input.shot), attempts: 2 }];
}

/**
 * The stills a call starts that is the last input a Sources round waits for (the screening's approval, or accepting references while the
 * screening stands): one shot-still item for each generated shot that has no approved still, each at every try the still budget has left.
 * A shot that is not generated (a composite, an excerpt or a capture) makes its still locally, which is no spend.
 */
export function studioFirstStillStartItems(input: {
 readonly shots: readonly { readonly shot: ProductionPlanShotV3; readonly approvedStill: boolean; readonly stillAttemptsRemaining: number; readonly planned?: readonly StudioShotStartItem[] | undefined }[];
}): readonly StudioCeilingItem[] {
 const items: StudioCeilingItem[] = [];
 for (const { shot, approvedStill, stillAttemptsRemaining, planned } of input.shots) {
  if (!Number.isSafeInteger(stillAttemptsRemaining) || stillAttemptsRemaining < 0) throw new Error(`invalid still budget for ${shot.id}`);
  if (planned !== undefined) {
   if (!approvedStill && stillAttemptsRemaining > 0) items.push(...plannedAt(planned, "sources"));
   continue;
  }
  const work = studioShotWork(shot, "still");
  if (approvedStill || work.operationClass === null || stillAttemptsRemaining === 0) continue;
  items.push({ stageId: "sources", operationClass: work.operationClass, subject: shot.id, quantity: 1, attempts: stillAttemptsRemaining });
 }
 return items;
}
