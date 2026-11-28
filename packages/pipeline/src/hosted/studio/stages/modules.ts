import type { CreativeStation, StudioMedium } from "../../../../../core/src/studio/common.ts";
import { STUDIO_AUDIO_STAGE_MODULES } from "../audio/stages/index.ts";
import type { StudioStageModule } from "./generic.ts";
import { STUDIO_STAGE_MODULES } from "./index.ts";

/** The module of a stage for a production's medium: the sound module when one exists, otherwise the ordinary one. */
export function studioStageModuleFor(id: CreativeStation, medium: StudioMedium): StudioStageModule {
  return (medium === "audio" ? STUDIO_AUDIO_STAGE_MODULES[id] : undefined) ?? STUDIO_STAGE_MODULES[id];
}
