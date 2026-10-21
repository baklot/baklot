import { describe, expect, it } from "bun:test";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { NativeSpeech } from "../../core/src/speech.ts";
import type {
  AssemblyBedPlacement,
  AssemblyEffectPlacement,
  LoudnessExpectation,
} from "../../core/src/ports.ts";
import type { FilmLookOptions } from "../src/film-look.ts";
import type {
  RemotionCaptionSpec,
  RemotionGraphicSpec,
} from "../src/remotion/types.ts";
import type {
  Timeline,
  TimelineNarrationPlacement,
  TimelineShotPlacement,
  TimelineTransitionPlacement,
} from "../src/timeline.ts";
import {
  assemblyToOtio,
  deserializeOtio,
  digestFromTargetUrl,
  extractMediaReferences,
  mediaExtension,
  mediaRelativePath,
  otioToAssembly,
  parseOtioToAssembly,
  serializeOtio,
} from "../src/otio/convert.ts";
import {
  createRationalTime,
  createTimeRange,
  type OtioClip,
  type OtioGap,
  type OtioTimeline,
  type OtioTrack,
  type OtioTransition,
  type ResolvedAssembly,
} from "../src/otio/schema.ts";

describe("OTIO Converter & Schema (Slice A)", () => {
  const fps = 24;
  const shotDigest1 = "sha256:1111111111111111111111111111111111111111111111111111111111111111" as ArtifactDigest;
  const shotDigest2 = "sha256:2222222222222222222222222222222222222222222222222222222222222222" as ArtifactDigest;
  const shotDigest3 = "sha256:3333333333333333333333333333333333333333333333333333333333333333" as ArtifactDigest;
  const cueDigest1 = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" as ArtifactDigest;
  const cueDigest2 = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb" as ArtifactDigest;
  const musicDigest = "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc" as ArtifactDigest;
  const bedDigest = "sha256:dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd" as ArtifactDigest;
  const sfxDigest = "sha256:eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" as ArtifactDigest;
  const captionsDigest = "sha256:ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff" as ArtifactDigest;

  it("converts media types and relative POSIX paths deterministically", () => {
    expect(mediaExtension("video/mp4")).toBe("mp4");
    expect(mediaExtension("audio/wav")).toBe("wav");
    expect(mediaExtension("audio/mpeg")).toBe("mp3");
    expect(mediaExtension("application/json")).toBe("json");

    const relPath = mediaRelativePath(shotDigest1, "video/mp4");
    expect(relPath).toBe("media/1111111111111111111111111111111111111111111111111111111111111111.mp4");

    const extractedDigest = digestFromTargetUrl(relPath);
    expect(extractedDigest).toBe(shotDigest1);
  });

  it("exact roundtrip of serial hard cuts", () => {
    const shots: TimelineShotPlacement[] = [
      {
        shotId: "shot_01" as ShotId,
        digest: shotDigest1,
        timelineStartFrame: 0,
        timelineEndFrame: 60,
        durationInFrames: 60,
        inFrame: 10,
        outFrame: 70,
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 0,
      },
      {
        shotId: "shot_02" as ShotId,
        digest: shotDigest2,
        timelineStartFrame: 60,
        timelineEndFrame: 120,
        durationInFrames: 60,
        inFrame: 0,
        outFrame: 60,
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 0,
      },
    ];

    const timeline: Timeline = {
      fps,
      totalFrames: 120,
      shots,
      transitions: [],
      narration: [],
    };

    const assembly: ResolvedAssembly = {
      productionId: "prod_hard_cuts",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 120,
      timeline,
      media: [
        { digest: shotDigest1, mediaType: "video/mp4", relativePath: mediaRelativePath(shotDigest1, "video/mp4"), kind: "shot", shotId: "shot_01" as ShotId },
        { digest: shotDigest2, mediaType: "video/mp4", relativePath: mediaRelativePath(shotDigest2, "video/mp4"), kind: "shot", shotId: "shot_02" as ShotId },
      ],
      shots: [
        { shotId: "shot_01" as ShotId, digest: shotDigest1, inFrame: 10, outFrame: 70, timelineStartFrame: 0, durationInFrames: 60 },
        { shotId: "shot_02" as ShotId, digest: shotDigest2, inFrame: 0, outFrame: 60, timelineStartFrame: 60, durationInFrames: 60 },
      ],
      narration: [],
      seed: "seed-cuts",
    };

    const otio = assemblyToOtio(assembly);
    expect(otio.OTIO_SCHEMA).toBe("Timeline.1");
    expect(otio.tracks.children.length).toBeGreaterThanOrEqual(1);

    const json = serializeOtio(otio);
    const roundtripped = parseOtioToAssembly(json);

    expect(roundtripped.productionId).toBe("prod_hard_cuts");
    expect(roundtripped.totalFrames).toBe(120);
    expect(roundtripped.timeline.shots.length).toBe(2);

    expect(roundtripped.timeline.shots[0]!.shotId).toBe("shot_01" as ShotId);
    expect(roundtripped.timeline.shots[0]!.timelineStartFrame).toBe(0);
    expect(roundtripped.timeline.shots[0]!.timelineEndFrame).toBe(60);
    expect(roundtripped.timeline.shots[0]!.durationInFrames).toBe(60);
    expect(roundtripped.timeline.shots[0]!.inFrame).toBe(10);
    expect(roundtripped.timeline.shots[0]!.outFrame).toBe(70);

    expect(roundtripped.timeline.shots[1]!.shotId).toBe("shot_02" as ShotId);
    expect(roundtripped.timeline.shots[1]!.timelineStartFrame).toBe(60);
    expect(roundtripped.timeline.shots[1]!.timelineEndFrame).toBe(120);
    expect(roundtripped.timeline.shots[1]!.durationInFrames).toBe(60);
    expect(roundtripped.timeline.shots[1]!.inFrame).toBe(0);
    expect(roundtripped.timeline.shots[1]!.outFrame).toBe(60);
  });

  it("exact roundtrip of even dissolve transitions (two 60f shots with 12f dissolve -> 108f total)", () => {
    // Specification example:
    // Two 60 frames overlapping 12 -> two 54 bodies + 6/6 transition -> 108 total.
    // D dissolve offsets: floor(D/2) = 6, D - floor(D/2) = 6.
    // Shorten clip body by floor(incomingD/2) + ceil(outgoingD/2):
    // Shot 1: incoming 0, outgoing 12 -> body = 60 - 6 = 54.
    // Shot 2: incoming 12, outgoing 0 -> body = 60 - 6 = 54, sourceStart advances by 6.
    const shots: TimelineShotPlacement[] = [
      {
        shotId: "shot_01" as ShotId,
        digest: shotDigest1,
        timelineStartFrame: 0,
        timelineEndFrame: 60,
        durationInFrames: 60,
        inFrame: 12, // with handles
        outFrame: 84, // 12 + 60 + 12
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 12,
      },
      {
        shotId: "shot_02" as ShotId,
        digest: shotDigest2,
        timelineStartFrame: 48, // 60 - 12
        timelineEndFrame: 108, // 48 + 60
        durationInFrames: 60,
        inFrame: 0,
        outFrame: 60,
        incomingDissolveFrames: 12,
        outgoingDissolveFrames: 0,
      },
    ];

    const transitions: TimelineTransitionPlacement[] = [
      {
        fromShotId: "shot_01" as ShotId,
        toShotId: "shot_02" as ShotId,
        kind: "dissolve",
        frames: 12,
        startFrame: 48,
      },
    ];

    const timeline: Timeline = {
      fps,
      totalFrames: 108,
      shots,
      transitions,
      narration: [],
    };

    const assembly: ResolvedAssembly = {
      productionId: "prod_even_dissolve",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 108,
      timeline,
      media: [
        { digest: shotDigest1, mediaType: "video/mp4", relativePath: mediaRelativePath(shotDigest1, "video/mp4"), kind: "shot" },
        { digest: shotDigest2, mediaType: "video/mp4", relativePath: mediaRelativePath(shotDigest2, "video/mp4"), kind: "shot" },
      ],
      shots: [
        { shotId: "shot_01" as ShotId, digest: shotDigest1, inFrame: 12, outFrame: 84, timelineStartFrame: 0, durationInFrames: 60, outgoingDissolveFrames: 12 },
        { shotId: "shot_02" as ShotId, digest: shotDigest2, inFrame: 0, outFrame: 60, timelineStartFrame: 48, durationInFrames: 60, incomingDissolveFrames: 12 },
      ],
      narration: [],
      seed: "seed-even-dissolve",
    };

    const otio = assemblyToOtio(assembly);
    const vTrack = otio.tracks.children[0] as OtioTrack;
    expect(vTrack.children.length).toBe(3); // Clip1, Transition, Clip2

    const clip1 = vTrack.children[0] as OtioClip;
    expect(clip1.source_range!.duration.value).toBe(54);
    expect(clip1.source_range!.start_time.value).toBe(12);

    const trans = vTrack.children[1] as OtioTransition;
    expect(trans.transition_type).toBe("SMPTE_Dissolve");
    expect(trans.in_offset.value).toBe(6);
    expect(trans.out_offset.value).toBe(6);

    const clip2 = vTrack.children[2] as OtioClip;
    expect(clip2.source_range!.duration.value).toBe(54);
    expect(clip2.source_range!.start_time.value).toBe(6); // 0 + floor(12/2)

    // Decode back
    const decoded = otioToAssembly(otio);
    expect(decoded.totalFrames).toBe(108);
    expect(decoded.timeline.shots.length).toBe(2);

    const dShot1 = decoded.timeline.shots[0]!;
    expect(dShot1.shotId).toBe("shot_01" as ShotId);
    expect(dShot1.timelineStartFrame).toBe(0);
    expect(dShot1.timelineEndFrame).toBe(60);
    expect(dShot1.durationInFrames).toBe(60);
    expect(dShot1.inFrame).toBe(12);
    expect(dShot1.outFrame).toBe(84);
    expect(dShot1.outgoingDissolveFrames).toBe(12);

    const dShot2 = decoded.timeline.shots[1]!;
    expect(dShot2.shotId).toBe("shot_02" as ShotId);
    expect(dShot2.timelineStartFrame).toBe(48);
    expect(dShot2.timelineEndFrame).toBe(108);
    expect(dShot2.durationInFrames).toBe(60);
    expect(dShot2.inFrame).toBe(0);
    expect(dShot2.outFrame).toBe(60);
    expect(dShot2.incomingDissolveFrames).toBe(12);

    expect(decoded.timeline.transitions.length).toBe(1);
    expect(decoded.timeline.transitions[0]!.frames).toBe(12);
    expect(decoded.timeline.transitions[0]!.startFrame).toBe(48);
  });

  it("exact roundtrip of odd dissolve transitions (D = 15)", () => {
    // Hand worked calculation for D = 15:
    // floor(15/2) = 7, 15 - 7 = 8, ceil(15/2) = 8.
    // Shot 1: 90 frames, outgoing D=15. Shorten body by ceil(15/2) = 8 -> 82 frames.
    // Transition: in_offset = 7, out_offset = 8.
    // Shot 2: 90 frames, incoming D=15. Shorten body by floor(15/2) = 7 -> 83 frames. Source start + 7.
    // Total OTIO track duration = 82 + 83 = 165 frames.
    // Original timeline: 0..90 and (90 - 15 = 75)..165. Total = 165.
    const shots: TimelineShotPlacement[] = [
      {
        shotId: "shot_01" as ShotId,
        digest: shotDigest1,
        timelineStartFrame: 0,
        timelineEndFrame: 90,
        durationInFrames: 90,
        inFrame: 20,
        outFrame: 125, // 20 + 90 + 15
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 15,
      },
      {
        shotId: "shot_02" as ShotId,
        digest: shotDigest2,
        timelineStartFrame: 75,
        timelineEndFrame: 165,
        durationInFrames: 90,
        inFrame: 5,
        outFrame: 95,
        incomingDissolveFrames: 15,
        outgoingDissolveFrames: 0,
      },
    ];

    const timeline: Timeline = {
      fps,
      totalFrames: 165,
      shots,
      transitions: [
        {
          fromShotId: "shot_01" as ShotId,
          toShotId: "shot_02" as ShotId,
          kind: "dissolve",
          frames: 15,
          startFrame: 75,
        },
      ],
      narration: [],
    };

    const assembly: ResolvedAssembly = {
      productionId: "prod_odd_dissolve",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 165,
      timeline,
      media: [],
      shots: [],
      narration: [],
      seed: "seed-odd",
    };

    const otio = assemblyToOtio(assembly);
    const vTrack = otio.tracks.children[0] as OtioTrack;

    const clip1 = vTrack.children[0] as OtioClip;
    expect(clip1.source_range!.duration.value).toBe(82);

    const trans = vTrack.children[1] as OtioTransition;
    expect(trans.in_offset.value).toBe(7);
    expect(trans.out_offset.value).toBe(8);

    const clip2 = vTrack.children[2] as OtioClip;
    expect(clip2.source_range!.duration.value).toBe(83);
    expect(clip2.source_range!.start_time.value).toBe(12); // 5 + 7

    const decoded = otioToAssembly(otio);
    expect(decoded.totalFrames).toBe(165);
    expect(decoded.timeline.shots[0]!.durationInFrames).toBe(90);
    expect(decoded.timeline.shots[0]!.inFrame).toBe(20);
    expect(decoded.timeline.shots[0]!.outFrame).toBe(125);
    expect(decoded.timeline.shots[1]!.durationInFrames).toBe(90);
    expect(decoded.timeline.shots[1]!.timelineStartFrame).toBe(75);
    expect(decoded.timeline.shots[1]!.inFrame).toBe(5);
    expect(decoded.timeline.transitions[0]!.frames).toBe(15);
    expect(decoded.timeline.transitions[0]!.startFrame).toBe(75);
  });

  it("authoritative official-parser edits change decoded timing and trims", () => {
    // Create an assembly and encode to OTIO
    const shots: TimelineShotPlacement[] = [
      {
        shotId: "shot_01" as ShotId,
        digest: shotDigest1,
        timelineStartFrame: 0,
        timelineEndFrame: 60,
        durationInFrames: 60,
        inFrame: 0,
        outFrame: 72,
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 12,
      },
      {
        shotId: "shot_02" as ShotId,
        digest: shotDigest2,
        timelineStartFrame: 48,
        timelineEndFrame: 108,
        durationInFrames: 60,
        inFrame: 0,
        outFrame: 60,
        incomingDissolveFrames: 12,
        outgoingDissolveFrames: 0,
      },
    ];

    const assembly: ResolvedAssembly = {
      productionId: "prod_edit_test",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 108,
      timeline: {
        fps,
        totalFrames: 108,
        shots,
        transitions: [{ fromShotId: "shot_01" as ShotId, toShotId: "shot_02" as ShotId, kind: "dissolve", frames: 12, startFrame: 48 }],
        narration: [],
      },
      media: [],
      shots: [],
      narration: [],
      seed: "seed-parser-edit",
    };

    const otio = assemblyToOtio(assembly);

    // Simulate an official parser edit in external tool:
    // Editor extends shot 1 duration from 54 to 74 (+20 frames), and shifts source start by +5
    const vTrack = otio.tracks.children[0] as OtioTrack;
    const clip1 = vTrack.children[0] as OtioClip;
    const editedClip1: OtioClip = {
      ...clip1,
      source_range: createTimeRange(5, 74, fps),
    };
    const editedTrack: OtioTrack = {
      ...vTrack,
      children: [editedClip1, ...vTrack.children.slice(1)],
    };
    const editedOtio: OtioTimeline = {
      ...otio,
      tracks: {
        ...otio.tracks,
        children: [editedTrack, ...otio.tracks.children.slice(1)],
      },
    };

    // Decode edited document
    const decoded = otioToAssembly(editedOtio);

    // Verified: decoded timing reflects standard OTIO track edits, not stale backlot metadata
    expect(decoded.timeline.shots[0]!.durationInFrames).toBe(80); // 74 + ceil(12/2) = 74 + 6 = 80
    expect(decoded.timeline.shots[0]!.inFrame).toBe(5);
    expect(decoded.timeline.shots[1]!.timelineStartFrame).toBe(68); // 80 - 12 = 68
    expect(decoded.timeline.shots[1]!.timelineEndFrame).toBe(128); // 68 + 60 = 128
    expect(decoded.totalFrames).toBe(128);
    expect(decoded.timeline.transitions[0]!.startFrame).toBe(68);
  });

  it("supports explicit layered geometry with gap-padded video tracks", () => {
    // V1 base track with shot 1 (0..60), V2 overlay track with shot 2 (30..90 padded by 30 frame Gap)
    const otio: OtioTimeline = {
      OTIO_SCHEMA: "Timeline.1",
      name: "layered_timeline",
      global_start_time: null,
      metadata: {
        backlot: {
          schemaVersion: 1,
          productionId: "prod_layered",
          width: 1920,
          height: 1080,
          fps,
          totalFrames: 90,
          seed: "seed-layered",
        },
      },
      tracks: {
        OTIO_SCHEMA: "Stack.1",
        name: "tracks",
        metadata: {},
        source_range: null,
        effects: [],
        markers: [],
        enabled: true,
        color: null,
        children: [
          {
            OTIO_SCHEMA: "Track.1",
            name: "V1",
            kind: "Video",
            metadata: {},
            source_range: null,
            effects: [],
            markers: [],
            enabled: true,
            color: null,
            children: [
              {
                OTIO_SCHEMA: "Clip.2",
                name: "shot_v1",
                metadata: { backlot: { shotId: "shot_v1" as ShotId, digest: shotDigest1 } },
                source_range: createTimeRange(0, 60, fps),
                effects: [],
                markers: [],
                enabled: true,
                color: null,
                media_references: {
                  DEFAULT_MEDIA: {
                    OTIO_SCHEMA: "ExternalReference.1",
                    target_url: mediaRelativePath(shotDigest1, "video/mp4"),
                  },
                },
                active_media_reference_key: "DEFAULT_MEDIA",
              },
            ],
          },
          {
            OTIO_SCHEMA: "Track.1",
            name: "V2",
            kind: "Video",
            metadata: {},
            source_range: null,
            effects: [],
            markers: [],
            enabled: true,
            color: null,
            children: [
              {
                OTIO_SCHEMA: "Gap.1",
                name: "",
                metadata: {},
                source_range: createTimeRange(0, 30, fps),
                effects: [],
                markers: [],
                enabled: true,
                color: null,
              },
              {
                OTIO_SCHEMA: "Clip.2",
                name: "shot_v2",
                metadata: { backlot: { shotId: "shot_v2" as ShotId, digest: shotDigest2 } },
                source_range: createTimeRange(0, 60, fps),
                effects: [],
                markers: [],
                enabled: true,
                color: null,
                media_references: {
                  DEFAULT_MEDIA: {
                    OTIO_SCHEMA: "ExternalReference.1",
                    target_url: mediaRelativePath(shotDigest2, "video/mp4"),
                  },
                },
                active_media_reference_key: "DEFAULT_MEDIA",
              },
            ],
          },
        ],
      },
    };

    const decoded = otioToAssembly(otio);
    expect(decoded.timeline.shots.length).toBe(2);
    expect(decoded.timeline.shots[0]!.shotId).toBe("shot_v1" as ShotId);
    expect(decoded.timeline.shots[0]!.timelineStartFrame).toBe(0);
    expect(decoded.timeline.shots[0]!.durationInFrames).toBe(60);

    expect(decoded.timeline.shots[1]!.shotId).toBe("shot_v2" as ShotId);
    expect(decoded.timeline.shots[1]!.timelineStartFrame).toBe(30);
    expect(decoded.timeline.shots[1]!.durationInFrames).toBe(60);
    expect(decoded.totalFrames).toBe(90);
  });

  it("preserves native speech, narration cues, music, beds, and effects audio placements", () => {
    const nativeSpeech: NativeSpeech = {
      speakerId: "speaker_01",
      text: "Hello from native actor",
      spans: [{ startSec: 0.5, endSec: 1.5, text: "Hello" }],
      volume: 0.8,
    };

    const shots: TimelineShotPlacement[] = [
      {
        shotId: "shot_dialogue" as ShotId,
        digest: shotDigest1,
        timelineStartFrame: 0,
        timelineEndFrame: 96,
        durationInFrames: 96,
        inFrame: 0,
        outFrame: 96,
        incomingDissolveFrames: 0,
        outgoingDissolveFrames: 0,
        nativeSpeech: {
          speakerId: "speaker_01",
          text: "Hello from native actor",
          fromFrame: 12,
          toFrame: 36,
          volume: 0.8,
        },
      },
    ];

    const narration: TimelineNarrationPlacement[] = [
      {
        cueId: "cue_01",
        digest: cueDigest1,
        startFrame: 40,
        durationInFrames: 30,
        endFrame: 70,
        duckTo: 0.15,
      },
    ];

    const ambientBeds: AssemblyBedPlacement[] = [
      {
        id: "room_tone",
        digest: bedDigest,
        startFrame: 0,
        durationInFrames: 96,
        volume: 0.25,
        fadeInFrames: 10,
        fadeOutFrames: 10,
      },
    ];

    const soundEffects: AssemblyEffectPlacement[] = [
      {
        id: "sfx_door",
        digest: sfxDigest,
        triggerFrame: 30,
        durationInFrames: 20,
        volume: 0.9,
      },
    ];

    const assembly: ResolvedAssembly = {
      productionId: "prod_full_audio",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 96,
      timeline: {
        fps,
        totalFrames: 96,
        shots,
        transitions: [],
        narration,
        ambientBeds: [
          {
            id: "room_tone",
            audioSrc: mediaRelativePath(bedDigest, "audio/wav"),
            startFrame: 0,
            durationInFrames: 96,
            volume: 0.25,
            fadeInFrames: 10,
            fadeOutFrames: 10,
          },
        ],
        soundEffects: [
          {
            id: "sfx_door",
            audioSrc: mediaRelativePath(sfxDigest, "audio/wav"),
            triggerFrame: 30,
            durationInFrames: 20,
            volume: 0.9,
          },
        ],
      },
      media: [],
      shots: [
        {
          shotId: "shot_dialogue" as ShotId,
          digest: shotDigest1,
          inFrame: 0,
          outFrame: 96,
          timelineStartFrame: 0,
          durationInFrames: 96,
          nativeSpeech: {
            speakerId: "speaker_01",
            text: "Hello from native actor",
            fromFrame: 12,
            toFrame: 36,
            volume: 0.8,
          },
        },
      ],
      narration: [
        {
          cueId: "cue_01",
          digest: cueDigest1,
          startFrame: 40,
          durationFrames: 30,
          endFrame: 70,
          speakerId: "narrator",
          text: "Voiceover cue",
          volume: 1.0,
          duckTo: 0.15,
        },
      ],
      music: {
        digest: musicDigest,
        volume: 0.35,
        duckedVolume: 0.1,
      },
      ambientBeds,
      soundEffects,
      seed: "seed-audio",
    };

    const otio = assemblyToOtio(assembly);

    // Verify audio tracks exist and are named correctly
    const audioTrackNames = otio.tracks.children
      .filter((c): c is OtioTrack => c.OTIO_SCHEMA === "Track.1" && c.kind === "Audio")
      .map((t) => t.name);

    expect(audioTrackNames).toContain("Narration");
    expect(audioTrackNames).toContain("Native_Speech");
    expect(audioTrackNames).toContain("Music");
    expect(audioTrackNames).toContain("Ambient_Beds");
    expect(audioTrackNames).toContain("Sound_Effects");

    // Decode back
    const decoded = otioToAssembly(otio);

    expect(decoded.timeline.shots[0]!.nativeSpeech).toBeDefined();
    expect(decoded.timeline.shots[0]!.nativeSpeech!.speakerId).toBe("speaker_01");
    expect(decoded.timeline.shots[0]!.nativeSpeech!.fromFrame).toBe(12);
    expect(decoded.timeline.shots[0]!.nativeSpeech!.toFrame).toBe(36);

    expect(decoded.timeline.narration.length).toBe(1);
    expect(decoded.timeline.narration[0]!.cueId).toBe("cue_01");
    expect(decoded.timeline.narration[0]!.startFrame).toBe(40);
    expect(decoded.timeline.narration[0]!.durationInFrames).toBe(30);
    expect(decoded.timeline.narration[0]!.duckTo).toBe(0.15);

    expect(decoded.music).toBeDefined();
    expect(decoded.music!.digest).toBe(musicDigest);
    expect(decoded.music!.volume).toBe(0.35);
    expect(decoded.music!.duckedVolume).toBe(0.1);

    expect(decoded.ambientBeds?.length).toBe(1);
    expect(decoded.ambientBeds![0]!.id).toBe("room_tone");
    expect(decoded.ambientBeds![0]!.startFrame).toBe(0);
    expect(decoded.ambientBeds![0]!.durationInFrames).toBe(96);

    expect(decoded.soundEffects?.length).toBe(1);
    expect(decoded.soundEffects![0]!.id).toBe("sfx_door");
    expect(decoded.soundEffects![0]!.triggerFrame).toBe(30);
  });

  it("trims trailing audio extending past totalFrames", () => {
    const assembly: ResolvedAssembly = {
      productionId: "prod_audio_trim",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 100,
      timeline: {
        fps,
        totalFrames: 100,
        shots: [
          {
            shotId: "shot_01" as ShotId,
            digest: shotDigest1,
            timelineStartFrame: 0,
            timelineEndFrame: 100,
            durationInFrames: 100,
            inFrame: 0,
            outFrame: 100,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
        ],
        transitions: [],
        narration: [],
      },
      media: [],
      shots: [],
      narration: [],
      ambientBeds: [
        {
          id: "bed_overhang",
          digest: bedDigest,
          startFrame: 80,
          durationInFrames: 50, // Extends to 130 > 100
        },
      ],
      soundEffects: [
        {
          id: "sfx_overhang",
          digest: sfxDigest,
          triggerFrame: 90,
          durationInFrames: 30, // Extends to 120 > 100
        },
      ],
      seed: "seed-trim",
    };

    const otio = assemblyToOtio(assembly);
    const bedTrack = otio.tracks.children.find((t) => t.OTIO_SCHEMA === "Track.1" && t.name === "Ambient_Beds") as OtioTrack;
    const bedClip = bedTrack.children.find((c) => c.OTIO_SCHEMA === "Clip.2") as OtioClip;
    // Bed duration trimmed to 100 - 80 = 20
    expect(bedClip.source_range!.duration.value).toBe(20);

    const sfxTrack = otio.tracks.children.find((t) => t.OTIO_SCHEMA === "Track.1" && t.name === "Sound_Effects") as OtioTrack;
    const sfxClip = sfxTrack.children.find((c) => c.OTIO_SCHEMA === "Clip.2") as OtioClip;
    // SFX duration trimmed to 100 - 90 = 10
    expect(sfxClip.source_range!.duration.value).toBe(10);
  });

  it("preserves metadata, captions, graphics, film look, and loudness", () => {
    const captions: RemotionCaptionSpec[] = [
      { startFrame: 0, endFrame: 30, text: "Caption line 1" },
      { startFrame: 35, endFrame: 65, text: "Caption line 2" },
    ];

    const graphics: RemotionGraphicSpec[] = [
      {
        kind: "location_kicker",
        locationName: "SAN FRANCISCO",
        coordinatesText: "37.7749 N, 122.4194 W",
        startFrame: 10,
        durationInFrames: 45,
      },
      {
        kind: "telemetry_pill",
        text: "TELEMETRY ACTIVE",
        status: "connected",
        pingMs: 14,
        startFrame: 0,
        durationInFrames: 60,
      },
    ];

    const filmLook: FilmLookOptions = {
      grainAmount: 0.15,
      halation: 0.08,
    };

    const loudness: LoudnessExpectation = {
      targetLufs: -24,
      maxLoudnessRangeLu: 7,
      maxTruePeakDbfs: -2,
    };

    const provenance = {
      engine: "backlot-assembly",
      gitCommit: "6e096f0e",
      operator: "test",
    };

    const assembly: ResolvedAssembly = {
      productionId: "prod_metadata_full",
      width: 3840,
      height: 2160,
      fps: 30,
      totalFrames: 150,
      timeline: {
        fps: 30,
        totalFrames: 150,
        shots: [
          {
            shotId: "shot_01" as ShotId,
            digest: shotDigest1,
            timelineStartFrame: 0,
            timelineEndFrame: 150,
            durationInFrames: 150,
            inFrame: 0,
            outFrame: 150,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
        ],
        transitions: [],
        narration: [],
      },
      media: [],
      shots: [],
      narration: [],
      seed: "pinned-random-seed-42",
      resolveFrames: 18,
      musicResolveFrames: 0,
      persistComposite: true,
      filmLook,
      loudness,
      captions,
      captionsDigest,
      graphics,
      provenance,
    };

    const otio = assemblyToOtio(assembly);
    const decoded = otioToAssembly(otio);

    expect(decoded.productionId).toBe("prod_metadata_full");
    expect(decoded.width).toBe(3840);
    expect(decoded.height).toBe(2160);
    expect(decoded.fps).toBe(30);
    expect(decoded.seed).toBe("pinned-random-seed-42");
    expect(decoded.resolveFrames).toBe(18);
    expect(decoded.musicResolveFrames).toBe(0);
    expect(decoded.persistComposite).toBe(true);

    expect(decoded.filmLook).toEqual(filmLook);
    expect(decoded.loudness).toEqual(loudness);
    expect(decoded.captions).toEqual(captions);
    expect(decoded.captionsDigest).toBe(captionsDigest);
    expect(decoded.graphics).toEqual(graphics);
    expect(decoded.provenance).toEqual(provenance);
  });

  it("places markers on root Stack.1, NEVER Timeline.markers", () => {
    const assembly: ResolvedAssembly = {
      productionId: "prod_marker_test",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 100,
      timeline: {
        fps,
        totalFrames: 100,
        shots: [
          {
            shotId: "shot_01" as ShotId,
            digest: shotDigest1,
            timelineStartFrame: 0,
            timelineEndFrame: 100,
            durationInFrames: 100,
            inFrame: 0,
            outFrame: 100,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
        ],
        transitions: [],
        narration: [
          {
            cueId: "cue_hero",
            digest: cueDigest1,
            startFrame: 10,
            durationInFrames: 40,
            endFrame: 50,
          },
        ],
      },
      media: [],
      shots: [],
      narration: [
        {
          cueId: "cue_hero",
          digest: cueDigest1,
          startFrame: 10,
          durationFrames: 40,
          endFrame: 50,
          text: "Hero voiceover",
        },
      ],
      seed: "seed-markers",
    };

    const otio = assemblyToOtio(assembly);

    // Specification constraint: Root stack markers, never Timeline.markers
    const otioRecord: Record<string, unknown> = otio;
    expect(otioRecord.markers).toBeUndefined();
    expect(otio.tracks.markers).toBeDefined();
    expect(otio.tracks.markers!.length).toBe(2);

    const shotMarker = otio.tracks.markers!.find((m) => m.name === "shot_01");
    expect(shotMarker).toBeDefined();
    expect(shotMarker!.color).toBe("BLUE");
    expect(shotMarker!.marked_range.start_time.value).toBe(0);

    const cueMarker = otio.tracks.markers!.find((m) => m.name === "cue_hero");
    expect(cueMarker).toBeDefined();
    expect(cueMarker!.color).toBe("GREEN");
    expect(cueMarker!.marked_range.start_time.value).toBe(10);
    expect(cueMarker!.marked_range.duration.value).toBe(40);
  });

  it("extracts all unique media references from timeline", () => {
    const assembly: ResolvedAssembly = {
      productionId: "prod_media_refs",
      width: 1920,
      height: 1080,
      fps,
      totalFrames: 120,
      timeline: {
        fps,
        totalFrames: 120,
        shots: [
          {
            shotId: "shot_01" as ShotId,
            digest: shotDigest1,
            timelineStartFrame: 0,
            timelineEndFrame: 60,
            durationInFrames: 60,
            inFrame: 0,
            outFrame: 60,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
          {
            shotId: "shot_02" as ShotId,
            digest: shotDigest2,
            timelineStartFrame: 60,
            timelineEndFrame: 120,
            durationInFrames: 60,
            inFrame: 0,
            outFrame: 60,
            incomingDissolveFrames: 0,
            outgoingDissolveFrames: 0,
          },
        ],
        transitions: [],
        narration: [
          { cueId: "cue_1", digest: cueDigest1, startFrame: 10, durationInFrames: 30, endFrame: 40 },
        ],
      },
      media: [],
      shots: [],
      narration: [
        { cueId: "cue_1", digest: cueDigest1, startFrame: 10, durationFrames: 30, endFrame: 40 },
      ],
      music: { digest: musicDigest },
      ambientBeds: [{ id: "bed1", digest: bedDigest, startFrame: 0, durationInFrames: 120 }],
      soundEffects: [{ id: "sfx1", digest: sfxDigest, triggerFrame: 15, durationInFrames: 20 }],
      captionsDigest,
      seed: "seed-media-extract",
    };

    const otio = assemblyToOtio(assembly);
    const mediaRefs = extractMediaReferences(otio);

    const digests = mediaRefs.map((r) => r.digest);
    expect(digests).toContain(shotDigest1);
    expect(digests).toContain(shotDigest2);
    expect(digests).toContain(cueDigest1);
    expect(digests).toContain(musicDigest);
    expect(digests).toContain(bedDigest);
    expect(digests).toContain(sfxDigest);
    expect(digests).toContain(captionsDigest);

    for (const ref of mediaRefs) {
      expect(ref.targetUrl.startsWith("media/")).toBe(true);
    }
  });
});
