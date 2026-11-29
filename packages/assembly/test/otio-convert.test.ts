import { describe, expect, it } from "bun:test";
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import type { LoudnessExpectation } from "../../core/src/ports.ts";
import {
  assemblyToOtio,
  digestFromTargetUrl,
  extractMediaReferences,
  mediaExtension,
  mediaRelativePath,
  otioToAssembly,
  OTIO_FRAME_TOLERANCE,
  serializeOtio,
} from "../src/otio/convert.ts";
import { type OtioClip, type OtioTimeline, type ResolvedAssembly, type ResolvedAssemblyShot, type ResolvedMediaDescriptor } from "../src/otio/schema.ts";
import type { Timeline, TimelineShotPlacement } from "../src/timeline.ts";

const fps = 24;
const hash = (char: string) => char.repeat(64);
const digest = (char: string) => `sha256:${hash(char)}` as ArtifactDigest;
const shotId = (id: string) => id as ShotId;
const D1 = digest("1");
const D2 = digest("2");
const D3 = digest("3");
const D4 = digest("4");
const NARR = digest("a");
const MUSIC = digest("b");
const BED = digest("c");
const SFX = digest("d");
const ALT = digest("e");

function video(id: ArtifactDigest, shot: string): ResolvedMediaDescriptor {
  return {
    digest: id,
    mediaType: "video/mp4",
    relativePath: mediaRelativePath(id, "video/mp4"),
    kind: "shot",
    shotId: shotId(shot),
  };
}

function audio(id: ArtifactDigest, mediaType: string, kind: ResolvedMediaDescriptor["kind"], extra?: Partial<ResolvedMediaDescriptor>): ResolvedMediaDescriptor {
  return {
    digest: id,
    mediaType,
    relativePath: mediaRelativePath(id, mediaType),
    kind,
    ...extra,
  };
}

interface Loose {
  OTIO_SCHEMA?: string;
  children?: Loose[];
  tracks?: Loose;
  metadata?: Loose;
  backlot?: Loose;
  source_range?: Loose | null;
  in_offset?: Loose;
  out_offset?: Loose;
  start_time?: Loose;
  duration?: Loose;
  value?: number;
  rate?: number;
  enabled?: boolean;
  effects?: unknown[];
  transition_type?: string;
  name?: string;
  kind?: string;
  role?: string;
  media_references?: Record<string, Loose>;
  active_media_reference_key?: string;
  target_url?: string;
  [key: string]: unknown;
}

function loose(otio: OtioTimeline): Loose {
  return JSON.parse(JSON.stringify(otio)) as Loose;
}

function asTimeline(value: Loose): OtioTimeline {
  return value as unknown as OtioTimeline;
}

function firstVideoChildren(doc: Loose): Loose[] {
  const tracks = doc.tracks?.children ?? [];
  const video = tracks.find((child) => child.OTIO_SCHEMA === "Track.1" && child.kind === "Video");
  return video?.children ?? [];
}

function placed(
  id: string,
  media: ArtifactDigest,
  start: number,
  duration: number,
  extra: Partial<TimelineShotPlacement> = {},
): TimelineShotPlacement {
  return {
    shotId: shotId(id),
    digest: media,
    timelineStartFrame: start,
    timelineEndFrame: start + duration,
    durationInFrames: duration,
    inFrame: extra.inFrame ?? 0,
    outFrame: extra.outFrame ?? (extra.inFrame ?? 0) + duration,
    incomingDissolveFrames: extra.incomingDissolveFrames ?? 0,
    outgoingDissolveFrames: extra.outgoingDissolveFrames ?? 0,
    ...(extra.nativeSpeech ? { nativeSpeech: extra.nativeSpeech } : {}),
  };
}

function resolvedShot(shot: TimelineShotPlacement, metadata?: Record<string, unknown>): ResolvedAssemblyShot {
  return {
    shotId: shot.shotId,
    digest: shot.digest!,
    inFrame: shot.inFrame,
    outFrame: shot.outFrame,
    timelineStartFrame: shot.timelineStartFrame,
    durationInFrames: shot.durationInFrames,
    incomingDissolveFrames: shot.incomingDissolveFrames,
    outgoingDissolveFrames: shot.outgoingDissolveFrames,
    ...(shot.nativeSpeech ? { nativeSpeech: shot.nativeSpeech } : {}),
    ...(metadata ? { metadata } : {}),
  };
}

function cut(shots: TimelineShotPlacement[], extra: Partial<ResolvedAssembly> = {}): ResolvedAssembly {
  const timeline: Timeline = {
    fps,
    totalFrames: extra.totalFrames ?? Math.max(...shots.map((shot) => shot.timelineEndFrame), 0),
    shots,
    transitions: extra.timeline?.transitions ?? [],
    narration: extra.timeline?.narration ?? [],
    ...(extra.timeline?.ambientBeds ? { ambientBeds: extra.timeline.ambientBeds } : {}),
    ...(extra.timeline?.soundEffects ? { soundEffects: extra.timeline.soundEffects } : {}),
  };
  return {
    productionId: extra.productionId ?? "prod",
    width: 1920,
    height: 1080,
    fps,
    media: extra.media ?? shots.map((shot) => video(shot.digest!, shot.shotId)),
    shots: shots.map((shot) => resolvedShot(shot)),
    narration: extra.narration ?? [],
    seed: "seed",
    ...extra,
    timeline,
    totalFrames: timeline.totalFrames,
  };
}

function topShot(shots: readonly { timelineStartFrame: number; durationInFrames: number; shotId: string }[], frame: number) {
  let top: (typeof shots)[number] | undefined;
  for (const shot of shots) {
    if (frame >= shot.timelineStartFrame && frame < shot.timelineStartFrame + shot.durationInFrames) top = shot;
  }
  return top;
}

function videoTracks(otio: OtioTimeline) {
  return otio.tracks.children.filter((child) => child.OTIO_SCHEMA === "Track.1" && child.kind === "Video");
}

function refusal(run: () => unknown): string {
  try {
    run();
    return "";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

describe("OTIO model fidelity", () => {
  it("maps supported MIME types and refuses a silent mp4 default", () => {
    expect(mediaExtension("audio/mpeg")).toBe("mp3");
    expect(mediaExtension("audio/wav")).toBe("wav");
    expect(mediaExtension("audio/aac")).toBe("m4a");
    expect(mediaRelativePath(MUSIC, "audio/mpeg")).toBe(`media/${hash("b")}.mp3`);
    expect(digestFromTargetUrl(mediaRelativePath(D1, "video/mp4"))).toBe(D1);
    expect(OTIO_FRAME_TOLERANCE).toBeLessThan(0.001);
    expect(refusal(() => mediaExtension("audio/mp3"))).toMatch(/^OTIO_UNSUPPORTED /);
    expect(refusal(() => digestFromTargetUrl("../secret.mp4"))).toMatch(/unsafe media target/);
    expect(refusal(() => digestFromTargetUrl("https://evil/media/" + hash("1") + ".mp4"))).toMatch(/unsafe media target/);
  });

  it("preserves painter order instead of recycling a lower track", () => {
    const shots = [
      placed("A", D1, 0, 60),
      placed("B", D2, 30, 60),
      placed("C", D3, 60, 60),
    ];
    const otio = assemblyToOtio(cut(shots, { totalFrames: 120, media: [video(D1, "A"), video(D2, "B"), video(D3, "C")] }));
    expect(videoTracks(otio)).toHaveLength(3);
    expect(videoTracks(otio).map((track) => track.children.filter((child) => child.OTIO_SCHEMA === "Clip.2").map((child) => child.name))).toEqual([["A"], ["B"], ["C"]]);
    const decoded = otioToAssembly(otio);
    expect(decoded.shots.map((shot) => shot.shotId)).toEqual([shotId("A"), shotId("B"), shotId("C")]);
    expect(topShot(decoded.shots, 75)?.shotId).toBe("C");
  });

  it("keeps an isolated fade without shortening the shot", () => {
    const shots = [placed("A", D1, 0, 60, { incomingDissolveFrames: 12, inFrame: 4, outFrame: 74 })];
    const otio = assemblyToOtio(cut(shots));
    const clip = videoTracks(otio)[0]!.children[0] as OtioClip;
    expect(clip.source_range?.duration.value).toBe(60);
    expect(clip.source_range?.start_time.value).toBe(4);
    expect(clip.metadata?.backlot).toMatchObject({ incomingDissolveFrames: 12, tailHandleFrames: 10 });
    expect(videoTracks(otio)[0]!.children.some((child) => child.OTIO_SCHEMA === "Transition.1")).toBe(false);
    const decoded = otioToAssembly(otio);
    expect(decoded.shots[0]).toMatchObject({ durationInFrames: 60, inFrame: 4, outFrame: 74, incomingDissolveFrames: 12 });
  });

  it("exports each effect as a custom transition that names it, over the same frames, and reads it back", () => {
    for (const kind of ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"] as const) {
      const shots = [
        placed("A", D1, 0, 60, { outgoingDissolveFrames: 12 }),
        placed("B", D2, 48, 60, { incomingDissolveFrames: 12 }),
      ];
      const otio = assemblyToOtio(cut(shots, {
        totalFrames: 108,
        media: [video(D1, "A"), video(D2, "B")],
        timeline: { fps, totalFrames: 108, shots, transitions: [{ fromShotId: shotId("A"), toShotId: shotId("B"), kind, frames: 12, startFrame: 48 }], narration: [] },
      }));
      const transition = videoTracks(otio)[0]!.children.find((child) => child.OTIO_SCHEMA === "Transition.1");
      expect(transition).toMatchObject({ name: kind, transition_type: "Custom_Transition", metadata: { backlot: { effect: kind } }, in_offset: { value: 6 }, out_offset: { value: 6 } });
      const decoded = otioToAssembly(otio);
      expect(decoded.timeline.transitions[0]).toMatchObject({ kind, frames: 12, inOffsetFrames: 6, outOffsetFrames: 6 });
      expect(decoded.shots.map((shot) => shot.timelineStartFrame)).toEqual([0, 48]);
    }
  });

  it("refuses a custom transition that names no effect Backlot draws", () => {
    const shots = [placed("A", D1, 0, 60, { outgoingDissolveFrames: 12 }), placed("B", D2, 48, 60, { incomingDissolveFrames: 12 })];
    const otio = assemblyToOtio(cut(shots, {
      totalFrames: 108,
      media: [video(D1, "A"), video(D2, "B")],
      timeline: { fps, totalFrames: 108, shots, transitions: [{ fromShotId: shotId("A"), toShotId: shotId("B"), kind: "zoom_in", frames: 12, startFrame: 48 }], narration: [] },
    }));
    const track = videoTracks(otio)[0]!;
    const index = track.children.findIndex((child) => child.OTIO_SCHEMA === "Transition.1");
    const children = track.children.map((child, at) => at === index ? { ...child, metadata: { backlot: { effect: "film_burn" } } } : child);
    const tampered = { ...otio, tracks: { ...otio.tracks, children: otio.tracks.children.map((item) => item === track ? { ...item, children } : item) } } as unknown as OtioTimeline;
    expect(() => otioToAssembly(tampered)).toThrow("unsupported transition");
  });

  it("encodes even, odd, and chained dissolves with the actual offsets", () => {
    const even = [
      placed("A", D1, 0, 60, { outgoingDissolveFrames: 12 }),
      placed("B", D2, 48, 60, { incomingDissolveFrames: 12 }),
    ];
    const evenOtio = assemblyToOtio(cut(even, {
      totalFrames: 108,
      media: [video(D1, "A"), video(D2, "B")],
      timeline: { fps, totalFrames: 108, shots: even, transitions: [{ fromShotId: shotId("A"), toShotId: shotId("B"), kind: "dissolve", frames: 12, startFrame: 48 }], narration: [] },
    }));
    const evenBodies = videoTracks(evenOtio)[0]!.children.filter((child) => child.OTIO_SCHEMA === "Clip.2") as OtioClip[];
    const evenTransition = videoTracks(evenOtio)[0]!.children.find((child) => child.OTIO_SCHEMA === "Transition.1");
    expect(evenBodies.map((clip) => clip.source_range?.duration.value)).toEqual([54, 54]);
    expect(evenTransition).toMatchObject({ in_offset: { value: 6 }, out_offset: { value: 6 } });
    expect(evenBodies[0]!.metadata?.backlot).not.toHaveProperty("outgoingDissolveFrames");
    const evenDecoded = otioToAssembly(evenOtio);
    expect(evenDecoded.shots.map((shot) => shot.timelineStartFrame)).toEqual([0, 48]);
    expect(evenDecoded.timeline.transitions[0]).toMatchObject({ inOffsetFrames: 6, outOffsetFrames: 6, frames: 12 });

    const odd = [
      placed("A", D1, 0, 60, { outgoingDissolveFrames: 11 }),
      placed("B", D2, 49, 60, { incomingDissolveFrames: 11 }),
    ];
    const oddDecoded = otioToAssembly(assemblyToOtio(cut(odd, {
      totalFrames: 109,
      media: [video(D1, "A"), video(D2, "B")],
    })));
    expect(oddDecoded.timeline.transitions[0]).toMatchObject({ inOffsetFrames: 5, outOffsetFrames: 6 });
    expect(oddDecoded.shots[1]!.timelineStartFrame).toBe(49);

    const chain = [
      placed("A", D1, 0, 60, { outgoingDissolveFrames: 12 }),
      placed("B", D2, 48, 60, { incomingDissolveFrames: 12, outgoingDissolveFrames: 12 }),
      placed("C", D3, 96, 60, { incomingDissolveFrames: 12 }),
    ];
    const chainDecoded = otioToAssembly(assemblyToOtio(cut(chain, {
      totalFrames: 156,
      media: [video(D1, "A"), video(D2, "B"), video(D3, "C")],
    })));
    expect(chainDecoded.shots.map((shot) => [shot.timelineStartFrame, shot.durationInFrames])).toEqual([[0, 60], [48, 60], [96, 60]]);
    expect(chainDecoded.timeline.transitions).toHaveLength(2);
  });

  it("keeps an edited 2/10 transition instead of splitting the sum again", () => {
    const shots = [
      placed("A", D1, 0, 60, { outgoingDissolveFrames: 12 }),
      placed("B", D2, 48, 60, { incomingDissolveFrames: 12 }),
    ];
    const doc = loose(assemblyToOtio(cut(shots, { totalFrames: 108, media: [video(D1, "A"), video(D2, "B")] })));
    const transition = firstVideoChildren(doc).find((child) => child.OTIO_SCHEMA === "Transition.1");
    if (!transition?.in_offset || !transition.out_offset) throw new Error("missing transition");
    transition.in_offset.value = 2;
    transition.out_offset.value = 10;
    const decoded = otioToAssembly(asTimeline(doc));
    expect(decoded.shots[1]!.timelineStartFrame).toBe(52);
    expect(decoded.timeline.transitions[0]).toMatchObject({ inOffsetFrames: 2, outOffsetFrames: 10, startFrame: 52 });
    firstVideoChildren(doc).splice(1, 1);
    expect(otioToAssembly(asTimeline(doc)).shots[0]!.outgoingDissolveFrames).toBe(0);
  });

  it("rescales exact rates and refuses subframe geometry", () => {
    const doc = loose(assemblyToOtio(cut([placed("A", D1, 0, 60)])));
    const duration = firstVideoChildren(doc)[0]?.source_range?.duration;
    if (!duration) throw new Error("missing duration");
    duration.value = 30;
    duration.rate = 30;
    expect(otioToAssembly(asTimeline(doc)).shots[0]!.durationInFrames).toBe(24);
    duration.value = 1;
    duration.rate = 48;
    expect(refusal(() => otioToAssembly(asTimeline(doc)))).toMatch(/fractional-frame geometry/);
  });

  it("keeps trailing black and a nonzero root trim", () => {
    const trailing = assemblyToOtio(cut([placed("A", D1, 0, 60)], { totalFrames: 84 }));
    expect(videoTracks(trailing)[0]!.children.at(-1)).toMatchObject({ OTIO_SCHEMA: "Gap.1", source_range: { duration: { value: 24 } } });
    const withoutTrim = loose(trailing);
    if (withoutTrim.tracks) withoutTrim.tracks.source_range = null;
    expect(otioToAssembly(asTimeline(withoutTrim)).totalFrames).toBe(84);

    const trimmed = loose(assemblyToOtio(cut([
      placed("A", D1, 0, 60),
      placed("B", D2, 60, 60),
    ], {
      totalFrames: 120,
      media: [video(D1, "A"), video(D2, "B")],
      captions: [{ startFrame: 30, endFrame: 40, text: "hello" }],
      graphics: [{ kind: "tech_callout", title: "t", subtitle: "s", metric: "1", coordinates: { x: 1, y: 2 }, startFrame: 40, durationInFrames: 10 }],
    })));
    if (trimmed.tracks) {
      trimmed.tracks.source_range = {
        OTIO_SCHEMA: "TimeRange.1",
        start_time: { OTIO_SCHEMA: "RationalTime.1", value: 24, rate: fps },
        duration: { OTIO_SCHEMA: "RationalTime.1", value: 48, rate: fps },
      };
    }
    const decoded = otioToAssembly(asTimeline(trimmed));
    expect(decoded.totalFrames).toBe(48);
    expect(decoded.shots.map((shot) => shot.timelineStartFrame)).toEqual([-24, 36]);
    expect(decoded.shots[0]!.inFrame).toBe(0);
    expect(decoded.captions?.[0]).toMatchObject({ startFrame: 6, endFrame: 16 });
    expect(decoded.graphics?.[0]?.startFrame).toBe(16);
    const firstDuration = firstVideoChildren(trimmed)[0]?.source_range?.duration;
    if (!firstDuration) throw new Error("missing duration");
    firstDuration.value = 90;
    expect(otioToAssembly(asTimeline(trimmed)).totalFrames).toBe(48);
  });

  it("preserves overhanging beds, overlaps, and measured effects", () => {
    const bedA = { id: "bed-a", digest: BED, startFrame: 80, durationInFrames: 50, sourceStartFrame: 0, fadeOutFrames: 10 };
    const bedB = { id: "bed-b", digest: ALT, startFrame: 20, durationInFrames: 50, sourceStartFrame: 3 };
    const late = { id: "late", digest: SFX, triggerFrame: 40, durationInFrames: 48, sourceStartFrame: 0 };
    const early = { id: "early", digest: D4, triggerFrame: 10, durationInFrames: 12, sourceStartFrame: 2 };
    const assembly = cut([placed("A", D1, 0, 100)], {
      totalFrames: 100,
      media: [video(D1, "A"), audio(BED, "audio/wav", "bed", { id: "bed-a" }), audio(ALT, "audio/wav", "bed", { id: "bed-b" }), audio(SFX, "audio/wav", "effect", { id: "late" }), audio(D4, "audio/wav", "effect", { id: "early" })],
      ambientBeds: [bedA, bedB],
      soundEffects: [late, early],
      timeline: {
        fps,
        totalFrames: 100,
        shots: [placed("A", D1, 0, 100)],
        transitions: [],
        narration: [],
        ambientBeds: [
          { id: "bed-a", audioSrc: mediaRelativePath(BED, "audio/wav"), startFrame: 80, durationInFrames: 50, sourceStartFrame: 0, fadeOutFrames: 10 },
          { id: "bed-b", audioSrc: mediaRelativePath(ALT, "audio/wav"), startFrame: 20, durationInFrames: 50, sourceStartFrame: 3 },
        ],
        soundEffects: [
          { id: "late", audioSrc: mediaRelativePath(SFX, "audio/wav"), triggerFrame: 40, durationInFrames: 48, sourceStartFrame: 0 },
          { id: "early", audioSrc: mediaRelativePath(D4, "audio/wav"), triggerFrame: 10, durationInFrames: 12, sourceStartFrame: 2 },
        ],
      },
    });
    const decoded = otioToAssembly(assemblyToOtio(assembly));
    expect(decoded.ambientBeds?.[0]).toMatchObject({ startFrame: 80, durationInFrames: 50, fadeOutFrames: 10 });
    expect(decoded.ambientBeds?.[1]).toMatchObject({ startFrame: 20, sourceStartFrame: 3 });
    expect(decoded.soundEffects?.map((effect) => effect.triggerFrame)).toEqual([40, 10]);
    expect(decoded.soundEffects?.[0]?.durationInFrames).toBe(48);
  });

  it("roundtrips narration source trims, music windows, and native speech edits", () => {
    const speech = { speakerId: "ada", text: "line", fromFrame: 10, toFrame: 40, volume: 1 };
    const shot = placed("A", D1, 0, 60, { nativeSpeech: speech });
    const assembly = cut([shot], {
      media: [video(D1, "A"), audio(NARR, "audio/mpeg", "narration", { cueId: "cue" }), audio(MUSIC, "audio/mpeg", "music")],
      narration: [{ cueId: "cue", digest: NARR, startFrame: 10, durationFrames: 48, endFrame: 58, sourceStartFrame: 24, volume: 0.8, duckTo: 0.2 }],
      music: { digest: MUSIC, startFrame: 12, durationInFrames: 36, sourceStartFrame: 8, volume: 0.4, duckedVolume: 0.1 },
      timeline: {
        fps,
        totalFrames: 60,
        shots: [shot],
        transitions: [],
        narration: [{ cueId: "cue", digest: NARR, startFrame: 10, durationInFrames: 48, endFrame: 58, sourceStartFrame: 24, volume: 0.8, duckTo: 0.2 }],
      },
    });
    const otio = assemblyToOtio(assembly);
    expect(otio.metadata.backlot).not.toHaveProperty("music");
    expect(otio.metadata.backlot).not.toHaveProperty("totalFrames");
    const decoded = otioToAssembly(otio);
    expect(decoded.narration[0]).toMatchObject({ sourceStartFrame: 24, volume: 0.8, duckTo: 0.2, startFrame: 10 });
    expect(decoded.music).toMatchObject({ startFrame: 12, durationInFrames: 36, sourceStartFrame: 8 });
    expect(decoded.shots[0]!.nativeSpeech).toMatchObject(speech);

    const moved = loose(otio);
    firstVideoChildren(moved).unshift({
      OTIO_SCHEMA: "Gap.1",
      source_range: {
        OTIO_SCHEMA: "TimeRange.1",
        start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate: fps },
        duration: { OTIO_SCHEMA: "RationalTime.1", value: 20, rate: fps },
      },
    });
    const nativeTrack = moved.tracks?.children?.find((track) => track.kind === "Audio" && track.children?.some((child) => child.metadata?.backlot?.role === "native_speech"));
    const nativeGapDuration = nativeTrack?.children?.[0]?.source_range?.duration;
    if (!nativeGapDuration || typeof nativeGapDuration.value !== "number") throw new Error("missing native gap");
    nativeGapDuration.value += 20;
    expect(otioToAssembly(asTimeline(moved)).shots[0]!.nativeSpeech).toMatchObject({ fromFrame: 10, toFrame: 40 });
    expect(otioToAssembly(asTimeline(moved)).shots[0]!.timelineStartFrame).toBe(20);

    const trimmed = loose(otio);
    const native = trimmed.tracks?.children?.find((track) => track.kind === "Audio" && track.children?.some((child) => child.metadata?.backlot?.role === "native_speech"));
    const gapDuration = native?.children?.[0]?.source_range?.duration;
    const clipStart = native?.children?.[1]?.source_range?.start_time;
    const clipDuration = native?.children?.[1]?.source_range?.duration;
    if (!gapDuration || !clipStart || !clipDuration) throw new Error("missing native clip");
    gapDuration.value = 12;
    clipStart.value = 12;
    clipDuration.value = 20;
    expect(otioToAssembly(asTimeline(trimmed)).shots[0]!.nativeSpeech).toMatchObject({ fromFrame: 12, toFrame: 32 });
    gapDuration.value = 18;
    expect(refusal(() => otioToAssembly(asTimeline(trimmed)))).toMatch(/detached native speech/);

    const deleted = loose(otio);
    if (deleted.tracks?.children) {
      deleted.tracks.children = deleted.tracks.children.filter((track) => !(track.kind === "Audio" && track.children?.some((child) => child.metadata?.backlot?.role === "native_speech")));
    }
    const videoClip = firstVideoChildren(deleted)[0];
    if (!videoClip) throw new Error("missing video clip");
    videoClip.metadata = { backlot: { ...(videoClip.metadata?.backlot ?? {}), generation: { nativeSpeech: speech } } };
    expect(otioToAssembly(asTimeline(deleted)).shots[0]!.nativeSpeech).toBeUndefined();
  });

  it("does not restore deleted audio from metadata, and ignores track names", () => {
    const shot = placed("A", D1, 0, 60);
    const assembly = cut([shot], {
      media: [video(D1, "A"), audio(MUSIC, "audio/mpeg", "music"), audio(BED, "audio/wav", "bed", { id: "bed" })],
      music: { digest: MUSIC, startFrame: 0, durationInFrames: 60, sourceStartFrame: 0 },
      ambientBeds: [{ id: "bed", digest: BED, startFrame: 0, durationInFrames: 60, sourceStartFrame: 0 }],
      timeline: {
        fps,
        totalFrames: 60,
        shots: [shot],
        transitions: [],
        narration: [],
        ambientBeds: [{ id: "bed", audioSrc: mediaRelativePath(BED, "audio/wav"), startFrame: 0, durationInFrames: 60, sourceStartFrame: 0 }],
      },
    });
    const doc = loose(assemblyToOtio(assembly));
    if (doc.tracks?.children) {
      doc.tracks.children = doc.tracks.children.filter((track) => track.kind === "Video");
    }
    if (doc.metadata?.backlot) {
      doc.metadata.backlot.music = { digest: MUSIC };
      doc.metadata.backlot.ambientBeds = assembly.ambientBeds;
      doc.metadata.backlot.totalFrames = 999;
    }
    const decoded = otioToAssembly(asTimeline(doc));
    expect(decoded.music).toBeNull();
    expect(decoded.ambientBeds).toBeUndefined();
    expect(decoded.totalFrames).toBe(60);

    const renamed = loose(assemblyToOtio(assembly));
    const musicTrack = renamed.tracks?.children?.find((track) => track.kind === "Audio" && track.children?.some((child) => child.metadata?.backlot?.role === "music"));
    if (!musicTrack) throw new Error("missing music track");
    musicTrack.name = "Narration";
    expect(otioToAssembly(asTimeline(renamed)).music?.digest).toBe(MUSIC);
  });

  it("uses the active canonical reference and refuses unsafe or missing ones", () => {
    const shot = placed("A", D1, 0, 24);
    const doc = loose(assemblyToOtio(cut([shot])));
    const clip = firstVideoChildren(doc)[0];
    if (!clip?.media_references) throw new Error("missing clip");
    expect(clip.media_references.DEFAULT_MEDIA?.target_url?.endsWith(".mp4")).toBe(true);
    clip.media_references.ALT = {
      OTIO_SCHEMA: "ExternalReference.1",
      target_url: mediaRelativePath(ALT, "video/mp4"),
      metadata: { backlot: { schemaVersion: 1, mediaType: "video/mp4" } },
    };
    clip.active_media_reference_key = "ALT";
    clip.metadata = { backlot: { ...(clip.metadata?.backlot ?? {}), generation: { digest: D1 } } };
    const decoded = otioToAssembly(asTimeline(doc));
    expect(decoded.shots[0]!.digest).toBe(ALT);
    expect(extractMediaReferences(asTimeline(doc)).map((ref) => ref.digest).sort()).toEqual([ALT, D1].sort());

    clip.media_references.BAD = { OTIO_SCHEMA: "ExternalReference.1", target_url: "../escape.mp4" };
    expect(refusal(() => otioToAssembly(asTimeline(doc)))).toMatch(/unsafe media target/);
    delete clip.media_references.BAD;
    clip.active_media_reference_key = "MISSING";
    expect(refusal(() => otioToAssembly(asTimeline(doc)))).toMatch(/missing active media reference/);
    clip.active_media_reference_key = "ALT";
    clip.media_references.ALIAS = {
      OTIO_SCHEMA: "ExternalReference.1",
      target_url: `media/${hash("e")}.wav`,
    };
    expect(refusal(() => extractMediaReferences(asTimeline(doc)))).toMatch(/duplicate path/);
  });

  it("refuses unsupported edits instead of dropping them", () => {
    const base = loose(assemblyToOtio(cut([placed("A", D1, 0, 24)])));
    const nested = loose(asTimeline(base));
    if (nested.tracks) nested.tracks.children = [{ OTIO_SCHEMA: "Stack.1", children: nested.tracks.children ?? [] }];
    expect(refusal(() => otioToAssembly(asTimeline(nested)))).toMatch(/nested composition/);

    const trimmed = loose(asTimeline(base));
    const track = trimmed.tracks?.children?.find((child) => child.kind === "Video");
    if (!track) throw new Error("missing track");
    track.source_range = { OTIO_SCHEMA: "TimeRange.1", start_time: { OTIO_SCHEMA: "RationalTime.1", value: 0, rate: fps }, duration: { OTIO_SCHEMA: "RationalTime.1", value: 12, rate: fps } };
    expect(refusal(() => otioToAssembly(asTimeline(trimmed)))).toMatch(/non-null track trim/);

    const disabled = loose(asTimeline(base));
    const disabledClip = firstVideoChildren(disabled)[0];
    if (!disabledClip) throw new Error("missing clip");
    disabledClip.enabled = false;
    expect(refusal(() => otioToAssembly(asTimeline(disabled)))).toMatch(/disabled/);

    const effected = loose(asTimeline(base));
    const effectedClip = firstVideoChildren(effected)[0];
    if (!effectedClip) throw new Error("missing clip");
    effectedClip.effects = [{ OTIO_SCHEMA: "LinearTimeWarp.1" }];
    expect(refusal(() => otioToAssembly(asTimeline(effected)))).toMatch(/unsupported effects/);

    const custom = loose(assemblyToOtio(cut([
      placed("A", D1, 0, 60, { outgoingDissolveFrames: 12 }),
      placed("B", D2, 48, 60, { incomingDissolveFrames: 12 }),
    ], { totalFrames: 108, media: [video(D1, "A"), video(D2, "B")] })));
    const transition = firstVideoChildren(custom).find((child) => child.OTIO_SCHEMA === "Transition.1");
    if (!transition) throw new Error("missing transition");
    transition.transition_type = "Custom";
    expect(refusal(() => otioToAssembly(asTimeline(custom)))).toMatch(/unsupported transition/);

    const withMusic = loose(assemblyToOtio(cut([placed("A", D1, 0, 24)], {
      media: [video(D1, "A"), audio(MUSIC, "audio/mpeg", "music")],
      music: { digest: MUSIC, startFrame: 0, durationInFrames: 24, sourceStartFrame: 0 },
    })));
    const audioTrack = withMusic.tracks?.children?.find((child) => child.kind === "Audio");
    if (!audioTrack?.children) throw new Error("missing audio track");
    audioTrack.children = [{
      OTIO_SCHEMA: "Transition.1",
      transition_type: "SMPTE_Dissolve",
      in_offset: { OTIO_SCHEMA: "RationalTime.1", value: 1, rate: fps },
      out_offset: { OTIO_SCHEMA: "RationalTime.1", value: 1, rate: fps },
    }, ...audioTrack.children];
    expect(refusal(() => otioToAssembly(asTimeline(withMusic)))).toMatch(/audio transitions/);

    const missingRange = loose(asTimeline(base));
    const missingClip = firstVideoChildren(missingRange)[0];
    if (!missingClip) throw new Error("missing clip");
    missingClip.source_range = null;
    expect(refusal(() => otioToAssembly(asTimeline(missingRange)))).toMatch(/null clip source range/);

    const unknown = loose(asTimeline(base));
    const unknownClip = firstVideoChildren(unknown)[0];
    if (!unknownClip) throw new Error("missing clip");
    unknownClip.metadata = { backlot: { schemaVersion: 1, role: "subtitle" } };
    expect(refusal(() => otioToAssembly(asTimeline(unknown)))).toMatch(/unknown clip role/);

    const both = cut([placed("A", D1, 0, 24)], {
      loudness: { targetLufs: -14, toleranceLu: 1, maxLoudnessRangeLu: 8, maxTruePeakDbfs: -1 },
      linearDeliveryLoudness: { targetLufs: -16, toleranceLu: 1, maxTruePeakDbfs: -1 },
    });
    expect(refusal(() => assemblyToOtio(both))).toMatch(/mutually exclusive/);
  });

  it("changes the serialized document without changing constituent digests", () => {
    const assembly = cut([placed("A", D1, 0, 60)], {
      loudness: { targetLufs: -14, toleranceLu: 1, maxLoudnessRangeLu: 8, maxTruePeakDbfs: -1 } satisfies LoudnessExpectation,
    });
    const first = serializeOtio(assembly);
    const edited = loose(JSON.parse(first) as OtioTimeline);
    const clip = firstVideoChildren(edited)[0];
    if (!clip) throw new Error("missing clip");
    clip.name = "renamed";
    const second = JSON.stringify(edited);
    expect(second).not.toBe(first);
    expect(extractMediaReferences(asTimeline(edited)).map((ref) => ref.digest)).toEqual([D1]);
  });
});

