import type { RecordingPlan } from "../../../../../core/src/studio/documents/recording-plan.ts";
import type { StudioChangeRules } from "./types.ts";

export const rules: StudioChangeRules = {
  identities: [{ array: "/recordings", key: "id" }],
  check({ after }) {
    const seen = new Set<string>();
    for (const recording of (after as unknown as RecordingPlan).recordings) {
      if (seen.has(recording.id)) return { code: "out_of_scope", detail: `recording ${recording.id} appears more than once` };
      seen.add(recording.id);
    }
    return null;
  },
};
