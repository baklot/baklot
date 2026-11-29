import type { ArtifactDigest, ShotId } from "../../../core/src/domain.ts";
import type { NativeSpeech } from "../../../core/src/speech.ts";
import type { TransitionKind } from "../timeline.ts";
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
import type { Timeline } from "../timeline.ts";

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

/**
 * Linear delivery loudness. Mutually exclusive with dynamic `loudness`.
 * Dynamic conform keeps the full LoudnessExpectation, including range.
 */
export type LinearDeliveryLoudness = Pick<
  LoudnessExpectation,
  "targetLufs" | "toleranceLu" | "maxTruePeakDbfs"
>;

export type BacklotClipRole =
  | "shot"
  | "composition"
  | "narration"
  | "music"
  | "bed"
  | "effect"
  | "native_speech";

/**
 * Clip-local replay facts. Geometry lives in the OTIO ranges, not here.
 * Generation records are nested so they cannot overwrite role or identity.
 */
export interface BacklotClipMetadata {
  readonly schemaVersion: 1;
  readonly role: BacklotClipRole;
  readonly shotId?: string;
  readonly cueId?: string;
  readonly id?: string;
  readonly speakerId?: string;
  readonly text?: string;
  readonly volume?: number;
  readonly duckedVolume?: number;
  readonly duckTo?: number;
  readonly fadeInFrames?: number;
  readonly fadeOutFrames?: number;
  readonly incomingDissolveFrames?: number;
  readonly outgoingDissolveFrames?: number;
  readonly tailHandleFrames?: number;
  readonly compositionId?: string;
  readonly compositionProps?: unknown;
  readonly generation?: Readonly<Record<string, unknown>>;
}

export interface BacklotReferenceMetadata {
  readonly schemaVersion: 1;
  readonly mediaType: string;
}

/**
 * Root replay facts. Playback geometry is not stored here: no music window,
 * bed/effect placements, shot snapshots, or totalFrames.
 */
export interface BacklotMetadata {
  readonly schemaVersion: 1;
  readonly productionId: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly seed: string;
  readonly resolveFrames?: number | undefined;
  readonly musicResolveFrames?: number | undefined;
  readonly persistComposite?: boolean | undefined;
  readonly filmLook?: FilmLookOptions | undefined;
  readonly loudness?: LoudnessExpectation | undefined;
  readonly linearDeliveryLoudness?: LinearDeliveryLoudness | undefined;
  readonly captions?: readonly RemotionCaptionSpec[] | null | undefined;
  readonly captionsDigest?: ArtifactDigest | null | undefined;
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  readonly provenance?: Record<string, unknown> | undefined;
}

export interface OtioTimeline {
  readonly OTIO_SCHEMA: "Timeline.1";
  readonly metadata: {
    readonly backlot: BacklotMetadata;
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

export type ResolvedAssemblyShot =
  | {
    readonly renderKind?: "media" | undefined;
  readonly shotId: ShotId;
  readonly digest: ArtifactDigest;
  readonly inFrame: number;
  readonly outFrame: number;
  readonly timelineStartFrame: number;
  readonly durationInFrames: number;
  readonly incomingDissolveFrames?: number | undefined;
  readonly outgoingDissolveFrames?: number | undefined;
  readonly incomingTransitionKind?: TransitionKind | undefined;
  readonly outgoingTransitionKind?: TransitionKind | undefined;
  readonly nativeSpeech?: (NativeSpeech & {
    readonly fromFrame: number;
    readonly toFrame: number;
    readonly volume: number;
  }) | undefined;
  readonly metadata?: Record<string, unknown> | undefined;
}
  | {
    readonly renderKind: "composed";
    readonly shotId: ShotId;
    readonly compositionId: string;
    readonly props: unknown;
    /** Absent at render time. Kept optional for inspection-code compatibility. */
    readonly digest?: ArtifactDigest | undefined;
    readonly inFrame?: number | undefined;
    readonly outFrame?: number | undefined;
    readonly nativeSpeech?: undefined;
    readonly timelineStartFrame: number;
    readonly durationInFrames: number;
    readonly incomingDissolveFrames?: number | undefined;
    readonly outgoingDissolveFrames?: number | undefined;
    readonly incomingTransitionKind?: TransitionKind | undefined;
    readonly outgoingTransitionKind?: TransitionKind | undefined;
  };

export interface ResolvedAssemblyNarration {
  readonly cueId: string;
  readonly digest: ArtifactDigest;
  readonly startFrame: number;
  readonly durationFrames: number;
  readonly endFrame: number;
  readonly sourceStartFrame: number;
  readonly speakerId?: string | undefined;
  readonly text?: string | undefined;
  readonly volume?: number | undefined;
  readonly duckTo?: number | undefined;
}

export interface ResolvedAssemblyMusic {
  readonly digest: ArtifactDigest;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly sourceStartFrame: number;
  readonly volume?: number | undefined;
  readonly duckedVolume?: number | undefined;
}

export interface ResolvedAssemblyBed extends AssemblyBedPlacement {
  readonly sourceStartFrame: number;
}

export interface ResolvedAssemblyEffect extends AssemblyEffectPlacement {
  readonly sourceStartFrame: number;
  readonly durationInFrames: number;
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
  readonly ambientBeds?: readonly ResolvedAssemblyBed[] | undefined;
  readonly soundEffects?: readonly ResolvedAssemblyEffect[] | undefined;
  readonly captions?: readonly RemotionCaptionSpec[] | null | undefined;
  readonly captionsDigest?: ArtifactDigest | null | undefined;
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  readonly seed: string;
  readonly resolveFrames?: number | undefined;
  readonly musicResolveFrames?: number | undefined;
  readonly filmLook?: FilmLookOptions | undefined;
  readonly loudness?: LoudnessExpectation | undefined;
  readonly linearDeliveryLoudness?: LinearDeliveryLoudness | undefined;
  readonly persistComposite?: boolean | undefined;
  readonly provenance?: Record<string, unknown> | undefined;
}

export interface MediaReferenceDescriptor {
  readonly digest: ArtifactDigest;
  readonly targetUrl: string;
  readonly kind?: "shot" | "narration" | "music" | "bed" | "effect" | "caption" | undefined;
  readonly mediaType?: string | undefined;
  readonly shotId?: ShotId | undefined;
  readonly cueId?: string | undefined;
  readonly id?: string | undefined;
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

