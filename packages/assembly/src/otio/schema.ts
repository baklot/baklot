import type { ArtifactDigest, ShotId } from "../../../core/src/domain.ts";
import type { NativeSpeech } from "../../../core/src/speech.ts";
import type {
  AssemblyBedPlacement,
  AssemblyEffectPlacement,
  LoudnessExpectation,
} from "../../../core/src/ports.ts";
import type { FilmLookOptions } from "../film-look.ts";
import type {
  RemotionCaptionSpec,
  RemotionGraphicSpec,
} from "../remotion/types.ts";
import type {
  Timeline,
  TimelineNarrationPlacement,
  TimelineShotPlacement,
  TimelineTransitionPlacement,
  TransitionKind,
} from "../timeline.ts";

// ============================================================================
// OpenTimelineIO 0.18.1 Schema Definitions
// ============================================================================

export interface OtioRationalTime {
  readonly OTIO_SCHEMA: "RationalTime.1";
  readonly rate: number;
  readonly value: number;
}

export interface OtioTimeRange {
  readonly OTIO_SCHEMA: "TimeRange.1";
  readonly start_time: OtioRationalTime;
  readonly duration: OtioRationalTime;
}

export interface OtioExternalReference {
  readonly OTIO_SCHEMA: "ExternalReference.1";
  readonly metadata?: Record<string, unknown>;
  readonly name?: string;
  readonly available_range?: OtioTimeRange | null;
  readonly available_image_bounds?: unknown | null;
  readonly target_url: string;
}

export type OtioMarkerColor =
  | "PINK"
  | "RED"
  | "ORANGE"
  | "YELLOW"
  | "GREEN"
  | "CYAN"
  | "BLUE"
  | "PURPLE"
  | "MAGENTA"
  | "BLACK"
  | "WHITE"
  | string;

export interface OtioMarker {
  readonly OTIO_SCHEMA: "Marker.1" | "Marker.2";
  readonly metadata?: Record<string, unknown>;
  readonly name: string;
  readonly color: OtioMarkerColor;
  readonly marked_range: OtioTimeRange;
  readonly comment?: string;
}

export interface OtioTransition {
  readonly OTIO_SCHEMA: "Transition.1";
  readonly metadata?: Record<string, unknown>;
  readonly name?: string;
  readonly transition_type: "SMPTE_Dissolve" | "Custom" | string;
  readonly in_offset: OtioRationalTime;
  readonly out_offset: OtioRationalTime;
}

export interface OtioClip {
  readonly OTIO_SCHEMA: "Clip.2";
  readonly metadata?: Record<string, unknown>;
  readonly name: string;
  readonly source_range: OtioTimeRange | null;
  readonly effects?: readonly unknown[];
  readonly markers?: readonly OtioMarker[];
  readonly enabled?: boolean;
  readonly color?: string | null;
  readonly media_references: Record<string, OtioExternalReference>;
  readonly active_media_reference_key: string;
}

export interface OtioGap {
  readonly OTIO_SCHEMA: "Gap.1";
  readonly metadata?: Record<string, unknown>;
  readonly name?: string;
  readonly source_range: OtioTimeRange | null;
  readonly effects?: readonly unknown[];
  readonly markers?: readonly OtioMarker[];
  readonly enabled?: boolean;
  readonly color?: string | null;
}

export type OtioTrackChild = OtioClip | OtioGap | OtioTransition;

export interface OtioTrack {
  readonly OTIO_SCHEMA: "Track.1";
  readonly metadata?: Record<string, unknown>;
  readonly name: string;
  readonly kind: "Video" | "Audio";
  readonly source_range?: OtioTimeRange | null;
  readonly effects?: readonly unknown[];
  readonly markers?: readonly OtioMarker[];
  readonly enabled?: boolean;
  readonly color?: string | null;
  readonly children: readonly OtioTrackChild[];
}

export interface OtioStack {
  readonly OTIO_SCHEMA: "Stack.1";
  readonly metadata?: Record<string, unknown>;
  readonly name?: string;
  readonly source_range?: OtioTimeRange | null;
  readonly effects?: readonly unknown[];
  readonly markers?: readonly OtioMarker[];
  readonly enabled?: boolean;
  readonly color?: string | null;
  readonly children: readonly (OtioTrack | OtioStack)[];
}

// ============================================================================
// Backlot Metadata Namespace (metadata.backlot.schemaVersion = 1)
// ============================================================================

export interface BacklotMetadata {
  readonly schemaVersion: 1;
  readonly productionId: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly totalFrames: number;
  readonly seed: string;
  readonly resolveFrames?: number | undefined;
  readonly musicResolveFrames?: number | undefined;
  readonly persistComposite?: boolean | undefined;
  readonly filmLook?: FilmLookOptions | undefined;
  readonly loudness?: LoudnessExpectation | undefined;
  readonly captions?: readonly RemotionCaptionSpec[] | null | undefined;
  readonly captionsDigest?: ArtifactDigest | null | undefined;
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  readonly provenance?: Record<string, unknown> | undefined;
  readonly music?: {
    readonly digest: ArtifactDigest;
    readonly volume?: number | undefined;
    readonly duckedVolume?: number | undefined;
  } | null | undefined;
  readonly ambientBeds?: readonly AssemblyBedPlacement[] | undefined;
  readonly soundEffects?: readonly AssemblyEffectPlacement[] | undefined;
  readonly shotsMetadata?: Readonly<Record<string, Record<string, unknown>>> | undefined;
  readonly [key: string]: unknown;
}

export interface OtioTimeline {
  readonly OTIO_SCHEMA: "Timeline.1";
  readonly metadata: {
    readonly backlot: BacklotMetadata;
    readonly [key: string]: unknown;
  };
  readonly name: string;
  readonly global_start_time?: OtioRationalTime | null;
  readonly tracks: OtioStack;
}

// ============================================================================
// Assembly-Owned Resolved Model
// ============================================================================

export interface ResolvedMediaDescriptor {
  readonly digest: ArtifactDigest;
  readonly mediaType: string;
  readonly relativePath: string; // e.g. "media/<sha256>.<ext>"
  readonly kind: "shot" | "narration" | "music" | "bed" | "effect" | "caption";
  readonly shotId?: ShotId | undefined;
  readonly cueId?: string | undefined;
  readonly id?: string | undefined;
}

export interface ResolvedAssemblyShot {
  readonly shotId: ShotId;
  readonly digest: ArtifactDigest;
  readonly inFrame: number;
  readonly outFrame: number;
  readonly timelineStartFrame: number;
  readonly durationInFrames: number;
  readonly incomingDissolveFrames?: number | undefined;
  readonly outgoingDissolveFrames?: number | undefined;
  readonly nativeSpeech?: (NativeSpeech & {
    readonly fromFrame: number;
    readonly toFrame: number;
    readonly volume: number;
  }) | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}

export interface ResolvedAssemblyNarration {
  readonly cueId: string;
  readonly digest: ArtifactDigest;
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly endFrame: number;
  readonly speakerId?: string | undefined;
  readonly text?: string | undefined;
  readonly volume?: number | undefined;
  readonly duckTo?: number | undefined;
}

export interface ResolvedAssemblyMusic {
  readonly digest: ArtifactDigest;
  readonly volume?: number | undefined;
  readonly duckedVolume?: number | undefined;
}

export interface ResolvedAssembly {
  readonly productionId: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly totalFrames: number;
  readonly timeline: Timeline;
  readonly media: readonly ResolvedMediaDescriptor[];
  readonly shots: readonly ResolvedAssemblyShot[];
  readonly narration: readonly ResolvedAssemblyNarration[];
  readonly music?: ResolvedAssemblyMusic | null | undefined;
  readonly ambientBeds?: readonly AssemblyBedPlacement[] | undefined;
  readonly soundEffects?: readonly AssemblyEffectPlacement[] | undefined;
  readonly captions?: readonly RemotionCaptionSpec[] | null | undefined;
  readonly captionsDigest?: ArtifactDigest | null | undefined;
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  readonly seed: string;
  readonly resolveFrames?: number | undefined;
  readonly musicResolveFrames?: number | undefined;
  readonly filmLook?: FilmLookOptions | undefined;
  readonly loudness?: LoudnessExpectation | undefined;
  readonly persistComposite?: boolean | undefined;
  readonly provenance?: Record<string, unknown> | undefined;
}

export interface MediaReferenceDescriptor {
  readonly digest: ArtifactDigest;
  readonly targetUrl: string;
  readonly kind?: "shot" | "narration" | "music" | "bed" | "effect" | "caption" | undefined;
  readonly mediaType?: string | undefined;
}

// Helpers for creating OTIO structures
export function createRationalTime(value: number, rate: number): OtioRationalTime {
  return {
    OTIO_SCHEMA: "RationalTime.1",
    rate,
    value,
  };
}

export function createTimeRange(
  startValue: number,
  durationValue: number,
  rate: number,
): OtioTimeRange {
  return {
    OTIO_SCHEMA: "TimeRange.1",
    start_time: createRationalTime(startValue, rate),
    duration: createRationalTime(durationValue, rate),
  };
}
