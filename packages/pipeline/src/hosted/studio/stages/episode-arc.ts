import { validateEpisodeArc } from "../../../../../core/src/studio/documents/episode-arc.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { studioNearestSeries } from "../projects.ts";
import { studioNothingMade } from "../stage-view.ts";
import type { StudioStageModule } from "./generic.ts";

export const stage: StudioStageModule = {
 async made(ctx) {
  const { madeBy } = ctx;
  const content = ctx.effective?.content ?? ctx.primary?.content;
  if (content === undefined || madeBy === null) return studioNothingMade();
  const arc = validateEpisodeArc(content);
  if (!arc.valid) throw new StateValueIntegrityError("the episode arc does not match its document schema");
  const series = ctx.placement === null ? null : studioNearestSeries(ctx.placement.chain);
  return {
   kind: "document", madeBy,
   blocks: [{ type: "rows", rows: [
    ...(series === null ? [] : [["Series", series.title] as [string, string]]),
    ["Episode", `${arc.value.episodeNumber}: ${arc.value.title}`],
    ["In one line", arc.value.logline],
    ["What it argues", arc.value.argument],
   ] }],
  };
 },
};
