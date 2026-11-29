import { canMakeMix, checkFinishingCandidate, finishingAgentContext, finishingMade } from "../editorial/finishing-candidates.ts";
import { mixMeasurements } from "../editorial/measurements-finishing.ts";
import { finishingReviewSource } from "../editorial/review-sources-finishing.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  requiresRenderedGateInputs: true,
  makesFromMediaFacts: true,
  reviewSourceDeferred: true,
  made: finishingMade, reviewSource: finishingReviewSource, reviewSourceStateOnly: true,
  measurements: mixMeasurements, agentContext: finishingAgentContext, checkCandidate: checkFinishingCandidate,
  canMake: canMakeMix,
  candidateRecorded: async (rt, address, input) => {
    // Render generation must stay outside the facade's static import closure.
    const { advanceFinishing } = await import("../editorial/finishing-advance.ts");
    await advanceFinishing(rt, address, { stageId: "mix", expectedEpoch: input.expectedEpoch });
  },
};
