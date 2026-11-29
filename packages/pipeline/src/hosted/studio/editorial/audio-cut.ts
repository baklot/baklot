import type { ArtifactRef } from "../../../../../core/src/studio/common.ts";
import { validateAudioRelation } from "../../../../../core/src/studio/documents/audio-relation.ts";
import type { SoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../../core/src/studio/documents/timeline.ts";
import type { StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioBindingState } from "../contract.ts";
import { acceptedEditorialMedia, editorialPlanFacts, mediaFrames } from "./timing.ts";

/**
 * The sound-only timeline. A recording is a passage of the timeline: its id is the recording's id, its digest the current
 * file's, its length the file's measured length at the cut's rate. A voice placement anchored at the passage plays the file.
 * A J-cut or L-cut is a dissolve between the two passages: the next recording starts `overlapSamples` before the last one
 * ends, so the two voices are heard together for exactly that long and nowhere else.
 */

export interface StudioAudioCutRecording {
  readonly recordingId: string;
  readonly order: number;
  readonly file: ArtifactRef;
  /** The file's measured length at the cut's rate; null until it is measured. */
  readonly frames: number | null;
}

export interface StudioAudioCutRelation {
  readonly from: string;
  readonly to: string;
  readonly relation: "none" | "j_cut" | "l_cut" | "continuous_bed";
  /** The overlap in cut frames; 0 for a straight cut or a continuous bed. */
  readonly overlapFrames: number;
  readonly intent: string;
}

/** The planned recordings that have a current file, in plan order. */
export function studioAudioCutRecordings(state: StudioBindingState, facts: ReadonlyMap<string, StudioEditorialMediaFacts>): readonly StudioAudioCutRecording[] {
  const geometry = editorialPlanFacts(state);
  if (geometry === null || !state.audioPlan?.ok) return [];
  const media = acceptedEditorialMedia(state);
  return [...state.audioPlan.plan.recordings].sort((a, b) => a.order - b.order).flatMap((recording) => {
    const file = media.voice.get(recording.id);
    return file === undefined ? [] : [{ recordingId: recording.id, order: recording.order, file, frames: mediaFrames(facts.get(file.digest), geometry.fps) }];
  });
}

/** The editor's written hand-over of each neighbouring pair, keyed `from~to`. A document that does not validate is left out. */
export function studioAudioCutRelations(state: StudioBindingState): ReadonlyMap<string, StudioAudioCutRelation> {
  const geometry = editorialPlanFacts(state);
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

/**
 * The cut every recording and hand-over calls for, as the timeline and sound edit that make it: each recording whole, in plan
 * order, each voice at its own passage, each overlap no longer than the recordings either side can give. An editor starts
 * from this and changes it; the check holds any version to the same rules.
 */
export function studioAudioFirstCut(recordings: readonly StudioAudioCutRecording[], relations: ReadonlyMap<string, StudioAudioCutRelation>, fps: number): { readonly timeline: Timeline; readonly soundEdit: SoundEdit } | null {
  if (recordings.length === 0 || recordings.some((item) => item.frames === null)) return null;
  const frames = (index: number): number => recordings[index]!.frames!;
  const transitions: Timeline["transitions"] = recordings.slice(1).map((next, index) => {
    const previous = recordings[index]!;
    const relation = relations.get(`${previous.recordingId}~${next.recordingId}`);
    const overlap = relation === undefined ? 0 : Math.min(relation.overlapFrames, frames(index) - 1, frames(index + 1) - 1);
    return { from: previous.recordingId, to: next.recordingId, method: overlap > 0 ? "dissolve" as const : "cut" as const, frames: Math.max(0, overlap), audioRelation: relation?.relation ?? "none" };
  });
  const placements: SoundEdit["placements"] = Object.fromEntries(recordings.map((item) => [item.recordingId, {
    kind: "voice" as const, artifact: item.file, anchor: { shotId: item.recordingId, offsetFrames: 0 }, sourceInFrame: 0,
    durationInFrames: item.frames!, volume: 1, duckTo: 1, fadeInFrames: 0, fadeOutFrames: 0,
  }]));
  return {
    timeline: { schemaVersion: 1, fps, items: recordings.map((item) => ({ kind: "passage" as const, passageId: item.recordingId, digest: item.file.digest, durationInFrames: item.frames! })), transitions },
    soundEdit: { schemaVersion: 2, placements, intentionalSilences: [], duckRampFrames: 10 },
  };
}
