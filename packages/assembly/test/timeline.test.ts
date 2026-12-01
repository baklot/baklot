import { describe, expect, it } from "bun:test";
import type { ShotId } from "../../core/src/domain.ts";
import {
  audioSamplesToFrames,
  buildTimeline,
  measuredSecondsToFrames,
  rationalSecondsToFrames,
  type ShotTimelineInput,
} from "../src/timeline.ts";

describe("timeline arithmetic and handles", () => {
  it("checks both handles and places every supported effect as an overlap", () => {
    for (const kind of ["dissolve", "fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"] as const) {
      for (const side of ["outgoing", "incoming"] as const) {
        const shots: ShotTimelineInput[] = [
          { id: "A" as ShotId, targetFrames: 100, handleFrames: side === "outgoing" ? 3 : 8 },
          { id: "B" as ShotId, targetFrames: 100, handleFrames: side === "incoming" ? 3 : 8 },
        ];
        const result = buildTimeline({ fps: 24, shots, defaultTransition: { kind, frames: 4 } });
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toMatchObject({ kind: "insufficient_handle", side });
      }
      const shots: ShotTimelineInput[] = [
        { id: "A" as ShotId, targetFrames: 100, handleFrames: 4 },
        { id: "B" as ShotId, targetFrames: 100, handleFrames: 4 },
      ];
      const result = buildTimeline({ fps: 24, shots, defaultTransition: { kind, frames: 4 } });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.timeline.totalFrames).toBe(196);
        expect(result.timeline.transitions[0]).toMatchObject({ kind, startFrame: 96, frames: 4 });
      }
    }
  });

  it("refuses a cut with nonzero frames", () => {
    const shots: ShotTimelineInput[] = [
      { id: "A" as ShotId, targetFrames: 100, handleFrames: 4 },
      { id: "B" as ShotId, targetFrames: 100, handleFrames: 4 },
    ];
    expect(buildTimeline({ fps: 24, shots, defaultTransition: { kind: "cut", frames: 1 } }).ok).toBe(false);
  });

  it("60 shots of 5 seconds at 30fps with 59 dissolves of 15 frames yields exactly 8115 frames", () => {
    // Hand-worked example from specification:
    // 60 shots of 5 seconds at 30fps = 150 frames each.
    // Hard cuts: 60 * 150 = 9000 frames.
    // 59 dissolves of 15 frames each consume 15 frames of handle and overlap 15 frames.
    // 9000 - (59 * 15) = 9000 - 885 = 8115 frames.
    const fps = 30;
    const shotCount = 60;
    const durationPerShot = 5 * fps; // 150 frames
    const handlePerShot = 15; // 15 frames of handle

    const shots: ShotTimelineInput[] = [];
    for (let i = 0; i < shotCount; i++) {
      shots.push({
        id: `S${String(i).padStart(2, "0")}` as ShotId,
        targetFrames: durationPerShot,
        handleFrames: handlePerShot,
      });
    }

    // First: verify hard cuts (defaultTransition cut)
    const cutResult = buildTimeline({
      fps,
      shots,
      defaultTransition: { kind: "cut", frames: 0 },
    });
    expect(cutResult.ok).toBe(true);
    if (!cutResult.ok) return;
    expect(cutResult.timeline.totalFrames).toBe(9000);

    // Second: verify 59 dissolves of 15 frames each
    const dissolveResult = buildTimeline({
      fps,
      shots,
      defaultTransition: { kind: "dissolve", frames: 15 },
    });
    expect(dissolveResult.ok).toBe(true);
    if (!dissolveResult.ok) return;

    // The function must produce 8115 and this test must state it
    expect(dissolveResult.timeline.totalFrames).toBe(8115);
    expect(dissolveResult.timeline.shots.length).toBe(60);
    expect(dissolveResult.timeline.transitions.length).toBe(59);

    // Verify shot placements
    // Shot 0: starts at 0, ends at 150
    expect(dissolveResult.timeline.shots[0]!.timelineStartFrame).toBe(0);
    expect(dissolveResult.timeline.shots[0]!.timelineEndFrame).toBe(150);

    // Shot 1: starts at 150 - 15 = 135, ends at 135 + 150 = 285
    expect(dissolveResult.timeline.shots[1]!.timelineStartFrame).toBe(135);
    expect(dissolveResult.timeline.shots[1]!.timelineEndFrame).toBe(285);

    // Shot 59: starts at 59 * 135 = 7965, ends at 7965 + 150 = 8115
    expect(dissolveResult.timeline.shots[59]!.timelineStartFrame).toBe(7965);
    expect(dissolveResult.timeline.shots[59]!.timelineEndFrame).toBe(8115);
  });

  it("refuses a dissolve when a shot has insufficient handleFrames and names the offending shot", () => {
    const fps = 30;
    const shots: ShotTimelineInput[] = [
      { id: "shot-01" as ShotId, targetFrames: 90, handleFrames: 20 },
      { id: "shot-02" as ShotId, targetFrames: 90, handleFrames: 8 }, // Only 8 frames of handle!
      { id: "shot-03" as ShotId, targetFrames: 90, handleFrames: 20 },
    ];

    // Transition 1 requires 15 frames of dissolve between shot-01 and shot-02.
    // shot-02 only has 8 frames of incoming handle.
    const result = buildTimeline({
      fps,
      shots,
      defaultTransition: { kind: "dissolve", frames: 15 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.kind).toBe("insufficient_handle");
    if (result.error.kind === "insufficient_handle") {
      expect(result.error.shotId).toBe("shot-02" as ShotId);
      expect(result.error.requiredFrames).toBe(15);
      expect(result.error.actualFrames).toBe(8);
      expect(result.error.side).toBe("incoming");
      expect(result.error.transitionIndex).toBe(0);
    }
  });

  it("refuses a dissolve when outgoing shot lacks sufficient handleFrames", () => {
    const fps = 30;
    const shots: ShotTimelineInput[] = [
      { id: "shot-01" as ShotId, targetFrames: 90, handleFrames: 10 }, // Only 10 frames of handle
      { id: "shot-02" as ShotId, targetFrames: 90, handleFrames: 20 },
    ];

    const result = buildTimeline({
      fps,
      shots,
      defaultTransition: { kind: "dissolve", frames: 15 },
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;

    expect(result.error.kind).toBe("insufficient_handle");
    if (result.error.kind === "insufficient_handle") {
      expect(result.error.shotId).toBe("shot-01" as ShotId);
      expect(result.error.requiredFrames).toBe(15);
      expect(result.error.actualFrames).toBe(10);
      expect(result.error.side).toBe("outgoing");
    }
  });

  it("does not silently fall back to a hard cut when handles are insufficient", () => {
    const shots: ShotTimelineInput[] = [
      { id: "A" as ShotId, targetFrames: 100, handleFrames: 0 },
      { id: "B" as ShotId, targetFrames: 100, handleFrames: 0 },
    ];

    const result = buildTimeline({
      fps: 24,
      shots,
      defaultTransition: { kind: "dissolve", frames: 12 },
    });

    // Must be an error, never a silent fallback to 200 frames hard cut
    expect(result.ok).toBe(false);
  });

  it("converts audio sample offsets with exact rational arithmetic", () => {
    // 48000 Hz sample rate at 24 fps
    // 2000 samples = exactly 1 frame (48000 / 24 = 2000)
    expect(audioSamplesToFrames(2000, 48000, 24)).toBe(1);
    expect(audioSamplesToFrames(4000, 48000, 24)).toBe(2);
    expect(audioSamplesToFrames(48000, 48000, 24)).toBe(24);

    // 44100 Hz sample rate at 30 fps
    // 44100 / 30 = 1470 samples per frame exactly
    expect(audioSamplesToFrames(1470, 44100, 30)).toBe(1);
    expect(audioSamplesToFrames(2940, 44100, 30)).toBe(2);
    expect(audioSamplesToFrames(44100, 44100, 30)).toBe(30);

    // Exact rational seconds
    expect(rationalSecondsToFrames(1, 2, 30)).toBe(15); // 0.5s at 30fps = 15 frames
    expect(rationalSecondsToFrames(10, 1, 24)).toBe(240); // 10s at 24fps = 240 frames

    // Measured seconds
    expect(measuredSecondsToFrames(1.5, 30)).toBe(45);
  });

  it("aligns measured narration cues to shots without character-count estimates", () => {
    const shots: ShotTimelineInput[] = [
      { id: "S01" as ShotId, targetFrames: 90, handleFrames: 0 },
      { id: "S02" as ShotId, targetFrames: 120, handleFrames: 0 },
    ];

    // Cue 1: measured 3.0 seconds (90 frames at 30fps), aligned to S01
    // Cue 2: measured 48000 samples at 48000Hz (1.0s = 30 frames at 30fps), aligned to S02 with +10 offset
    const result = buildTimeline({
      fps: 30,
      shots,
      narrationCues: [
        {
          id: "cue-01",
          measuredDuration: { kind: "seconds", seconds: 3.0 },
          alignToShotId: "S01" as ShotId,
        },
        {
          id: "cue-02",
          measuredDuration: { kind: "samples", samples: 48000, sampleRate: 48000 },
          alignToShotId: "S02" as ShotId,
          offsetFramesFromShot: 10,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const timeline = result.timeline;
    expect(timeline.narration.length).toBe(2);

    expect(timeline.narration[0]!.startFrame).toBe(0);
    expect(timeline.narration[0]!.durationInFrames).toBe(90);
    expect(timeline.narration[0]!.endFrame).toBe(90);

    // S02 starts at frame 90. Cue 2 starts at 90 + 10 = 100
    expect(timeline.narration[1]!.startFrame).toBe(100);
    expect(timeline.narration[1]!.durationInFrames).toBe(30);
    expect(timeline.narration[1]!.endFrame).toBe(130);
  });

  it("reports talk_over when an aligned narration cue overruns into the next aligned cue", () => {
    const shots: ShotTimelineInput[] = [
      { id: "S01" as ShotId, targetFrames: 90, handleFrames: 0 },
      { id: "S02" as ShotId, targetFrames: 90, handleFrames: 0 },
    ];

    // Cue 1 aligned to S01 starts at 0, but duration is 4.0s = 120 frames (> 90 frames of S01).
    // Cue 2 aligned to S02 starts at 90, duration 30 frames (ends at 120).
    // Overlap: frames 90-120 (30 frames).
    const result = buildTimeline({
      fps: 30,
      shots,
      narrationCues: [
        {
          id: "cue-01",
          measuredDuration: { kind: "seconds", seconds: 4.0 },
          alignToShotId: "S01" as ShotId,
        },
        {
          id: "cue-02",
          measuredDuration: { kind: "seconds", seconds: 1.0 },
          alignToShotId: "S02" as ShotId,
        },
      ],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("talk_over");
    if (result.error.kind !== "talk_over") return;
    expect(result.error.conflicts.length).toBe(1);
    expect(result.error.conflicts[0]!.first).toBe("cue-01");
    expect(result.error.conflicts[0]!.second).toBe("cue-02");
    expect(result.error.conflicts[0]!.startFrame).toBe(90);
    expect(result.error.conflicts[0]!.endFrame).toBe(120);
    expect(result.error.conflicts[0]!.overlapFrames).toBe(30);
  });

  it("reports talk_over when an aligned cue overlaps with a shot native dialogue window", () => {
    const shots: ShotTimelineInput[] = [
      {
        id: "S01" as ShotId,
        targetFrames: 90,
        handleFrames: 0,
        nativeSpeech: {
          speakerId: "character_lead",
          fromFrame: 30,
          toFrame: 70,
        },
      },
      { id: "S02" as ShotId, targetFrames: 90, handleFrames: 0 },
    ];

    // Cue starts at 20 and runs for 60 frames (ends at 80).
    // Native speech runs from 30 to 70.
    // Overlap: frames 30-70 (40 frames).
    const result = buildTimeline({
      fps: 30,
      shots,
      narrationCues: [
        {
          id: "cue-narrator",
          measuredDuration: { kind: "frames", frames: 60 },
          alignToShotId: "S01" as ShotId,
          offsetFramesFromShot: 20,
        },
      ],
    });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.kind).toBe("talk_over");
    if (result.error.kind !== "talk_over") return;
    expect(result.error.conflicts.length).toBe(1);
    expect(result.error.conflicts[0]!.first).toBe("cue-narrator");
    expect(result.error.conflicts[0]!.second).toBe("shot:S01");
    expect(result.error.conflicts[0]!.startFrame).toBe(30);
    expect(result.error.conflicts[0]!.endFrame).toBe(70);
    expect(result.error.conflicts[0]!.overlapFrames).toBe(40);
  });

  it("reserves only the playable duration of a dissolving native-speech shot", () => {
    const result = buildTimeline({
      fps: 30,
      shots: [
        {
          id: "S01" as ShotId,
          targetFrames: 90,
          handleFrames: 15,
          nativeSpeech: { speakerId: "character_lead" },
        },
        { id: "S02" as ShotId, targetFrames: 90, handleFrames: 15 },
      ],
      defaultTransition: { kind: "dissolve", frames: 15 },
      narrationCues: [
        {
          id: "cue-after-dialogue",
          measuredDuration: { kind: "frames", frames: 30 },
          alignToShotId: "S02" as ShotId,
          offsetFramesFromShot: 15,
        },
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const native = result.timeline.shots[0]?.nativeSpeech;
    expect(native).toEqual({
      speakerId: "character_lead",
      text: undefined,
      fromFrame: 15,
      toFrame: 105,
      volume: 1,
    });
  });

  it("refuses native speech extending into a dissolving shot handle", () => {
    expect(() =>
      buildTimeline({
        fps: 30,
        shots: [
          {
            id: "S01" as ShotId,
            targetFrames: 90,
            handleFrames: 15,
            nativeSpeech: {
              speakerId: "character_lead",
              fromFrame: 0,
              toFrame: 105,
            },
          },
          { id: "S02" as ShotId, targetFrames: 90, handleFrames: 15 },
        ],
        defaultTransition: { kind: "dissolve", frames: 15 },
      })
    ).toThrow("S01");
  });
});

