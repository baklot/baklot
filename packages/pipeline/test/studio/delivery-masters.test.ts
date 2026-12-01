import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { studioDeliverySlug, studioExportFilename, studioHandoffFilename, studioMasterFilename, studioPodcastChapters, studioSidecarFilename, studioTimelineFilename, studioWebVtt } from "../../src/hosted/studio/delivery/sidecars.ts";
import { StudioDeliveryFailure } from "../../src/hosted/studio/delivery/failure.ts";
import type { Script } from "../../../core/src/studio/documents/script.ts";
import type { PictureMasterSpec } from "../../../core/src/studio/documents/master-spec.ts";
import { MASTER_MP3_SAMPLE_ALLOWANCE, masterSoundLengthDifference, type MasterOutcome } from "../../../bridge/src/inspection/master-contract.ts";
import type { ArtifactDigest } from "../../../core/src/domain.ts";
import type { DeliveryFailureCode } from "../../../core/src/studio/delivery-work.ts";
import { assertStudioMasterOutcome } from "../../src/hosted/studio/delivery/master-check.ts";
import { masterSpecConstraint } from "../../src/hosted/studio/delivery/master-spec-constraints.ts";

const cues = [
  { cueId: "line-two", fromFrame: 30, toFrame: 48, text: "Second" },
  { cueId: "line-one", fromFrame: 1, toFrame: 25, text: "A & B < C > D" },
];
const script: Script = { schemaVersion: 1, scenes: [
  { id: "one", heading: "First scene", argumentPurpose: "one", beatIds: ["beat-one"] },
  { id: "two", heading: 'Second "scene"', argumentPurpose: "two", beatIds: ["beat-two"] },
], lines: [ { id: "line-one", beatId: "beat-one", text: "first" }, { id: "line-two", beatId: "beat-two", text: "second" } ] };

describe("delivery sidecars", () => {
  test("writes sorted and escaped WebVTT byte for byte", () => {
    expect(studioWebVtt(cues, 24)).toBe(readFileSync(new URL("./fixtures/delivery-sidecar.vtt", import.meta.url), "utf8"));
  });
  test("writes chapters byte for byte and refuses a missing cue", () => {
    expect(studioPodcastChapters(script, cues, 24)).toBe(readFileSync(new URL("./fixtures/delivery-chapters.json", import.meta.url), "utf8"));
    try { studioPodcastChapters(script, cues.slice(0, 1), 24); throw new Error("accepted missing cue"); }
    catch (error) { expect(error).toBeInstanceOf(StudioDeliveryFailure); expect((error as StudioDeliveryFailure).code).toBe("spec_missing"); expect((error as Error).message).toBe("chapters need a caption cue for line line-one"); }
  });
  test("names files from a bounded production slug", () => {
    expect(studioDeliverySlug("  The Work & Life! ")).toBe("the-work-life");
    expect(studioDeliverySlug("!!!")).toBe("production");
    expect(studioDeliverySlug("x".repeat(80))).toHaveLength(48);
    expect(studioMasterFilename("My Film", "16x9", "mp4")).toBe("my-film-16x9.mp4");
    expect(studioSidecarFilename("My Film", "16x9", "captions")).toBe("my-film-16x9-captions.vtt");
    expect(studioSidecarFilename("My Film", "sound", "chapters")).toBe("my-film-sound-chapters.json");
    expect(studioHandoffFilename("My Film", 2)).toBe("my-film-v2.otioz");
    expect(studioTimelineFilename("My Film", 2)).toBe("my-film-v2.otio");
    expect(studioExportFilename("My Film", 2)).toBe("my-film-audit-2.json");
  });
});

describe("master output guards", () => {
  const spec: PictureMasterSpec = { schemaVersion: 1, deliverableId: "16x9", kind: "picture", container: "mp4", codec: "h264", colour: "bt709",
    raster: { width: 1920, height: 1080 }, fps: 24, audio: { codec: "aac", sampleRate: 48000, channels: 2 }, captionFormat: "none",
    loudness: { targetLufs: -16, toleranceLu: 1, maxLoudnessRangeLu: 10, maxTruePeakDbfs: -1 } };
  const source = { container: "mp4", videoCodec: "h264", audioCodec: "aac", width: 1920, height: 1080, fps: 24, frames: 100,
    sampleRate: 48000, channels: 2, sampleCount: 200000, integratedLufs: -18, loudnessRangeLu: 5, truePeakDbfs: -4 };
  const output = { ...source, integratedLufs: -16, truePeakDbfs: -2 };
  const outcome: MasterOutcome = { kind: "master", gainDb: 2, probe: source,
    loudness: { integratedLufs: -18, loudnessRangeLu: 5, truePeakDbfs: -4 },
    output: { digest: `sha256:${"a".repeat(64)}` as ArtifactDigest, bytes: 1, facts: output, loudness: { integratedLufs: -16, loudnessRangeLu: 5, truePeakDbfs: -2 } },
    commands: { encode: "encode", probe: "probe", loudness: "loudness" }, tool: { name: "ffmpeg", version: "1" } };
  function rejected(value: MasterOutcome, code: DeliveryFailureCode, format = spec): void {
    try { assertStudioMasterOutcome(format, value, 100); throw new Error("accepted invalid output"); }
    catch (error) { expect(error).toBeInstanceOf(StudioDeliveryFailure); expect((error as StudioDeliveryFailure).code).toBe(code); expect((error as StudioDeliveryFailure).deliverableId).toBe("16x9"); }
  }
  test("accepts a measured conforming master", () => { expect(() => assertStudioMasterOutcome(spec, outcome, 100)).not.toThrow(); });
  test("checks each picture deliverable constraint and kind", () => {
    const picture = { kind: "picture" as const, aspect: "16:9" as const, resolution: { width: 1920, height: 1080 }, fps: 24 };
    expect(masterSpecConstraint(spec, picture)).toBeNull();
    expect(masterSpecConstraint({ ...spec, raster: { width: 1280, height: 800 } }, picture)).toBe("aspect_differs");
    expect(masterSpecConstraint({ ...spec, raster: { width: 3840, height: 2160 } }, picture)).toBe("cannot_upscale");
    expect(masterSpecConstraint({ ...spec, fps: 30 }, picture)).toBe("rate_differs");
    expect(masterSpecConstraint(spec, { kind: "sound", mixTarget: "stereo" })).toBe("format_differs");
  });
  test("rejects upscaling", () => { rejected({ ...outcome, probe: { ...source, width: 1280, height: 720 } }, "cannot_upscale"); });
  test("rejects source true peak after gain", () => { rejected({ ...outcome, loudness: { ...outcome.loudness, truePeakDbfs: -2 } }, "true_peak"); });
  test("rejects wrong output loudness", () => { rejected({ ...outcome, output: { ...outcome.output, loudness: { ...outcome.output.loudness, integratedLufs: -20 } } }, "loudness"); });
  test("rejects a frame count change", () => { rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, frames: 99 } } }, "frames_differ"); });
  test("rejects a master whose playable sound is shorter than the program's", () => { rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, sampleCount: 100000 } } }, "frames_differ"); });
  test("rejects a master or a program whose playable sound was not measured", () => {
    rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, sampleCount: null } } }, "source_unreadable");
    rejected({ ...outcome, probe: { ...source, sampleCount: null } }, "source_unreadable");
  });
  test("lets only an MP3 differ by a frame, and a rate conversion by the sample it rounds", () => {
    const pair = (container: string, rate: number, count: number) => masterSoundLengthDifference({ sampleCount: 144000, sampleRate: 48000 }, { sampleCount: count, sampleRate: rate, container });
    expect(pair("mp3", 44100, 132300)).toEqual({ expected: 132300, actual: 132300, allowed: MASTER_MP3_SAMPLE_ALLOWANCE });
    expect(pair("wav", 48000, 144000)).toEqual({ expected: 144000, actual: 144000, allowed: 0 });
    expect(pair("m4a", 44100, 132300)?.allowed).toBe(1);
    expect(masterSoundLengthDifference({ sampleCount: null, sampleRate: 48000 }, { sampleCount: 1, sampleRate: 48000, container: "wav" })).toBeNull();
  });
  test("rejects a different output format", () => { rejected({ ...outcome, output: { ...outcome.output, facts: { ...output, container: "wav" } } }, "format_differs"); });
  test("rejects a gain the worker did not compute from the measured loudness", () => { rejected({ ...outcome, gainDb: 1 }, "loudness"); });
});
