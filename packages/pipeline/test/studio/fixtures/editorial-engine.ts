import type { SoundEdit } from "../../../../core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../core/src/studio/documents/timeline.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";
import { cutModelOf } from "../../../src/hosted/studio/editorial/cut-model.ts";

const media = (artifactId: string) => ({ artifactId, revision: 1, digest: studioDigest(artifactId) });
export function editorialFixture() {
  const timeline: Timeline = {
    schemaVersion: 1, fps: 30,
    items: ["SH001", "SH002", "SH003"].map((shotId) => ({ kind: "take" as const, shotId, take: media(`take/${shotId}/1`), inFrame: 0, outFrame: 60 })),
    transitions: [
      { from: "SH001", to: "SH002", method: "cut", frames: 0, audioRelation: "none" },
      { from: "SH002", to: "SH003", method: "cut", frames: 0, audioRelation: "none" },
    ],
  };
  const sound: SoundEdit = {
    schemaVersion: 2, duckRampFrames: 10, intentionalSilences: [], placements: {
      L2: { kind: "voice", artifact: media("voice-take/L2/1"), anchor: { shotId: "SH002", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 30, volume: 1, duckTo: 0.3, fadeInFrames: 0, fadeOutFrames: 0 },
      M1: { kind: "score", artifact: media("score-take/1"), anchor: { shotId: "SH001", offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 180, volume: 0.5, fadeInFrames: 0, fadeOutFrames: 0 },
    },
  };
  return { timeline, sound, model: cutModelOf(timeline, sound, new Map(), null) };
}
