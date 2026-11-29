import type { CreativeStation } from "../../../../../../core/src/studio/common.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { stage as shotPlan } from "./shot-plan.ts";
import { stage as bridges } from "./bridges.ts";
import { stage as screening } from "./screening.ts";
import { stage as voice } from "./voice.ts";
import { stage as sources } from "./sources.ts";
import { stage as pages } from "./pages.ts";

/**
 * The stage modules a sound-only production uses in place of the picture ones (L-IJ 5.3). A stage with no entry here uses its
 * ordinary module. Each module names what it replaces in its own file.
 */
export const STUDIO_AUDIO_STAGE_MODULES: Readonly<Partial<Record<CreativeStation, StudioStageModule>>> = {
  "shot-plan": shotPlan, bridges, screening, voice, sources, pages,
};
