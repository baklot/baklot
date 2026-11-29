import { validateAudioRelation, type AudioRelationDocument } from "../../../../../../core/src/studio/documents/audio-relation.ts";
import { StateValueIntegrityError } from "../../../state-values.ts";
import { UNKNOWN_MAKER } from "../../production-stage-support.ts";
import { studioPlayerMade, type StudioReviewRuntime } from "../../review-media.ts";
import { studioNothingMade } from "../../stage-view.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { readStudioListeningRoughReviewSource } from "../listening-review.ts";
import { studioAudioPlanOf, studioAudioRecordingsInOrder } from "../plan.ts";

/** The relation's words describe the samples recorded in its own document. */
export function audioRelationHow(relation: AudioRelationDocument, sampleRate: number): string {
  switch (relation.relation) {
    case "none": return "straight cut";
    case "continuous_bed": return "the music runs under the change";
    case "j_cut": return `the next voice starts ${(relation.overlapSamples! / sampleRate).toFixed(1)} seconds early`;
    case "l_cut": return `this voice carries ${(relation.overlapSamples! / sampleRate).toFixed(1)} seconds into the next`;
  }
}

export const stage: StudioStageModule = {
  reviewSourceStateOnly: true,
  confirmsHostedPrice: true,
  async reviewSource(rt, address, version, stageId) {
    if (stageId !== "bridges") return null;
    const source = await readStudioListeningRoughReviewSource(rt, address, version);
    return source === null ? null : { ...source, stageId, title: "The listening rough" };
  },
  async made(ctx) {
    const plan = studioAudioPlanOf(ctx.binding);
    if (plan === null) return studioNothingMade();
    const relations = new Map<string, AudioRelationDocument>();
    for (const artifact of ctx.artifacts) {
      if (!artifact.revision.artifactId.startsWith("audio-relation/")) continue;
      const checked = validateAudioRelation(artifact.content);
      if (!checked.valid || artifact.revision.artifactId !== `audio-relation/${checked.value.id}`) {
        throw new StateValueIntegrityError("the audio relation does not match its document schema");
      }
      relations.set(checked.value.id, checked.value);
    }
    const recordings = studioAudioRecordingsInOrder(plan);
    const items: string[] = [];
    for (let i = 1; i < recordings.length; i++) {
      const relation = relations.get(`${recordings[i - 1]!.id}~${recordings[i]!.id}`);
      if (relation !== undefined) items.push(`${relation.from} to ${relation.to}: ${audioRelationHow(relation, plan.sampleRate)}. ${relation.intent}`);
    }
    const blocks = [{ type: "list" as const, items }];
    const rough = ctx.binding.artifacts.get("animatic");
    if (rough === undefined || !ctx.rt.media) {
      return items.length === 0 ? studioNothingMade() : { kind: "document", madeBy: ctx.madeBy, blocks };
    }
    const count = Math.min(rough.revision, 5);
    const versions = Array.from({ length: count }, (_, i) => rough.revision - count + i + 1);
    const made = await studioPlayerMade(ctx.rt as StudioReviewRuntime, ctx.address, {
      stageId: "bridges", madeBy: ctx.madeBy ?? UNKNOWN_MAKER, title: "The listening rough", focus: "sound", versions,
    });
    return { ...made, blocks };
  },
};
