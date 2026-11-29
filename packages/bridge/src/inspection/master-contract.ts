import type { ArtifactDigest } from "../../../core/src/domain.ts";

export interface MasterRequest {
 readonly sourceDigest: string;
 readonly master: { readonly kind: "picture" | "sound"; readonly container: string; readonly codec: string; readonly width: number | null; readonly height: number | null; readonly fps: number | null; readonly sampleRate: number; readonly channels: number; readonly loudness: { readonly targetLufs: number; readonly toleranceLu: number; readonly maxLoudnessRangeLu: number | null; readonly maxTruePeakDbfs: number }; readonly programFrames: number };
}
export interface MasterLoudness { readonly integratedLufs: number; readonly loudnessRangeLu: number; readonly truePeakDbfs: number }
export interface MasterFacts extends MasterLoudness { readonly container: string; readonly videoCodec: string | null; readonly audioCodec: string; readonly width: number | null; readonly height: number | null; readonly fps: number | null; readonly frames: number | null; readonly sampleRate: number; readonly channels: number; readonly sampleCount: number | null }
export interface MasterOutcome { readonly kind: "master"; readonly gainDb: number; readonly probe: MasterFacts; readonly loudness: MasterLoudness; readonly output: { readonly digest: ArtifactDigest; readonly bytes: number; readonly facts: MasterFacts; readonly loudness: MasterLoudness }; readonly commands: { readonly encode: string; readonly probe: string; readonly loudness: string }; readonly tool: { readonly name: "ffmpeg"; readonly version: string } }
export type MasterFailureCode = "cannot_upscale" | "aspect_differs" | "rate_differs" | "true_peak" | "loudness" | "loudness_range" | "frames_differ" | "format_differs" | "source_unreadable" | "too_long" | "worker_unavailable";
