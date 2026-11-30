/**
 * A candidate that makes every join of a plan a straight cut, with each narration line placed at its plan anchor and the score on the
 * first shot. A legacy contract join is checked against it, so the candidate check must agree with the plan the compiler wrote.
 */
import type { ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import { studioDigest } from "../../../src/hosted/studio/contract.ts";

const media = (artifactId: string) => ({ artifactId, revision: 1, digest: studioDigest(artifactId) });

export function straightCutCandidate(plan: ProductionPlanV3) {
  const shotIds = plan.shots.map((shot) => shot.id);
  const takes = new Map(shotIds.map((shotId) => [shotId, media(`take/${shotId}/1`)] as const));
  const voice = new Map(plan.narration.map((cue) => [cue.id, media(`voice-take/${cue.id}/1`)] as const));
  const score = media("score-take/1");
  const timeline = {
    schemaVersion: 1,
    fps: plan.fps,
    items: shotIds.map((shotId) => ({ kind: "take", shotId, take: takes.get(shotId)!, inFrame: 0, outFrame: 60 })),
    transitions: shotIds.slice(1).map((to, index) => ({ from: shotIds[index]!, to, method: "cut", frames: 0, audioRelation: "none" })),
  };
  const sound = {
    schemaVersion: 2,
    duckRampFrames: 10,
    intentionalSilences: [],
    placements: {
      ...Object.fromEntries(plan.narration.map((cue) => [cue.id, {
        kind: "voice",
        artifact: voice.get(cue.id)!,
        anchor: { shotId: cue.placement.shotId, offsetFrames: cue.placement.offsetFrames },
        sourceInFrame: 0,
        durationInFrames: 30,
        volume: 1,
        duckTo: 0.3,
        fadeInFrames: 0,
        fadeOutFrames: 0,
      }])),
      M1: { kind: "score", artifact: score, anchor: { shotId: shotIds[0]!, offsetFrames: 0 }, sourceInFrame: 0, durationInFrames: 180, volume: 0.5, fadeInFrames: 0, fadeOutFrames: 0 },
    },
  };
  const facts = new Map([...takes.values(), ...voice.values(), score].map((ref) => {
    const frames = ref.artifactId.startsWith("take/") ? 60 : ref.artifactId.startsWith("voice-take/") ? 30 : 180;
    return [ref.digest, { frames, rate: plan.fps, durationSeconds: frames / plan.fps }] as const;
  }));
  return { timeline, sound, media: { takes, voice, music: [score], sounds: [] }, facts };
}
