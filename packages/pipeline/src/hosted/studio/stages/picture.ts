import { advanceFinishing } from "../editorial/finishing-advance.ts";
import { checkFinishingCandidate, finishingAgentContext, finishingMade } from "../editorial/finishing-candidates.ts";
import { gradeMeasurements } from "../editorial/measurements-finishing.ts";
import { finishingReviewSource } from "../editorial/review-sources-finishing.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  makesFromMediaFacts: true,
  reviewSourceDeferred: true,
  made: finishingMade, reviewSource: finishingReviewSource, reviewSourceStateOnly: true,
  measurements: gradeMeasurements, agentContext: finishingAgentContext, checkCandidate: checkFinishingCandidate,
  candidateRecorded: async (rt, address, input) => { await advanceFinishing(rt, address, { stageId: "picture", expectedEpoch: input.expectedEpoch }); },
};
