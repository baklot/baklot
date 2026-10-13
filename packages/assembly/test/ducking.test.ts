import { describe, expect, it } from "bun:test";
import {
  computeAmbientVolume,
  computeDuckedVolume,
  DEFAULT_ATTACK_FRAMES,
  DEFAULT_DUCKED_VOLUME,
  DEFAULT_MUSIC_VOLUME,
  DEFAULT_RELEASE_FRAMES,
} from "../src/remotion/AudioLayers.tsx";
import type {
  AmbientBedSpec,
  RemotionNarrationSpec,
} from "../src/remotion/types.ts";

describe("dynamic audio ducking", () => {
  describe("volume envelope calculation during speech cues", () => {
    it("returns baseline music volume when no narration cues are present", () => {
      expect(computeDuckedVolume(0)).toBe(DEFAULT_MUSIC_VOLUME);
      expect(computeDuckedVolume(100)).toBe(DEFAULT_MUSIC_VOLUME);
      expect(computeDuckedVolume(500, [])).toBe(DEFAULT_MUSIC_VOLUME);
      expect(computeDuckedVolume(100, undefined, 0.5)).toBe(0.5);
    });

    it("dips volume during speech and returns to baseline between cues", () => {
      const cue1: RemotionNarrationSpec = {
        cueId: "cue-1",
        audioSrc: "narration_1.mp3",
        startFrame: 60,
        durationInFrames: 60, // 60..120
      };

      const cue2: RemotionNarrationSpec = {
        cueId: "cue-2",
        audioSrc: "narration_2.mp3",
        startFrame: 200,
        durationInFrames: 60, // 200..260
      };

      const narration = [cue1, cue2];
      const base = 0.35;
      const ducked = 0.12;

      // 1. Before cue 1 attack starts (attack starts at 60 - 15 = 45)
      expect(computeDuckedVolume(0, narration, base, ducked)).toBe(base);
      expect(computeDuckedVolume(40, narration, base, ducked)).toBe(base);
      expect(computeDuckedVolume(45, narration, base, ducked)).toBe(base);

      // 2. During cue 1 speech (frames 60..120)
      expect(computeDuckedVolume(60, narration, base, ducked)).toBe(ducked);
      expect(computeDuckedVolume(90, narration, base, ducked)).toBe(ducked);
      expect(computeDuckedVolume(120, narration, base, ducked)).toBe(ducked);

      // 3. Between cue 1 and cue 2:
      // Cue 1 release finishes at 120 + 25 = 145.
      // Cue 2 attack starts at 200 - 15 = 185.
      // Frames 145..185 must be at full baseline volume.
      expect(computeDuckedVolume(145, narration, base, ducked)).toBe(base);
      expect(computeDuckedVolume(160, narration, base, ducked)).toBe(base);
      expect(computeDuckedVolume(170, narration, base, ducked)).toBe(base);
      expect(computeDuckedVolume(185, narration, base, ducked)).toBe(base);

      // 4. During cue 2 speech (frames 200..260)
      expect(computeDuckedVolume(200, narration, base, ducked)).toBe(ducked);
      expect(computeDuckedVolume(230, narration, base, ducked)).toBe(ducked);
      expect(computeDuckedVolume(260, narration, base, ducked)).toBe(ducked);

      // 5. After cue 2 release finishes (260 + 25 = 285)
      expect(computeDuckedVolume(285, narration, base, ducked)).toBe(base);
      expect(computeDuckedVolume(320, narration, base, ducked)).toBe(base);
    });

    it("calculates exact midpoint values during attack and release ramps", () => {
      const cue: RemotionNarrationSpec = {
        cueId: "single-cue",
        audioSrc: "speech.mp3",
        startFrame: 100,
        durationInFrames: 50,
      };

      const base = 0.4;
      const ducked = 0.1;
      const attack = 20;
      const release = 30;

      // Attack midpoint: frame 90 is halfway between 80 and 100
      const attackMid = computeDuckedVolume(
        90,
        [cue],
        base,
        ducked,
        attack,
        release,
      );
      expect(attackMid).toBeCloseTo(0.25, 4);

      // Release midpoint: frame 165 is halfway between 150 and 180
      const releaseMid = computeDuckedVolume(
        165,
        [cue],
        base,
        ducked,
        attack,
        release,
      );
      expect(releaseMid).toBeCloseTo(0.25, 4);
    });
  });

  describe("attack and release smoothness", () => {
    it("ensures monotonic decrease during attack with bounded frame-to-frame delta", () => {
      const cue: RemotionNarrationSpec = {
        cueId: "smooth-cue",
        audioSrc: "voice.mp3",
        startFrame: 60,
        durationInFrames: 60,
      };

      const base = DEFAULT_MUSIC_VOLUME; // 0.35
      const ducked = DEFAULT_DUCKED_VOLUME; // 0.12
      const attackFrames = DEFAULT_ATTACK_FRAMES; // 15
      const maxAttackStep = (base - ducked) / attackFrames + 1e-6;

      const attackStart = cue.startFrame - attackFrames;
      const attackEnd = cue.startFrame;

      for (let f = attackStart + 1; f <= attackEnd; f++) {
        const prev = computeDuckedVolume(f - 1, [cue], base, ducked);
        const curr = computeDuckedVolume(f, [cue], base, ducked);

        // Monotonically non-increasing
        expect(curr).toBeLessThanOrEqual(prev);

        // No sudden jumps: step size is bounded exactly by linear slope
        const step = prev - curr;
        expect(step).toBeLessThanOrEqual(maxAttackStep);
      }
    });

    it("ensures monotonic increase during release with bounded frame-to-frame delta", () => {
      const cue: RemotionNarrationSpec = {
        cueId: "smooth-cue",
        audioSrc: "voice.mp3",
        startFrame: 60,
        durationInFrames: 60,
      };

      const base = DEFAULT_MUSIC_VOLUME; // 0.35
      const ducked = DEFAULT_DUCKED_VOLUME; // 0.12
      const releaseFrames = DEFAULT_RELEASE_FRAMES; // 25
      const maxReleaseStep = (base - ducked) / releaseFrames + 1e-6;

      const releaseStart = cue.startFrame + cue.durationInFrames;
      const releaseEnd = releaseStart + releaseFrames;

      for (let f = releaseStart + 1; f <= releaseEnd; f++) {
        const prev = computeDuckedVolume(f - 1, [cue], base, ducked);
        const curr = computeDuckedVolume(f, [cue], base, ducked);

        // Monotonically non-decreasing
        expect(curr).toBeGreaterThanOrEqual(prev);

        // No sudden jumps: step size is bounded exactly by linear slope
        const step = curr - prev;
        expect(step).toBeLessThanOrEqual(maxReleaseStep);
      }
    });

    it("has zero instant step jumps across the entire multi-cue timeline", () => {
      const narration: RemotionNarrationSpec[] = [
        {
          cueId: "c1",
          audioSrc: "1.mp3",
          startFrame: 30,
          durationInFrames: 40,
        },
        {
          cueId: "c2",
          audioSrc: "2.mp3",
          startFrame: 90,
          durationInFrames: 30,
        },
        {
          cueId: "c3",
          audioSrc: "3.mp3",
          startFrame: 140,
          durationInFrames: 50,
        },
      ];

      const base = 0.35;
      const ducked = 0.12;
      const maxAllowedStep =
        Math.max(
          (base - ducked) / DEFAULT_ATTACK_FRAMES,
          (base - ducked) / DEFAULT_RELEASE_FRAMES,
        ) + 1e-5;

      for (let f = 1; f <= 250; f++) {
        const prev = computeDuckedVolume(f - 1, narration, base, ducked);
        const curr = computeDuckedVolume(f, narration, base, ducked);

        const delta = Math.abs(curr - prev);
        expect(delta).toBeLessThanOrEqual(maxAllowedStep);
        expect(curr).toBeGreaterThanOrEqual(ducked);
        expect(curr).toBeLessThanOrEqual(base);
      }
    });

    it("handles overlapping cues smoothly without popping or exceeding bounds", () => {
      // Cue 2 starts before Cue 1 release finishes
      const narration: RemotionNarrationSpec[] = [
        {
          cueId: "c1",
          audioSrc: "1.mp3",
          startFrame: 40,
          durationInFrames: 30, // ends at 70, release runs 70..95
        },
        {
          cueId: "c2",
          audioSrc: "2.mp3",
          startFrame: 80, // attack starts at 80 - 15 = 65
          durationInFrames: 40,
        },
      ];

      const base = 0.35;
      const ducked = 0.12;
      const maxAllowedStep =
        Math.max(
          (base - ducked) / DEFAULT_ATTACK_FRAMES,
          (base - ducked) / DEFAULT_RELEASE_FRAMES,
        ) + 1e-5;

      for (let f = 1; f <= 160; f++) {
        const prev = computeDuckedVolume(f - 1, narration, base, ducked);
        const curr = computeDuckedVolume(f, narration, base, ducked);

        const delta = Math.abs(curr - prev);
        expect(delta).toBeLessThanOrEqual(maxAllowedStep);
        expect(curr).toBeGreaterThanOrEqual(ducked);
        expect(curr).toBeLessThanOrEqual(base);
      }
    });
  });

  describe("ambient bed volume curves", () => {
    it("renders ambient beds with smooth fade-in and fade-out curves", () => {
      const bed: AmbientBedSpec = {
        id: "wind-bed",
        audioSrc: "wind.mp3",
        startFrame: 0,
        durationInFrames: 100,
        volume: 0.8,
        fadeInFrames: 20,
        fadeOutFrames: 30,
      };

      // Fade-in start and end
      expect(computeAmbientVolume(0, bed)).toBe(0);
      expect(computeAmbientVolume(10, bed)).toBeCloseTo(0.4, 4);
      expect(computeAmbientVolume(20, bed)).toBeCloseTo(0.8, 4);

      // Sustained plateau
      expect(computeAmbientVolume(40, bed)).toBe(0.8);
      expect(computeAmbientVolume(60, bed)).toBe(0.8);

      // Fade-out starts at 100 - 30 = 70
      expect(computeAmbientVolume(70, bed)).toBe(0.8);
      expect(computeAmbientVolume(85, bed)).toBeCloseTo(0.4, 4);
      expect(computeAmbientVolume(100, bed)).toBe(0);

      // Check continuity
      for (let f = 1; f <= 100; f++) {
        const prev = computeAmbientVolume(f - 1, bed);
        const curr = computeAmbientVolume(f, bed);
        const delta = Math.abs(curr - prev);
        expect(delta).toBeLessThanOrEqual(0.8 / 20 + 1e-5);
      }
    });

    it("defaults to full volume when fade frames are zero or omitted", () => {
      const bed: AmbientBedSpec = {
        id: "room-tone",
        audioSrc: "room.mp3",
        startFrame: 0,
        durationInFrames: 60,
        volume: 0.6,
      };

      expect(computeAmbientVolume(0, bed)).toBe(0.6);
      expect(computeAmbientVolume(30, bed)).toBe(0.6);
      expect(computeAmbientVolume(60, bed)).toBe(0.6);
    });
  });

  describe("edge cases", () => {
    it("returns zero when base volume is zero or negative", () => {
      const cue: RemotionNarrationSpec = {
        cueId: "c1",
        audioSrc: "1.mp3",
        startFrame: 10,
        durationInFrames: 20,
      };

      expect(computeDuckedVolume(0, [cue], 0)).toBe(0);
      expect(computeDuckedVolume(15, [cue], -0.1)).toBe(0);
    });

    it("does not boost volume if ducked volume is set higher than base volume", () => {
      const cue: RemotionNarrationSpec = {
        cueId: "c1",
        audioSrc: "1.mp3",
        startFrame: 20,
        durationInFrames: 30,
      };

      // Base volume 0.08 is lower than requested ducked volume 0.12
      const volDuringSpeech = computeDuckedVolume(30, [cue], 0.08, 0.12);
      expect(volDuringSpeech).toBeLessThanOrEqual(0.08);
      expect(volDuringSpeech).toBe(0.08);
    });

    it("dips volume under a native dialogue span and under mixed narration and native spans", () => {
      const base = DEFAULT_MUSIC_VOLUME;
      const ducked = DEFAULT_DUCKED_VOLUME;

      const nativeSpan = { startFrame: 60, durationInFrames: 60 };

      // 1. Before attack starts (frame 40 <= 45): base
      expect(computeDuckedVolume(40, [], base, ducked, 15, 25, [nativeSpan])).toBe(base);

      // 2. Midpoint of attack (frame 52): between base and ducked
      const attackMid = computeDuckedVolume(52, [], base, ducked, 15, 25, [nativeSpan]);
      expect(attackMid).toBeLessThan(base);
      expect(attackMid).toBeGreaterThan(ducked);

      // 3. During native speech (frames 60..120): ducked
      expect(computeDuckedVolume(60, [], base, ducked, 15, 25, [nativeSpan])).toBe(ducked);
      expect(computeDuckedVolume(90, [], base, ducked, 15, 25, [nativeSpan])).toBe(ducked);
      expect(computeDuckedVolume(120, [], base, ducked, 15, 25, [nativeSpan])).toBe(ducked);

      // 4. After release finishes (120 + 25 = 145): base
      expect(computeDuckedVolume(145, [], base, ducked, 15, 25, [nativeSpan])).toBe(base);

      // 5. Mixed: narration at 200..260, native speech at 60..120
      const narrationCue: RemotionNarrationSpec = {
        cueId: "narration-01",
        audioSrc: "n.mp3",
        startFrame: 200,
        durationInFrames: 60,
      };
      expect(computeDuckedVolume(90, [narrationCue], base, ducked, 15, 25, [nativeSpan])).toBe(ducked);
      expect(computeDuckedVolume(230, [narrationCue], base, ducked, 15, 25, [nativeSpan])).toBe(ducked);
      expect(computeDuckedVolume(170, [narrationCue], base, ducked, 15, 25, [nativeSpan])).toBe(base);
    });
  });
});
