import type { ProductionPlanShotV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioStartsItem } from "./stages/generic.ts";

export interface StudioSourceStartShot {
 readonly shot: ProductionPlanShotV3;
 /** A passed current take does not need another generation on this call. */
 readonly hasPassedTake: boolean;
 /** Count remaining after this call's rejection; retries cannot exceed this budget. */
 readonly stillAttemptsRemaining: number;
 /** A note on part of a still is an edit; a note on the whole still requests a new still. */
 readonly note: "region" | "still" | null;
}

/** Forecast all paid production operations covered by one Sources round call. */
export function studioSourcesStartItems(input: {
 readonly call: "accept" | "send_back";
 readonly fps: number;
 readonly shots: readonly StudioSourceStartShot[];
}): readonly StudioStartsItem[] {
 if (!Number.isSafeInteger(input.fps) || input.fps < 1) throw new Error("invalid picture rate");
 if (input.call === "accept" && input.shots.some((item) => item.note !== null)) throw new Error("a still with an open note cannot be accepted");
 const items: StudioStartsItem[] = [];
 for (const { shot, hasPassedTake, stillAttemptsRemaining, note } of input.shots) {
  if (!Number.isSafeInteger(stillAttemptsRemaining) || stillAttemptsRemaining < 0) throw new Error(`invalid still budget for ${shot.id}`);
  if (note !== null) {
   if (note === "region") items.push({ stageId: "sources", operationClass: "still-edit", quantity: 1, attempts: 1 });
   if (shot.stillSource === "generated" && stillAttemptsRemaining > 0) {
    items.push({ stageId: "sources", operationClass: "shot-still", quantity: 1, attempts: stillAttemptsRemaining });
   }
   continue;
  }
  if (hasPassedTake || shot.stillSource !== "generated") continue;
  const seconds = Math.ceil(shot.targetFrames / input.fps);
  if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error(`invalid duration for ${shot.id}`);
  items.push({ stageId: "takes", operationClass: "shot-video", quantity: seconds, attempts: 2 });
  const audio = shot.performance.audio;
  const hasLine = shot.narrationCueId !== null || ("dialogue" in audio && audio.dialogue.length > 0);
  if (shot.performance.characters.kind === "present" && audio.mode === "audio_conditioned_performance" && hasLine) {
   items.push({ stageId: "takes", operationClass: "lip-sync", quantity: seconds, attempts: 1 });
  }
 }
 return items;
}

function secondsOf(shot: ProductionPlanShotV3, fps: number): number {
 if (!Number.isSafeInteger(fps) || fps < 1) throw new Error("invalid picture rate");
 const seconds = Math.ceil(shot.targetFrames / fps);
 if (!Number.isSafeInteger(seconds) || seconds < 1) throw new Error(`invalid duration for ${shot.id}`);
 return seconds;
}

/** Takes, Accept: the picture reviewer reads each take, but only when an agent decides the review gate. A person's round costs nothing. */
export function studioTakesAcceptStartItems(input: {
 readonly fps: number;
 readonly agentReviews: boolean;
 readonly shots: readonly { readonly shot: ProductionPlanShotV3; readonly hasTake: boolean }[];
}): readonly StudioStartsItem[] {
 if (!input.agentReviews) return [];
 return input.shots.filter((item) => item.hasTake).map(({ shot }) => ({ stageId: "shot-review", operationClass: "model-review", quantity: secondsOf(shot, input.fps), attempts: 1 }));
}

/**
 * Takes or Shot review, Send back: one take for each noted shot, one try. A note on part of the picture is an edit, but the take is
 * the dearer of the two and a person may be asked for either, so the take is what the line prices.
 */
export function studioTakesSendBackStartItems(input: {
 readonly fps: number;
 readonly shots: readonly { readonly shot: ProductionPlanShotV3; readonly noted: boolean }[];
}): readonly StudioStartsItem[] {
 return input.shots.filter((item) => item.noted).map(({ shot }) => ({ stageId: "takes", operationClass: "shot-video", quantity: secondsOf(shot, input.fps), attempts: 1 }));
}

/** Escalation, a model: one more take, or one more still, with two tries. Every other choice costs nothing. */
export function studioEscalationStartItems(input: {
 readonly fps: number;
 readonly shot: ProductionPlanShotV3;
 readonly context: "still" | "take";
 readonly model: boolean;
}): readonly StudioStartsItem[] {
 if (!input.model) return [];
 return input.context === "still"
  ? [{ stageId: "sources", operationClass: "shot-still", quantity: 1, attempts: 2 }]
  : [{ stageId: "takes", operationClass: "shot-video", quantity: secondsOf(input.shot, input.fps), attempts: 2 }];
}
