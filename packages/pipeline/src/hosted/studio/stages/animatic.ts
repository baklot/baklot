import { studioAnimaticReviewSource } from "../animatic.ts";
import { readStudioAnimaticEvidence } from "../animatic-record.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../review-media.ts";
import { studioNothingMade } from "../stage-view.ts";
import { genericStage, type StudioStageModule } from "./generic.ts";

/**
 * The animatic's revision is its OTIO timeline, so its player and its review copy come from the evidence that rode the
 * revision: the rendered program, the shots as picture items and each line as a marker. A revision that carries no evidence
 * (one that was imported, or made before the maker kept it) is shown as its own media is.
 */
export const stage: StudioStageModule = {
  ...genericStage,
  async reviewSource(rt, address, version, stageId) {
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: "animatic", revision: version });
    if (revision === null) return null;
    const evidence = await readStudioAnimaticEvidence(rt.db, address, version, revision.revision.digest);
    if (evidence === null) return genericStage.reviewSource?.(rt, address, version, stageId) ?? null;
    return studioAnimaticReviewSource(evidence, { productionId: address.productionId, version });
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
