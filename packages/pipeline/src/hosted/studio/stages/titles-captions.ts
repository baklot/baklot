import { canMakeTitles, checkFinishingCandidate, finishingAgentContext, finishingMade } from "../editorial/finishing-candidates.ts";
import { captionMeasurements } from "../editorial/measurements-finishing.ts";
import { finishingReviewSource } from "../editorial/review-sources-finishing.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactCurrency } from "../graph.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  requiresRenderedGateInputs: true,
  makesFromMediaFacts: true,
  reviewSourceDeferred: true,
  made: finishingMade, reviewSource: finishingReviewSource, reviewSourceStateOnly: true,
  measurements: captionMeasurements, agentContext: finishingAgentContext, checkCandidate: checkFinishingCandidate,
  canMake: canMakeTitles,
  callReadiness: async (ctx) => studioArtifactCurrency(graphStateOf(ctx.binding), "captions").current
    ? { ready: true } : { ready: false, line: "The captions are still being timed to the narration." },
  candidateRecorded: async (rt, address, input) => {
    // Render generation must stay outside the facade's static import closure.
    const { advanceFinishing } = await import("../editorial/finishing-advance.ts");
    await advanceFinishing(rt, address, { stageId: "titles-captions", expectedEpoch: input.expectedEpoch });
  },
};
