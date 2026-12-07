import type { StudioPackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
export const hooks: StudioPackCode["hooks"] = {
 planPreflight: () => ({ instrument: "plan-preflight", result: "held", checks: [] }),
 editValidityJudge: () => ({ unsupported: "edit judge unavailable", builds: [], handles: [], placed: [], unbuilt: true }),
 joinSoundTiming: { check: () => ({ instrument: "join-sound-timing", result: "held", checks: [] }), toleranceFrames: 0 },
};
