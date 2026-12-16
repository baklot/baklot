import type { StudioRoundStage } from "./rounds.ts";
import { openStudioEscalation, openStudioStillRound, openStudioTakeRound } from "./controller.ts";

/**
 * The decision rounds of production, as L-F's round helpers take them (X2). The driver opens a round when its shots are
 * ready; the stage modules prepare and record calls on the same description. A round names the shots it judges, so the
 * description is made per opening.
 */

/** A round over the stills of these shots. One passkey decides it by vector, the way the still round of L-F does. */
export function studioStillRoundStage(shotIds: readonly string[]): StudioRoundStage {
  return {
    stageId: "sources", humanStage: "still", subject: { kind: "production" }, opensAtCall: false,
    open: (db, address, input, options) => openStudioStillRound(db, address, { ...input, shotIds }, options),
  };
}

/**
 * A round over the takes of these shots, decided on Shot review by one vector while no confirmed judge decides the review
 * gate. The reel the person watches is the takes reel.
 */
export function studioTakeRoundStage(shotIds: readonly string[]): StudioRoundStage {
  return {
    stageId: "shot-review", humanStage: "take", subject: { kind: "production" }, opensAtCall: false,
    reviewMedia: { stageId: "shot-review", artifactId: "reel/takes" },
    priorReviewMedia: { stageId: "takes", artifactId: "reel/takes" },
    open: (db, address, input, options) => openStudioTakeRound(db, address, { ...input, shotIds }, options),
  };
}

/**
 * The escalation of one shot that used its tries. It opens at the call, so the person always sees the choices first. `binds` is the
 * digest of the choices and ceilings they were shown: the passkey's challenge covers it.
 */
export function studioEscalationRoundStage(shotId: string, binds?: string): StudioRoundStage {
  return {
    stageId: "shot-review", humanStage: "escalation", subject: { kind: "shot", shotId }, opensAtCall: true,
    ...(binds === undefined ? {} : { binds }),
    open: (db, address, input, options) => openStudioEscalation(db, address, shotId, input, options),
  };
}
