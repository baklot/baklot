/** Score (L-PROD 7.3): its reel in the player and a table of what it makes (production-audio-stage.ts). */
import { studioAudioReelReviewSource, studioAudioStageMade, studioAudioStartItems } from "../production-audio-stage.ts";
import { genericStage, type StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
  ...genericStage,
  made: (ctx) => studioAudioStageMade(ctx, "score"),
  starts: (ctx, call) => studioAudioStartItems(ctx, "score", call),
  reviewSource: (rt, address, version) => studioAudioReelReviewSource(rt, address, version, "score"),
};
