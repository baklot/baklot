import { validateRecordingPlan } from "../../../../../core/src/studio/documents/recording-plan.ts";
import type { AudioRelationDocument } from "../../../../../core/src/studio/documents/audio-relation.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
  identities: [],
  check({ after, reads }) {
    const relation = after as unknown as AudioRelationDocument;
    const plan = validateRecordingPlan(reads.recordingPlan);
    if (!plan.valid) return { code: "out_of_scope", detail: "Transitions needs the current recording plan" };
    const recordings = [...plan.value.recordings].sort((a, b) => a.order - b.order);
    const at = recordings.findIndex((recording) => recording.id === relation.from);
    if (at < 0 || recordings[at + 1]?.id !== relation.to) {
      return { code: "out_of_scope", detail: `Transitions joins neighbouring recordings in plan order: ${relation.from} to ${relation.to} are not neighbours` };
    }
    return null;
  },
};
