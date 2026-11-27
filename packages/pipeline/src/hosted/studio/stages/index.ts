import type { CreativeStation } from "../../../../../core/src/studio/common.ts";
import type { StudioStageModule } from "./generic.ts";
import { genericStage } from "./generic.ts";
import { bindStudioRenderedInputStages } from "../rendered-gate-inputs.ts";
import { stage as stage0 } from "./animatic.ts";
import { stage as stage1 } from "./archive.ts";
import { stage as stage2 } from "./audience.ts";
import { stage as stage3 } from "./beat-map.ts";
import { stage as stage4 } from "./bridges.ts";
import { stage as stage5 } from "./brief.ts";
import { stage as stage6 } from "./claims.ts";
import { stage as stage7 } from "./constitution.ts";
import { stage as stage8 } from "./constraints.ts";
import { stage as stage9 } from "./continuity.ts";
import { stage as stage10 } from "./cut.ts";
import { stage as stage11 } from "./cut-review.ts";
import { stage as stage12 } from "./deliverable-intent.ts";
import { stage as stage13 } from "./destinations.ts";
import { stage as stage14 } from "./dialogue-voice.ts";
import { stage as stage15 } from "./direction-book.ts";
import { stage as stage16 } from "./directions.ts";
import { stage as stage17 } from "./episode-arc.ts";
import { stage as stage18 } from "./master-spec.ts";
import { stage as stage19 } from "./mix.ts";
import { stage as stage20 } from "./package.ts";
import { stage as stage21 } from "./pages.ts";
import { stage as stage22 } from "./people.ts";
import { stage as stage23 } from "./picture.ts";
import { stage as stage24 } from "./premise.ts";
import { stage as stage25 } from "./proof-of-concept.ts";
import { stage as stage26 } from "./qc.ts";
import { stage as stage27 } from "./references.ts";
import { stage as stage28 } from "./release.ts";
import { stage as stage29 } from "./score.ts";
import { stage as stage30 } from "./screening.ts";
import { stage as stage31 } from "./script-review.ts";
import { stage as stage32 } from "./series-memory.ts";
import { stage as stage33 } from "./shot-plan.ts";
import { stage as stage34 } from "./shot-review.ts";
import { stage as stage35 } from "./sound.ts";
import { stage as stage36 } from "./sound-edit.ts";
import { stage as stage37 } from "./sources.ts";
import { stage as stage38 } from "./storyboard.ts";
import { stage as stage39 } from "./synopsis.ts";
import { stage as stage40 } from "./takes.ts";
import { stage as stage41 } from "./titles-captions.ts";
import { stage as stage42 } from "./treatment.ts";
import { stage as stage43 } from "./voice.ts";

export const STUDIO_STAGE_MODULES: Readonly<Record<CreativeStation, StudioStageModule>> = {
  "animatic": stage0,
  "archive": stage1,
  "audience": stage2,
  "beat-map": stage3,
  "bridges": stage4,
  "brief": stage5,
  "claims": stage6,
  "constitution": stage7,
  "constraints": stage8,
  "continuity": stage9,
  "cut": stage10,
  "cut-review": stage11,
  "deliverable-intent": stage12,
  "destinations": stage13,
  "dialogue-voice": stage14,
  "direction-book": stage15,
  "directions": stage16,
  "episode-arc": stage17,
  "master-spec": stage18,
  "mix": stage19,
  "package": stage20,
  "pages": stage21,
  "people": stage22,
  "picture": stage23,
  "premise": stage24,
  "proof-of-concept": stage25,
  "qc": stage26,
  "references": stage27,
  "release": stage28,
  "score": stage29,
  "screening": stage30,
  "script-review": stage31,
  "series-memory": stage32,
  "shot-plan": stage33,
  "shot-review": stage34,
  "sound": stage35,
  "sound-edit": stage36,
  "sources": stage37,
  "storyboard": stage38,
  "synopsis": stage39,
  "takes": stage40,
  "titles-captions": stage41,
  "treatment": stage42,
  "voice": stage43,
};

/** A custom editorial stage cannot register without the rendered-input currency guard. */
export function validateStudioStageModules(modules: Readonly<Partial<Record<CreativeStation, StudioStageModule>>>): void {
  for (const id of ["cut", "qc", "mix", "titles-captions"] as const) {
    const module = modules[id];
    if (module !== undefined && module !== genericStage && module.requiresRenderedGateInputs !== true) {
      throw new Error(`stage ${id} must set requiresRenderedGateInputs`);
    }
  }
}

validateStudioStageModules(STUDIO_STAGE_MODULES);

/** The controller judges the rendered inputs of the cut and the qc gates from this registry without importing it. */
bindStudioRenderedInputStages(STUDIO_STAGE_MODULES);
