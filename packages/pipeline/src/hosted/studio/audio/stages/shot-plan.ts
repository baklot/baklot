import { validateScript } from "../../../../../../core/src/studio/documents/script.ts";
import { StateValueIntegrityError } from "../../../state-values.ts";
import { UNKNOWN_MAKER } from "../../production-stage-support.ts";
import { studioNothingMade } from "../../stage-view.ts";
import type { StudioStageModule } from "../../stages/generic.ts";
import { decision } from "../../stages/storyboard.ts";
import { studioAudioPlanOf, studioAudioRecordingsInOrder, studioAudioSpeakersOf } from "../plan.ts";

export { decision } from "../../stages/storyboard.ts";

export const stage: StudioStageModule = {
  decision,
  async made(ctx) {
    const plan = studioAudioPlanOf(ctx.binding);
    if (plan === null) return studioNothingMade();
    const script = validateScript(ctx.binding.artifacts.get("script")?.content);
    if (!script.valid) throw new StateValueIntegrityError("the script does not match its document schema");
    const scenes = new Map(script.value.scenes.map((scene) => [scene.id, scene.heading]));
    const recordings = studioAudioRecordingsInOrder(plan);
    const minutes = recordings.reduce((sum, recording) => sum + recording.targetSamples, 0) / plan.sampleRate / 60;
    const total = minutes === 1 ? "1 minute" : `${minutes < 10 ? minutes.toFixed(1) : Math.round(minutes)} minutes`;
    const length = (samples: number): string => {
      const seconds = Math.round(samples / plan.sampleRate);
      return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
    };
    return {
      kind: "table", madeBy: ctx.madeBy ?? UNKNOWN_MAKER,
      blocks: [
        {
          type: "table", head: ["Recording", "Part", "Who is heard", "Where", "Length"], rows: recordings.map((recording) => {
            const heading = scenes.get(recording.segmentId);
            if (heading === undefined) throw new StateValueIntegrityError("the recording names a missing script scene");
            return [recording.id, heading, studioAudioSpeakersOf(plan, recording).map((speaker) => speaker.name).join(", "), recording.where, length(recording.targetSamples)];
          })
        },
        { type: "rows", rows: [["Total", total]] },
      ],
    };
  },
};
