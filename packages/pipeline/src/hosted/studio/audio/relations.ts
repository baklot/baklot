import { validateAudioRelation } from "../../../../../core/src/studio/documents/audio-relation.ts";
import type { StudioBindingState } from "../contract.ts";

/**
 * The authored hand-over of each neighbouring pair of recordings, read from the production's audio-relation documents. It lives
 * apart from the editorial engine because the edit-validity instrument reads it: an instrument's release digest covers the files it
 * imports, and one that reached the whole editorial engine would move whenever any of it changed.
 */

/** The audio cut's frame rate: sound has no picture rate of its own, so every sound-only timeline counts frames at this one. */
export const STUDIO_AUDIO_CUT_FPS = 30;

export interface StudioAudioCutRelation {
  readonly from: string;
  readonly to: string;
  readonly relation: "none" | "j_cut" | "l_cut" | "continuous_bed";
  /** The overlap in cut frames; 0 for a straight cut or a continuous bed. */
  readonly overlapFrames: number;
  readonly intent: string;
}

/** The editor's written hand-over of each neighbouring pair, keyed `from~to`. A document that does not validate is left out. */
export function studioAudioCutRelations(state: StudioBindingState): ReadonlyMap<string, StudioAudioCutRelation> {
  const geometry = state.audioPlan?.ok ? { fps: STUDIO_AUDIO_CUT_FPS } : null;
  const relations = new Map<string, StudioAudioCutRelation>();
  if (geometry === null || !state.audioPlan?.ok) return relations;
  const rate = state.audioPlan.plan.sampleRate;
  for (const [artifactId, artifact] of state.artifacts) {
    if (!artifactId.startsWith("audio-relation/")) continue;
    const checked = validateAudioRelation(artifact.content);
    if (!checked.valid) continue;
    const { from, to, relation, intent, overlapSamples } = checked.value;
    relations.set(`${from}~${to}`, { from, to, relation, intent, overlapFrames: overlapSamples === undefined ? 0 : Math.max(1, Math.round(overlapSamples * geometry.fps / rate)) });
  }
  return relations;
}
