import type { ArtifactDigest } from "../../../../../core/src/domain.ts";
import { createRationalTime, createTimeRange, mediaRelativePath, type OtioClip, type OtioTimeline, type OtioTrack, type OtioTrackChild } from "../../../../../assembly/src/otio/index.ts";
import { studioRenderableJoin, type StudioRenderableJoin } from "../../../../../core/src/studio/joins.ts";
import { joinOffsets, otioJoinTransition } from "../joins/otio-join.ts";
import type { StudioCutItem, StudioCutModel, StudioCutTrack } from "./cut-model.ts";

export interface ProgramTimelineMetadata {
  readonly productionId: string;
  readonly width: number | null;
  readonly height: number | null;
  readonly seed: string;
}

const TRACKS: readonly { readonly id: StudioCutTrack; readonly label: string }[] = [
  { id: "V1", label: "Picture" }, { id: "A1", label: "Narration" }, { id: "A2", label: "Music" },
  { id: "A3", label: "Sound bed" }, { id: "A4", label: "Sound effects" },
];

/** Portable OTIO names its exact sources, with every audible placement retaining its replay parameters. */
export function programOtio(model: StudioCutModel, mediaTypes: ReadonlyMap<string, string>, meta: ProgramTimelineMetadata): OtioTimeline {
  const fps = model.fps;
  const tracks: OtioTrack[] = [];
  const clip = (item: StudioCutItem, start: number, duration: number): OtioClip => {
    if (item.source === null) throw new Error(`no media reference for ${item.id}`);
    const mediaType = mediaTypes.get(item.source.digest);
    if (mediaType === undefined) throw new Error(`no media type for ${item.id}`);
    const p = item.placement;
    const role = item.track === "V1" ? "shot" : item.track === "A1" ? "narration" : item.track === "A2" ? "music" : item.track === "A3" ? "bed" : "effect";
    return {
      OTIO_SCHEMA: "Clip.2", name: item.label, source_range: createTimeRange(start, duration, fps),
      metadata: { backlot: { schemaVersion: 1, role, itemId: item.id, id: item.id, sourceInFrame: item.source.inFrame,
        ...(item.shotId === null ? {} : { shotId: item.shotId }), ...(item.cueId === null ? {} : { cueId: item.cueId }),
        ...(p === null ? {} : { volume: p.volume, fadeInFrames: p.fadeInFrames, fadeOutFrames: p.fadeOutFrames }),
        ...(p?.duckTo === undefined ? {} : { duckTo: p.duckTo }) } },
      media_references: { DEFAULT_MEDIA: { OTIO_SCHEMA: "ExternalReference.1", target_url: mediaRelativePath(item.source.digest as ArtifactDigest, mediaType), metadata: { backlot: { schemaVersion: 1, mediaType } } } },
      active_media_reference_key: "DEFAULT_MEDIA",
    };
  };
  for (const track of TRACKS) {
    const items = model.items.filter((item) => item.track === track.id).slice().sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
    if (items.length === 0) continue;
    if (track.id === "V1") {
      const children: OtioTrackChild[] = [];
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        // A join the hosted renderer cannot draw (an effect with no known kind) is refused, never written as a cut.
        const drawn = (join: StudioCutModel["joins"][number] | undefined): StudioRenderableJoin => {
          if (join === undefined) return { method: "cut", frames: 0 };
          const renderable = studioRenderableJoin({ method: join.method, frames: join.frames, effect: join.effect === undefined ? undefined : { kind: join.effect } });
          if (renderable === null) throw new Error("unsupported_join");
          return renderable;
        };
        const incoming = drawn(model.joins[i - 1]), outgoing = drawn(model.joins[i]);
        const inOffset = incoming.method === "cut" ? 0 : joinOffsets(incoming.frames).inOffset;
        const outOffset = outgoing.method === "cut" ? 0 : joinOffsets(outgoing.frames).outOffset;
        const duration = item.duration - inOffset - outOffset;
        if (duration < 1 || item.source === null) throw new Error("invalid transition handles");
        children.push(clip(item, item.source.inFrame + inOffset, duration));
        if (outgoing.method !== "cut") children.push(otioJoinTransition(outgoing, fps));
      }
      tracks.push({ OTIO_SCHEMA: "Track.1", name: `${track.id} ${track.label}`, kind: "Video", children });
      continue;
    }
    // OTIO sequential tracks cannot overlap. Keep overlapping placements on additional tracks instead of shortening them.
    const lanes: { cursor: number; children: OtioTrackChild[] }[] = [];
    for (const item of items) {
      let lane = lanes.find((entry) => entry.cursor <= item.start);
      if (lane === undefined) { lane = { cursor: 0, children: [] }; lanes.push(lane); }
      if (item.start > lane.cursor) lane.children.push({ OTIO_SCHEMA: "Gap.1", source_range: createTimeRange(0, item.start - lane.cursor, fps) });
      if (item.source === null) throw new Error(`no media reference for ${item.id}`);
      lane.children.push(clip(item, item.source.inFrame, item.duration));
      lane.cursor = item.start + item.duration;
    }
    lanes.forEach((lane, index) => tracks.push({ OTIO_SCHEMA: "Track.1", name: `${track.id} ${track.label}${index === 0 ? "" : ` ${index + 1}`}`, kind: "Audio", children: lane.children }));
  }
  return { OTIO_SCHEMA: "Timeline.1", name: "The cut", metadata: { backlot: { schemaVersion: 1, ...meta, width: meta.width ?? 0, height: meta.height ?? 0, fps } },
    global_start_time: createRationalTime(0, fps), tracks: { OTIO_SCHEMA: "Stack.1", children: tracks } };
}
