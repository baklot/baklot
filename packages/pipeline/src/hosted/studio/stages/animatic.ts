import { readStudioAnimaticEvidence } from "../animatic-record.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { studioNothingMade } from "../stage-view.ts";
import { genericStage, type StudioStageModule } from "./generic.ts";

/**
 * The animatic's revision is its OTIO timeline, so its player comes from the review copy that the maker asked for with
 * the evidence on the revision (`studioAnimaticReviewSource`). The stage keeps the generic review-source hook: that hook is
 * the one the state-only agent read classifies, and the copy is requested by the maker, not by a read. A revision that
 * carries no evidence (one that was imported, or made before the maker kept it) is shown as its own media is.
 */
export const stage: StudioStageModule = {
  ...genericStage,
  async made(ctx) {
    if (ctx.primary === null || ctx.madeBy === null) return studioNothingMade();
    const revision = ctx.primary.revision;
    const evidence = await readStudioAnimaticEvidence(ctx.rt.db, ctx.address, revision.revision, revision.digest);
    if (evidence === null || !("media" in ctx.rt) || !ctx.rt.media) return genericStage.made(ctx);
    return studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
      stageId: "animatic", madeBy: ctx.madeBy, title: ctx.definition.label, focus: "picture",
      versions: revision.revision > 1 ? [revision.revision - 1, revision.revision] : [revision.revision],
    });
  },
};
