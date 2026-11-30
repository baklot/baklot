import type { ArtifactDigest } from "../../../../../core/src/domain.ts";
import type { Captions } from "../../../../../core/src/studio/documents/captions.ts";
import type { StudioNoteState } from "../stage-calls.ts";
import { mediaRelativePath } from "../../../../../assembly/src/otio/convert.ts";
import { createTimeRange, type OtioClip, type OtioMarker, type OtioTimeline, type OtioTrack } from "../../../../../assembly/src/otio/schema.ts";

/** Cut spans are in the finished master, while source records preserve their original take ranges. */
export interface StudioHandoffInput {
  readonly title: string;
  readonly production: string;
  readonly editDecision: { readonly revision: number; readonly digest: string };
  readonly master: { readonly deliverableId: string; readonly artifactId: string; readonly revision: number; readonly digest: string; readonly mediaType: string };
  readonly kind: "picture" | "sound";
  readonly rate: number;
  readonly duration: number;
  readonly items: readonly { readonly start: number; readonly duration: number; readonly source: { readonly artifactId: string; readonly digest: string; readonly inFrame: number; readonly outFrame: number } }[];
  readonly captions: Captions["cues"];
  readonly chapters: readonly { readonly id: string; readonly text: string; readonly start: number; readonly duration: number }[];
  readonly notes: readonly StudioNoteState[];
}

/** A portable handoff references the delivered master, not the source media used to make it. */
export function buildStudioHandoffTimeline(input: StudioHandoffInput): OtioTimeline {
  const range = (start: number, duration: number) => createTimeRange(start, duration, input.rate);
  const reference = { OTIO_SCHEMA: "ExternalReference.1" as const, target_url: mediaRelativePath(input.master.digest as ArtifactDigest, input.master.mediaType), available_range: range(0, input.duration) };
  const clip = (name: string, start: number, duration: number, metadata?: Record<string, unknown>): OtioClip => ({
    OTIO_SCHEMA: "Clip.2", name, source_range: range(start, duration), ...(metadata === undefined ? {} : { metadata }),
    media_references: { DEFAULT_MEDIA: reference }, active_media_reference_key: "DEFAULT_MEDIA",
  });
  const tracks: OtioTrack[] = [];
  if (input.kind === "picture") tracks.push({
    OTIO_SCHEMA: "Track.1", name: "V1 Picture", kind: "Video", children: input.items.map((item) => {
      const parts = item.source.artifactId.split("/");
      const name = parts.length === 3 && parts[0] === "take" ? parts[1]! : item.source.artifactId;
      const { artifactId, digest, inFrame, outFrame } = item.source;
      return clip(name, item.start, item.duration, { backlot: { schemaVersion: 1, role: "shot", source: { artifactId, digest, inFrame, outFrame } } });
    }),
  });
  tracks.push({ OTIO_SCHEMA: "Track.1", name: "A1 Sound", kind: "Audio", children: [clip("Sound", 0, input.duration)] });
  const markers: OtioMarker[] = input.captions.map((cue) => ({ OTIO_SCHEMA: "Marker.2", name: cue.cueId, color: "GREEN", comment: cue.text, marked_range: range(cue.fromFrame, cue.toFrame - cue.fromFrame) }));
  if (input.kind === "sound") for (const chapter of input.chapters) markers.push({ OTIO_SCHEMA: "Marker.2", name: chapter.id, color: "BLUE", comment: chapter.text, marked_range: range(chapter.start, chapter.duration) });
  const unanchored: unknown[] = [];
  for (const { note, state, answer } of input.notes) {
    const metadata = { stage: note.stageId, version: note.madeOn.version, state, answer: answer?.body ?? null };
    if (note.anchor?.kind === "timeline") {
      markers.push({
        OTIO_SCHEMA: "Marker.2", name: note.id, color: "RED", comment: note.body,
        marked_range: createTimeRange(note.anchor.start, note.anchor.duration, note.anchor.rate), metadata: { backlot: metadata }
      });
    } else unanchored.push({ id: note.id, ...metadata, body: note.body });
  }
  return {
    OTIO_SCHEMA: "Timeline.1", name: input.title,
    metadata: {
      backlot: {
        profile: "studio-handoff-v1", production: input.production, editDecision: input.editDecision,
        master: { deliverableId: input.master.deliverableId, artifactId: input.master.artifactId, revision: input.master.revision, digest: input.master.digest }, notes: unanchored
      }
    },
    tracks: { OTIO_SCHEMA: "Stack.1", children: tracks, markers }
  } as unknown as OtioTimeline; // The shared OTIO type narrows metadata to assembly-only fields.
}

/** Build an approver's timeline from the stored handoff without carrying private fields forward. */
export function studioMemberHandoffTimeline(stored: OtioTimeline): OtioTimeline {
  const backlot = stored.metadata.backlot as unknown as {
    profile: string; production: string;
    editDecision: { revision: number; digest: string };
    master: { deliverableId: string; artifactId: string; revision: number; digest: string };
  };
  const timeRange = (value: NonNullable<OtioClip["source_range"]>) => ({
    OTIO_SCHEMA: "TimeRange.1" as const,
    start_time: { OTIO_SCHEMA: "RationalTime.1" as const, value: value.start_time.value, rate: value.start_time.rate },
    duration: { OTIO_SCHEMA: "RationalTime.1" as const, value: value.duration.value, rate: value.duration.rate },
  });
  return {
    OTIO_SCHEMA: "Timeline.1", name: stored.name,
    metadata: { backlot: {
      profile: backlot.profile, production: backlot.production,
      editDecision: { revision: backlot.editDecision.revision, digest: backlot.editDecision.digest },
      master: { deliverableId: backlot.master.deliverableId, artifactId: backlot.master.artifactId, revision: backlot.master.revision, digest: backlot.master.digest },
    } },
    tracks: {
      OTIO_SCHEMA: "Stack.1",
      children: stored.tracks.children.filter((track): track is OtioTrack => track.OTIO_SCHEMA === "Track.1").map((track) => ({
        OTIO_SCHEMA: "Track.1", name: track.name, kind: track.kind,
        children: track.children.filter((child): child is OtioClip => child.OTIO_SCHEMA === "Clip.2").map((clip) => {
          const reference = clip.media_references.DEFAULT_MEDIA!;
          return {
            OTIO_SCHEMA: "Clip.2", name: clip.name,
            source_range: clip.source_range === null ? null : timeRange(clip.source_range),
            media_references: { DEFAULT_MEDIA: {
              OTIO_SCHEMA: "ExternalReference.1", target_url: reference.target_url,
              available_range: reference.available_range == null ? reference.available_range : timeRange(reference.available_range),
            } },
            active_media_reference_key: clip.active_media_reference_key,
          };
        }),
      })),
      markers: (stored.tracks.markers ?? []).filter((marker) => marker.color === "GREEN" || marker.color === "BLUE").map((marker) => ({
        OTIO_SCHEMA: marker.OTIO_SCHEMA, name: marker.name, color: marker.color, comment: marker.comment,
        marked_range: timeRange(marker.marked_range),
      })),
    },
  } as unknown as OtioTimeline;
}
