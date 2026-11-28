import { checkEditorialCandidate } from "../editorial/candidate-check.ts";
import { editorialAgentContext } from "../editorial/cut-sheet.ts";
import { editorialMeasurements } from "../editorial/measurements.ts";
import { editorialMade, editorialReviewSource } from "./cut.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  makesFromMediaFacts: true,
  made: editorialMade, reviewSource: editorialReviewSource, reviewSourceStateOnly: true, reviewSourceDeferred: true, measurements: editorialMeasurements,
  agentContext: editorialAgentContext, checkCandidate: checkEditorialCandidate,
  candidateRecorded: async (rt, address, { expectedEpoch }) => {
    // Render generation must stay outside the facade's static import closure.
    const { advanceEditorial } = await import("../editorial/advance.ts");
    await advanceEditorial(rt, address, { expectedEpoch });
  },
};
