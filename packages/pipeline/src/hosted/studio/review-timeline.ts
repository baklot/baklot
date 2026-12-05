import type { ArtifactDigest } from "../../../../core/src/domain.ts";
import type { StudioReviewSource } from "../../../../core/src/studio/review-media.ts";
import { compareStudioReviewItemStart, studioReviewItemDuration } from "../../../../core/src/studio/review-anchor.ts";
import { mediaRelativePath } from "../../../../assembly/src/otio/convert.ts";
import { createTimeRange, type OtioExternalReference, type OtioMarker, type OtioTimeline, type OtioTrack, type OtioTrackChild } from "../../../../assembly/src/otio/schema.ts";
import { REVIEW_PROFILE_ID } from "../../../../bridge/src/review-profile.ts";

export interface StudioReviewTimelineInput {
  readonly source: StudioReviewSource;
  readonly sourceDigest: string;
  readonly frames: number;
  readonly rate: number;
  readonly proxies: readonly { readonly key: string; readonly digest: string; readonly mediaType: string; readonly bytes: number; readonly frames: number; readonly keyframeInterval: number | null }[];
  readonly windows: readonly { readonly at: number; readonly before: string; readonly after: string; readonly label: string; readonly start: number; readonly duration: number; readonly digest: string }[];
  /** Actual media types of original items, when the owned records can be read. */
  readonly originalMediaTypes?: Readonly<Record<string, string>>;
}

/** Review metadata describes the viewed media rather than an assembly's render configuration. */
export type StudioReviewTimeline = Omit<OtioTimeline, "metadata"> & {
  readonly metadata: { readonly backlot: { readonly production: string; readonly stage: string; readonly version: number; readonly label: string; readonly sourceDigest: string; readonly profile: typeof REVIEW_PROFILE_ID } };
};

export function studioReviewTargetUrl(digest: string, mediaType: string): string {
  return mediaRelativePath(digest as ArtifactDigest, mediaType);
}

/** The id of the review source track that binds a copy to the captions revision it carries. */
export const STUDIO_REVIEW_CAPTIONS_TRACK = "CAPTIONS";

export function buildStudioReviewTimeline(input: StudioReviewTimelineInput): StudioReviewTimeline {
  const { source, rate, frames } = input;
  const range = (start: number, duration: number) => createTimeRange(start, duration, rate);
  const references: Record<string, OtioExternalReference> = {};
  for (const proxy of input.proxies) {
    references[proxy.key] = {
      OTIO_SCHEMA: "ExternalReference.1", name: "",
      metadata: { backlot: { digest: proxy.digest, bytes: proxy.bytes, mediaType: proxy.mediaType, frames: proxy.frames, rate, keyframeInterval: proxy.keyframeInterval } },
      target_url: studioReviewTargetUrl(proxy.digest, proxy.mediaType), available_range: range(0, proxy.frames), available_image_bounds: null,
    };
  }
  const activeKey = source.programs.some((program) => program.key === "GRADED") ? "GRADED" : "DEFAULT_MEDIA";
  const markers: OtioMarker[] = source.markers.map((marker) => ({
    OTIO_SCHEMA: "Marker.2", name: marker.id, metadata: { backlot: { kind: marker.kind, label: marker.label } },
    marked_range: range(marker.start, marker.duration), color: marker.kind === "caption" ? "GREEN" : "YELLOW", comment: marker.text,
  }));
  // The captions track names the captions revision a copy carries, so the copy and its consent hold are bound to it. It has no media of its own,
  // and the words reach the timeline as markers, so the timeline is the one it was without the track.
  const tracks: OtioTrack[] = source.tracks.filter((track) => track.id !== STUDIO_REVIEW_CAPTIONS_TRACK).map((track) => {
    const children: OtioTrackChild[] = [];
    let position = 0;
    for (const item of [...track.items].sort(compareStudioReviewItemStart)) {
      if (item.start > position) children.push({ OTIO_SCHEMA: "Gap.1", source_range: range(0, item.start - position), effects: [], markers: [], enabled: true });
      const duration = studioReviewItemDuration(source.frames, frames, item.duration);
      const original = item.source;
      const originalType = original === null ? undefined : input.originalMediaTypes?.[original.digest];
      let originalTarget = original === null ? null : `media/${original.digest.slice(7)}`;
      if (original !== null && originalType !== undefined) {
        try { originalTarget = studioReviewTargetUrl(original.digest, originalType); }
        catch { /* The inspector can still show the digest when the type has no OTIO extension. */ }
      }
      children.push({
        OTIO_SCHEMA: "Clip.2", name: item.description === null ? item.label : `${item.label}: ${item.description}`,
        metadata: { backlot: { item: { id: item.id, label: item.label }, ...(original === null ? {} : { source: { track: track.id, target_url: originalTarget, source_range: range(original.start, original.duration) } }) } },
        source_range: range(item.start, duration), effects: [], markers: [], enabled: true,
        media_references: references, active_media_reference_key: activeKey,
      });
      position = item.start + duration;
    }
    if (position < frames) children.push({ OTIO_SCHEMA: "Gap.1", source_range: range(0, frames - position), effects: [], markers: [], enabled: true });
    return { OTIO_SCHEMA: "Track.1", name: track.id, kind: track.kind, metadata: { backlot: { label: track.label } }, source_range: null, effects: [], markers: [], enabled: true, children };
  });
  return {
    OTIO_SCHEMA: "Timeline.1", name: source.title, global_start_time: null,
    metadata: { backlot: { production: source.productionId, stage: source.stageId, version: source.version, label: source.label, sourceDigest: input.sourceDigest, profile: REVIEW_PROFILE_ID } },
    tracks: {
      OTIO_SCHEMA: "Stack.1", name: "", source_range: range(0, frames), effects: [], markers, enabled: true,
      metadata: { backlot: { windows: input.windows.map((window) => ({ at: window.at, before: window.before, after: window.after, label: window.label, start: window.start, duration: window.duration, target_url: studioReviewTargetUrl(window.digest, input.proxies.find((proxy) => proxy.key === activeKey)?.mediaType ?? "video/mp4") })) } },
      children: tracks,
    },
  };
}
