import type { StudioListeningCueSheet } from "../../../pipeline/src/hosted/studio/animatic-record.ts";

export interface ListeningRoughFile { readonly digest: string; readonly mediaType: string }
export interface ListeningRoughLine { readonly lineId: string; readonly text: string; readonly file: ListeningRoughFile; readonly pauseSamples: number; readonly placeholder: boolean }
export interface ListeningRoughRequest {
 readonly sourceDigest: string;
 readonly productionId: string;
 readonly planDigest: string;
 readonly rate: number;
 readonly mixTarget: string;
 readonly recordings: readonly { readonly id: string; readonly lines: readonly ListeningRoughLine[] }[];
 readonly relations: readonly { readonly from: string; readonly to: string; readonly relation: "none" | "j_cut" | "l_cut" | "continuous_bed"; readonly overlapSamples: number }[];
 readonly score: ListeningRoughFile;
}
export interface ListeningRoughOutcome {
 readonly kind: "listening-rough";
 readonly sourceDigest: string;
 readonly cueSheetFile: { readonly digest: string; readonly bytes: number; readonly mediaType: "application/json" };
 readonly durationSamples: number;
 readonly program: { readonly digest: string; readonly bytes: number; readonly mediaType: "audio/mp4" };
 readonly voices: { readonly digest: string; readonly bytes: number; readonly mediaType: "audio/wav" };
 readonly timeline: { readonly digest: string; readonly bytes: number; readonly mediaType: "application/json" };
 readonly cueSheet: StudioListeningCueSheet;
 readonly linePeaks: readonly { readonly lineId: string; readonly peakDb: number }[];
 readonly loudness: { readonly integratedLufs: number; readonly truePeakDbfs: number };
 readonly tool: { readonly name: "ffmpeg"; readonly version: string };
 readonly commands: readonly { readonly id: string; readonly line: string; readonly inputs: readonly string[]; readonly outputSha256: string }[];
}
