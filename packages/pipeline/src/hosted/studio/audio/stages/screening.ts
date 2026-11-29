import { readStudioArtifact } from "../../artifact-store.ts";
import { UNKNOWN_MAKER } from "../../production-stage-support.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../../review-media.ts";
import { studioNothingMade } from "../../stage-view.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { decision } from "../../stages/screening.ts";
import { readStudioListeningRoughReviewSource } from "../listening-review.ts";

export { decision } from "../../stages/screening.ts";

export const stage: StudioStageModule = {
  decision,
  waitingLine(ctx) {
    return ctx.binding.artifacts.has("animatic") ? null : "Waiting for the listening rough.";
  },
  reviewSourceStateOnly: true,
  async reviewSource(rt, address, version, stageId) {
    if (stageId !== "screening") return null;
    const source = await readStudioListeningRoughReviewSource(rt, address, version);
    return source === null ? null : { ...source, stageId, title: "The listening rough" };
  },
  async made(ctx) {
    const rough = ctx.binding.artifacts.get("animatic");
    if (rough === undefined || !ctx.rt.media) return studioNothingMade();
    const artifact = await readStudioArtifact(ctx.rt.db, { ...ctx.address, artifactId: "animatic", revision: rough.revision });
    const madeBy = artifact?.revision.author.kind === "system"
      ? { maker: { kind: "system" as const, label: artifact.revision.author.component }, at: artifact.revision.createdAt }
      : ctx.madeBy ?? UNKNOWN_MAKER;
    const count = Math.min(rough.revision, 5);
    const versions = Array.from({ length: count }, (_, i) => rough.revision - count + i + 1);
    return studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
      stageId: "screening", madeBy, title: "The listening rough", focus: "screening", versions,
    });
  },
};
