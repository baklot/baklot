import { advanceEditorial } from "../editorial/advance.ts";
import { checkEditorialCandidate } from "../editorial/candidate-check.ts";
import { editorialAgentContext } from "../editorial/cut-sheet.ts";
import { editorialMeasurements } from "../editorial/measurements.ts";
import { editorialMade, editorialReviewSource } from "./cut.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  makesFromMediaFacts: true,
  made: editorialMade, reviewSource: editorialReviewSource, reviewSourceStateOnly: true, reviewSourceDeferred: true, measurements: editorialMeasurements,
  agentContext: editorialAgentContext, checkCandidate: checkEditorialCandidate,
  candidateRecorded: async (rt, address, { expectedEpoch }) => { await advanceEditorial(rt, address, { expectedEpoch }); },
};
