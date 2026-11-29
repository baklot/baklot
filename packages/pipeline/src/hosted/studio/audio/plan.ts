import type { ProductionPlanAudioV1 } from "../../../../../core/src/production-plan-audio-v1.ts";
import type { StudioBindingState } from "../contract.ts";

type AudioRecording = ProductionPlanAudioV1["recordings"][number];
type AudioCastMember = ProductionPlanAudioV1["cast"][number];

export function studioAudioPlanOf(state: StudioBindingState): ProductionPlanAudioV1 | null {
  return state.audioPlan?.ok ? state.audioPlan.plan : null;
}

export function recordingOf(plan: ProductionPlanAudioV1, id: string): AudioRecording | null {
  return plan.recordings.find((recording) => recording.id === id) ?? null;
}

export function studioAudioRecordingsInOrder(plan: ProductionPlanAudioV1): AudioRecording[] {
  return [...plan.recordings].sort((a, b) => a.order - b.order);
}

/** Script order, not the order in which line ids happened to be entered on a recording. */
export function studioAudioLinesOf(plan: ProductionPlanAudioV1, recordingId: string): ProductionPlanAudioV1["lines"] {
  return plan.lines.filter((line) => line.recordingId === recordingId);
}

/** Do not silently drop an unknown speaker: recording intake must check every person's consent. */
export function studioAudioSpeakersOf(plan: ProductionPlanAudioV1, recording: AudioRecording): AudioCastMember[] {
  return recording.speakerIds.map((id) => {
    const member = plan.cast.find((candidate) => candidate.id === id);
    if (member === undefined) throw new Error(`recording ${recording.id} names unknown speaker ${id}`);
    return member;
  });
}
