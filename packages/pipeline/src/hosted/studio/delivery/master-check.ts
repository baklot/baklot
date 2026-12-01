import type { MasterSpec } from "../../../../../core/src/studio/documents/master-spec.ts";
import { masterSoundLengthDifference, type MasterOutcome } from "../../../../../bridge/src/inspection/master-contract.ts";
import { StudioDeliveryFailure } from "./failure.ts";

/** Checks the source and measured output independently of the worker's own checks. */
export function assertStudioMasterOutcome(spec: MasterSpec, outcome: MasterOutcome, programFrames: number): void {
  const id = spec.deliverableId, source = outcome.probe, output = outcome.output.facts, loudness = spec.loudness;
  if (spec.kind === "picture") {
    if (source.width === null || source.height === null || source.fps === null) throw new StudioDeliveryFailure("source_unreadable", "The finished program could not be read.", id);
    if (spec.raster.width * source.height !== spec.raster.height * source.width) throw new StudioDeliveryFailure("aspect_differs", "Its shape differs from the deliverable's. Change the deliverable instead.", id);
    if (spec.raster.width > source.width || spec.raster.height > source.height) throw new StudioDeliveryFailure("cannot_upscale", `It asks for ${spec.raster.width} by ${spec.raster.height}; the finished program is ${source.width} by ${source.height}, and the studio never enlarges a picture.`, id);
    if (spec.fps !== source.fps) throw new StudioDeliveryFailure("rate_differs", `It asks for ${spec.fps} frames a second; the finished program runs at ${source.fps}.`, id);
  }
  const delta = loudness.targetLufs - outcome.loudness.integratedLufs;
  const gain = Math.abs(delta) <= 0.05 ? 0 : Math.round(delta * 100) / 100;
  if (outcome.loudness.truePeakDbfs + gain > loudness.maxTruePeakDbfs) throw new StudioDeliveryFailure("true_peak", `Its loudest peak is ${outcome.loudness.truePeakDbfs + gain} dB; the format allows ${loudness.maxTruePeakDbfs} dB.`, id);
  if (loudness.maxLoudnessRangeLu !== null && outcome.loudness.loudnessRangeLu > loudness.maxLoudnessRangeLu) throw new StudioDeliveryFailure("loudness_range", `Its loudness range is ${outcome.loudness.loudnessRangeLu} LU; the format allows ${loudness.maxLoudnessRangeLu}.`, id);
  if (outcome.gainDb !== gain) throw new StudioDeliveryFailure("loudness", `It plays at ${outcome.output.loudness.integratedLufs} LUFS; the format asks for ${loudness.targetLufs}, plus or minus ${loudness.toleranceLu}.`, id);
  if (spec.kind === "picture" && output.frames !== programFrames) throw new StudioDeliveryFailure("frames_differ", `It runs ${output.frames} frames; the cut runs ${programFrames}.`, id);
  const length = masterSoundLengthDifference(source, output);
  if (length === null) throw new StudioDeliveryFailure("source_unreadable", "The playable length of the sound could not be measured.", id);
  if (Math.abs(length.actual - length.expected) > length.allowed) throw new StudioDeliveryFailure("frames_differ", `Its sound plays ${(length.actual / output.sampleRate).toFixed(2)} seconds; the finished program plays ${(length.expected / output.sampleRate).toFixed(2)}.`, id);
  const formatWrong = output.container !== spec.container || output.audioCodec !== (spec.kind === "picture" ? "aac" : spec.codec)
    || output.sampleRate !== (spec.kind === "picture" ? spec.audio.sampleRate : spec.sampleRate)
    || output.channels !== (spec.kind === "picture" ? spec.audio.channels : spec.channels)
    || (spec.kind === "picture" && (output.videoCodec !== "h264" || output.width !== spec.raster.width || output.height !== spec.raster.height || output.fps !== spec.fps));
  if (formatWrong) throw new StudioDeliveryFailure("format_differs", `It came out as ${output.container.toUpperCase()}, not ${spec.container.toUpperCase()}.`, id);
  const measured = outcome.output.loudness;
  if (Math.abs(measured.integratedLufs - loudness.targetLufs) > loudness.toleranceLu) throw new StudioDeliveryFailure("loudness", `It plays at ${measured.integratedLufs} LUFS; the format asks for ${loudness.targetLufs}, plus or minus ${loudness.toleranceLu}.`, id);
  if (measured.truePeakDbfs > loudness.maxTruePeakDbfs) throw new StudioDeliveryFailure("true_peak", `Its loudest peak is ${measured.truePeakDbfs} dB; the format allows ${loudness.maxTruePeakDbfs} dB.`, id);
  if (loudness.maxLoudnessRangeLu !== null && measured.loudnessRangeLu > loudness.maxLoudnessRangeLu) throw new StudioDeliveryFailure("loudness_range", `Its loudness range is ${measured.loudnessRangeLu} LU; the format allows ${loudness.maxLoudnessRangeLu}.`, id);
}
