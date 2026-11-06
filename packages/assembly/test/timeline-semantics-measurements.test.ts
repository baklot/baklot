import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { AssemblyRequest } from "../../core/src/ports.ts";
import { bedCadenceRegions } from "../src/remotion/cadence.ts";
import type { ResolvedAssembly } from "../src/otio/schema.ts";
import { verifyTimelineSemantics, type ExpectedRenderedOutcome } from "../../bridge/inspection-worker/timeline-semantics.ts";

const digest = (value: string) => `sha256:${createHash("sha256").update(value).digest("hex")}` as ArtifactDigest;

describe("timeline measurement and gain bindings", () => {
 it("rejects zero/unsafe measurement values and unexpected narration gain", () => {
  const video = digest("video"), audio = digest("audio"), archive = digest("archive"), content = digest("content");
  const shotId = "shot" as ShotId;
  const request: AssemblyRequest = { productionId: "p", fps: 24, width: 160, height: 90, shots: [{ shotId, digest: video, inFrame: 0, outFrame: 24 }], narration: [{ cueId: "cue", digest: audio, startFrame: 0 }], music: audio, captionsDigest: null, ambientBeds: [{ id: "bed", digest: audio, startFrame: 0, durationInFrames: 1 }], soundEffects: [{ id: "effect", digest: audio, triggerFrame: 0, durationInFrames: 1 }] };
  const assembly: ResolvedAssembly = {
   productionId: "p", width: 160, height: 90, fps: 24, totalFrames: 24, seed: "test",
   timeline: { fps: 24, totalFrames: 24, shots: [{ shotId, digest: video, timelineStartFrame: 0, timelineEndFrame: 24, durationInFrames: 24, inFrame: 0, outFrame: 24, incomingDissolveFrames: 0, outgoingDissolveFrames: 0 }], transitions: [], narration: [{ cueId: "cue", digest: audio, startFrame: 0, durationInFrames: 24, endFrame: 24 }] },
   media: [], shots: [{ shotId, digest: video, inFrame: 0, outFrame: 24, timelineStartFrame: 0, durationInFrames: 24, incomingDissolveFrames: 0, outgoingDissolveFrames: 0 }],
   narration: [{ cueId: "cue", digest: audio, startFrame: 0, durationFrames: 24, endFrame: 24, sourceStartFrame: 0 }],
   music: { digest: audio, startFrame: 0, durationInFrames: 24, sourceStartFrame: 0 },
   ambientBeds: [{ id: "bed", digest: audio, startFrame: 0, durationInFrames: 1, sourceStartFrame: 0 }],
   soundEffects: [{ id: "effect", digest: audio, triggerFrame: 0, durationInFrames: 1, sourceStartFrame: 0 }],
  };
  const outcome: ExpectedRenderedOutcome = { kind: "rendered", digest: digest("cut"), frames: 24, speech: [{ id: "cue", speakerId: null, source: "cue", startFrame: 0, endFrame: 24 }], shotBoundaries: [], cadence: bedCadenceRegions(24, undefined), timelineBundle: { archiveDigest: archive, contentDigest: content } };
  const input = { request, outcome, assembly, archiveDigest: archive, contentDigest: content, narrationMeasurements: [{ cueId: "cue", digest: audio, durationSeconds: 1, frames: 24 }], effectMeasurements: [{ id: "effect", digest: audio, durationSeconds: 1, frames: 24 }], bedMeasurements: [{ id: "bed", digest: audio, durationSeconds: 1, frames: 24 }], scoreMeasurement: { digest: audio, durationSeconds: 1, frames: 24 } };
  expect(() => verifyTimelineSemantics(input)).not.toThrow();
  expect(() => verifyTimelineSemantics({ ...input, narrationMeasurements: [{ ...input.narrationMeasurements[0]!, durationSeconds: 0, frames: 1 }] })).toThrow("Narration measurement");
  expect(() => verifyTimelineSemantics({ ...input, effectMeasurements: [{ ...input.effectMeasurements[0]!, durationSeconds: 0, frames: 0 }] })).toThrow("Effect measurement");
  expect(() => verifyTimelineSemantics({ ...input, bedMeasurements: [{ ...input.bedMeasurements[0]!, durationSeconds: 0, frames: 0 }] })).toThrow("Bed measurement");
  expect(() => verifyTimelineSemantics({ ...input, scoreMeasurement: { ...input.scoreMeasurement, durationSeconds: 0, frames: 0 } })).toThrow("Score measurement");
  for (const bad of [NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) expect(() => verifyTimelineSemantics({ ...input, narrationMeasurements: [{ ...input.narrationMeasurements[0]!, frames: bad }] })).toThrow("Narration measurement");
  expect(() => verifyTimelineSemantics({ ...input, assembly: { ...assembly, narration: [{ ...assembly.narration[0]!, volume: 0 }] } })).toThrow("narration 0");
 });
});
