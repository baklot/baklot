import { describe, expect, it } from "bun:test";
import {
  bedLocalFrame,
  computeAmbientVolume,
  musicEnvelopeFrame,
} from "../src/remotion/AudioLayers.tsx";
import { buildCompositionProps } from "../src/remotion/project.ts";
import type { AmbientBedSpec } from "../src/remotion/types.ts";
import type { Timeline } from "../src/timeline.ts";

const timeline: Timeline = {
  fps: 24,
  totalFrames: 100,
  shots: [{
    shotId: "A" as Timeline["shots"][number]["shotId"],
    timelineStartFrame: 0,
    timelineEndFrame: 100,
    durationInFrames: 100,
    inFrame: 0,
    outFrame: 100,
    incomingDissolveFrames: 0,
    outgoingDissolveFrames: 0,
  }],
  transitions: [],
  narration: [{
    cueId: "cue",
    startFrame: 20,
    durationInFrames: 30,
    endFrame: 50,
    sourceStartFrame: 8,
    volume: 0.7,
    duckTo: 0.15,
  }],
};

describe("OTIO composition playback mapping", () => {
  it("passes narration source, gain, and ducking, and fails a missing mapping", () => {
    expect(() => buildCompositionProps({
      timeline,
      width: 1920,
      height: 1080,
      shotMediaMap: { A: "a.mp4" },
    })).toThrow(/Missing mediaSrc mapping for narration cue/);

    const props = buildCompositionProps({
      timeline,
      width: 1920,
      height: 1080,
      shotMediaMap: { A: "a.mp4" },
      narrationMediaMap: { cue: "cue.mp3" },
      musicMediaSrc: "music.mp3",
      musicVolume: 0.4,
      musicDuckedVolume: 0.1,
      musicStartFrame: 12,
      musicDurationInFrames: 36,
      musicSourceStartFrame: 6,
      ambientBeds: [{ id: "bed", audioSrc: "bed.wav", startFrame: 80, durationInFrames: 50, sourceStartFrame: 4, fadeOutFrames: 10 }],
      soundEffects: [{ id: "hit", audioSrc: "hit.wav", triggerFrame: 10, durationInFrames: 48, sourceStartFrame: 2 }],
    });
    expect(props.narration?.[0]).toMatchObject({ sourceStartFrame: 8, volume: 0.7, duckTo: 0.15, startFrame: 20 });
    expect(props.music).toMatchObject({ startFrame: 12, durationInFrames: 36, sourceStartFrame: 6, volume: 0.4 });
    expect(props.music).not.toHaveProperty("fadeInFrames");
    expect(props.ambientBeds?.[0]?.sourceStartFrame).toBe(4);
    expect(props.soundEffects?.[0]?.sourceStartFrame).toBe(2);
  });

  it("keeps legacy music defaults and evaluates overhanging bed fades in global time", () => {
    const props = buildCompositionProps({
      timeline: { ...timeline, narration: [] },
      width: 1920,
      height: 1080,
      shotMediaMap: { A: "a.mp4" },
      musicMediaSrc: "music.mp3",
    });
    expect(props.music).toMatchObject({ startFrame: 0, sourceStartFrame: 0, durationInFrames: 100, volume: 0.3 });

    const bed: AmbientBedSpec = {
      id: "overhang",
      audioSrc: "bed.wav",
      startFrame: 80,
      durationInFrames: 50,
      fadeOutFrames: 10,
    };
    expect(bedLocalFrame(90, bed.startFrame)).toBe(10);
    expect(computeAmbientVolume(bedLocalFrame(90, bed.startFrame), bed)).toBe(1);
    expect(computeAmbientVolume(45, bed)).toBeLessThan(1);
    expect(musicEnvelopeFrame(90)).toBe(90);
  });
});
