import { loadEditStyles } from "../edit-styles.ts";
import { genericStage, type StudioClientStageModule } from "../stages/generic.ts";
import { loudnessSection } from "./loudness.ts";
import { renderRegion } from "./render.ts";

/**
 * The editorial and finishing stages (L-EDIT 6): the generic made region with L-F's player, the server's blocks under it and
 * the fact rows under How it was checked, except while the shown version's render is not made, when the region waits on the
 * render or offers Try again on the render route. Their sheet loads before the stage is drawn.
 */
export const editorialStage: StudioClientStageModule = {
  styles: loadEditStyles,
  made(ctx) {
    const made = ctx.view.made;
    if (made.kind === "player" && made.render !== undefined && (made.render.state === "failed" || made.player.state !== "ready")) {
      return [renderRegion(ctx.view, made, made.render, ctx.actions)];
    }
    return genericStage.made(ctx);
  },
};

/** Mix: the editorial region, then how loud the film plays under it (6.7). */
export const mixStage: StudioClientStageModule = {
  styles: loadEditStyles,
  made(ctx) {
    const drawn = editorialStage.made(ctx) ?? [];
    const loudness = loudnessSection(ctx.view, ctx.actions);
    const all = loudness === null ? drawn : [...drawn, loudness];
    return all.length === 0 ? null : all;
  },
};
