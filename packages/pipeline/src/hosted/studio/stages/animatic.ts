import { studioAnimaticReviewSource } from "../animatic.ts";
import { readStudioAnimaticEvidence } from "../animatic-record.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { studioNothingMade } from "../stage-view.ts";
import { genericStage, genericStudioReviewSource, type StudioStageModule } from "./generic.ts";

/**
 * The animatic's revision is its OTIO timeline, so its player comes from the review copy that the maker asked for with
 * the evidence on the revision (`studioAnimaticReviewSource`). The same source names the picture items and the lines of
 * that version, so it is what a note pinned to the animatic's timeline is checked against: the generic hook reads a
 * video or audio file off the primary revision and returns nothing for a timeline, which refused every pin on the
 * animatic's player as a changed view. The hook reads the evidence record beside the revision and nothing else, so the
 * state-only agent read may call it. A revision that carries no evidence (one that was imported, or made before the
 * maker kept it) is shown as its own media is: its source is the generic one, read through the `stat` the caller gave.
 */
export const stage: StudioStageModule = {
  ...genericStage,
  reviewSourceStateOnly: true,
  async reviewSource(rt, address, version, stageId, stat) {
    if (stageId !== "animatic") return null;
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: "animatic", revision: version });
    if (artifact === null) return null;
    const evidence = await readStudioAnimaticEvidence(rt.db, address, version, artifact.revision.digest);
    if (evidence !== null) return studioAnimaticReviewSource(evidence, { productionId: address.productionId, version });
    return stat === undefined ? genericStage.reviewSource!(rt, address, version, stageId) : genericStudioReviewSource(rt, address, version, stageId, stat);
  },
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
