import type { ArtifactDigest } from "../../../core/src/domain.ts";

export interface MasterRequest {
 readonly sourceDigest: string;
 readonly master: { readonly kind: "picture" | "sound"; readonly container: string; readonly codec: string; readonly width: number | null; readonly height: number | null; readonly fps: number | null; readonly sampleRate: number; readonly channels: number; readonly loudness: { readonly targetLufs: number; readonly toleranceLu: number; readonly maxLoudnessRangeLu: number | null; readonly maxTruePeakDbfs: number }; readonly programFrames: number };
}
export interface MasterLoudness { readonly integratedLufs: number; readonly loudnessRangeLu: number; readonly truePeakDbfs: number }
export interface MasterFacts extends MasterLoudness { readonly container: string; readonly videoCodec: string | null; readonly audioCodec: string; readonly width: number | null; readonly height: number | null; readonly fps: number | null; readonly frames: number | null; readonly sampleRate: number; readonly channels: number; readonly sampleCount: number | null }
export interface MasterOutcome { readonly kind: "master"; readonly gainDb: number; readonly probe: MasterFacts; readonly loudness: MasterLoudness; readonly output: { readonly digest: ArtifactDigest; readonly bytes: number; readonly facts: MasterFacts; readonly loudness: MasterLoudness }; readonly commands: { readonly encode: string; readonly probe: string; readonly loudness: string }; readonly tool: { readonly name: "ffmpeg"; readonly version: string } }
export type MasterFailureCode = "cannot_upscale" | "aspect_differs" | "rate_differs" | "true_peak" | "loudness" | "loudness_range" | "frames_differ" | "format_differs" | "source_unreadable" | "too_long" | "worker_unavailable";

/** An MP3 frame is 1152 samples: the one frame an encoder's last block may differ from the source's sound by. */
export const MASTER_MP3_SAMPLE_ALLOWANCE = 1152;

/**
 * The samples a master's sound must play, from the samples the source plays (both decoded, never read from stream metadata, which
 * counts an MP3's encoder delay and padding). Null when either count was not measured. Nothing the allowance covers is more than a
 * frame, so a truncated or lengthened master is refused: an MP3 may differ by one frame, a sample-rate conversion by the sample it rounds.
 */
export function masterSoundLengthDifference(source: { readonly sampleCount: number | null; readonly sampleRate: number }, output: { readonly sampleCount: number | null; readonly sampleRate: number; readonly container: string }): { readonly expected: number; readonly actual: number; readonly allowed: number } | null {
 if (source.sampleCount === null || output.sampleCount === null) return null;
 const expected = Math.round(source.sampleCount * output.sampleRate / source.sampleRate);
 const allowed = output.container === "mp3" ? MASTER_MP3_SAMPLE_ALLOWANCE : source.sampleRate === output.sampleRate ? 0 : 1;
 return { expected, actual: output.sampleCount, allowed };
}
