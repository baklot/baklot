import { canMakeFinal, finishingMade } from "../editorial/finishing-candidates.ts";
import { finalMeasurements } from "../editorial/measurements-finishing.ts";
import { finishingReviewSource } from "../editorial/review-sources-finishing.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  requiresRenderedGateInputs: true,
  reviewSourceDeferred: true,
  made: finishingMade, reviewSource: finishingReviewSource, reviewSourceStateOnly: true,
  measurements: finalMeasurements, canMake: (rt, address) => canMakeFinal(rt, address),
};
