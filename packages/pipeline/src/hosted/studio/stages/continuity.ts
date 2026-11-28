import { editorialMeasurements } from "../editorial/measurements.ts";
import { editorialMade, editorialReviewSource } from "./cut.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  made: editorialMade, reviewSource: editorialReviewSource, reviewSourceStateOnly: true, reviewSourceDeferred: true, measurements: editorialMeasurements,
};
