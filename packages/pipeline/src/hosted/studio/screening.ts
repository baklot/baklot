import type { StudioReviewVersion } from "../../../../core/src/studio/review.ts";
import { openStudioIntentReview } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StudioRuntime } from "./contract.ts";
import { openStudioRound, type StudioRoundStage } from "./rounds.ts";

/**
 * The screening is a round of one subject, the production, as Release is (X2). It uses L-F's round helpers: eligibility is
 * the live policy's (a screener who is neither the owner nor an approver), the viewing digest is the animatic's review
 * copy, and the version binds the current animatic and plan. It opens when the animatic is ready for people, never at
 * the call, so a person who may not screen cannot make the review appear by asking.
 */
export const SCREENING_ROUND: StudioRoundStage = {
  stageId: "screening",
  humanStage: "screening",
  subject: { kind: "production" },
  opensAtCall: false,
  open: (db, address, input, options) => openStudioIntentReview(db, address, "screening", input, options),
};

/** Opens the screening review on the current animatic once its review copy is finished. Refused `not_ready` before that. */
export function openStudioScreening(rt: StudioRuntime, address: StudioAddress): Promise<StudioReviewVersion> {
  return openStudioRound(rt, address, SCREENING_ROUND);
}
