import type { TransitionKind } from "../timeline.ts";

/** Props cross the render bundle boundary and therefore must be plain JSON. */
export type RemotionCompositionValue =
  | null
  | boolean
  | number
  | string
  | readonly RemotionCompositionValue[]
  | { readonly [key: string]: RemotionCompositionValue };

export type RemotionCompositionProps = {
  readonly [key: string]: RemotionCompositionValue;
};

interface RemotionShotTimelineSpec {
  readonly shotId: string;
  readonly timelineStartFrame: number;
  readonly durationInFrames: number;
  readonly incomingDissolveFrames: number;
  readonly outgoingDissolveFrames: number;
  readonly incomingTransitionKind?: TransitionKind | undefined;
  readonly outgoingTransitionKind?: TransitionKind | undefined;
}

export interface RemotionMediaShotSpec extends RemotionShotTimelineSpec {
  readonly renderKind?: "media" | undefined;
  /** Relative asset path served via Remotion's publicDir, e.g. staticFile('shot_01.mp4'). */
  readonly mediaSrc: string;
  readonly inFrame: number;
  readonly outFrame: number;
  readonly nativeSpeech?: RemotionNativeSpeechSpec | undefined;
}

export interface RemotionComposedShotSpec extends RemotionShotTimelineSpec {
  readonly renderKind: "composed";
  /** Identifier in Backlot's statically bundled composed-shot registry. */
  readonly compositionId: string;
  /** Registry-validated plain JSON, safe to cross Remotion's bundle boundary. */
  readonly props: RemotionCompositionProps;
}

export type RemotionShotSpec = RemotionMediaShotSpec | RemotionComposedShotSpec;

export interface RemotionNativeSpeechSpec {
  readonly speakerId: string;
  readonly text?: string | undefined;
  readonly fromFrame: number;
  readonly toFrame: number;
  readonly volume?: number | undefined;
}

export interface RemotionNarrationSpec {
  readonly cueId: string;
  /** Relative audio path served via Remotion's publicDir, e.g. staticFile('narration_01.mp3'). */
  readonly audioSrc: string;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly sourceStartFrame?: number | undefined;
  readonly volume?: number | undefined;
  /** Music level while this cue speaks. Omit for the bed's ducked level. */
  readonly duckTo?: number | undefined;
}

export interface RemotionMusicSpec {
  /** Relative audio path served via Remotion's publicDir, e.g. staticFile('music.mp3'). */
  readonly audioSrc: string;
  /** Level between lines. */
  readonly volume?: number | undefined;
  /** Level under a line that sets no level of its own. */
  readonly duckedVolume?: number | undefined;
  readonly startFrame?: number | undefined;
  readonly durationInFrames?: number | undefined;
  readonly sourceStartFrame?: number | undefined;
}


export interface AmbientBedSpec {
  readonly id: string;
  readonly audioSrc: string;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly sourceStartFrame?: number | undefined;
  readonly volume?: number | undefined;
  readonly fadeInFrames?: number | undefined;
  readonly fadeOutFrames?: number | undefined;
}

export interface SoundEffectSpec {
  readonly id: string;
  readonly audioSrc: string;
  readonly triggerFrame: number;
  /** Cut the effect after this many frames. Omit to play the whole file. */
  readonly durationInFrames?: number | undefined;
  readonly sourceStartFrame?: number | undefined;
  readonly volume?: number | undefined;
}
export interface RemotionCaptionSpec {
  readonly startFrame: number;
  readonly endFrame: number;
  readonly text: string;
}

export interface RemotionTechCalloutSpec {
  readonly kind: "tech_callout";
  readonly type?: "tech_callout" | undefined;
  readonly title: string;
  readonly subtitle: string;
  readonly metric: string;
  readonly coordinates: {
    readonly x: number;
    readonly y: number;
  };
  readonly icon?: string | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionTelemetryPillSpec {
  readonly kind: "telemetry_pill";
  readonly type?: "telemetry_pill" | undefined;
  readonly text: string;
  readonly status: "connected" | "searching";
  readonly pingMs?: number | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly position?: "top-left" | "top-right" | undefined;
}

export interface RemotionLocationKickerSpec {
  readonly kind: "location_kicker";
  readonly type?: "location_kicker" | undefined;
  readonly locationName: string;
  readonly coordinatesText: string;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionEndCardSpec {
  readonly kind: "end_card";
  readonly type?: "end_card" | undefined;
  readonly headline: string;
  readonly subheadline: string;
  readonly productTagline: string;
  readonly ctaText: string;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

/** Brand-system overlays. These carry no HUD chrome and render the real vector mark. */
export interface RemotionBrandLowerThirdSpec {
  readonly kind: "brand_lower_third";
  readonly title: string;
  readonly subtitle?: string | undefined;
  readonly kicker?: string | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionBrandStatChipSpec {
  readonly kind: "brand_stat_chip";
  readonly value: string | number;
  readonly unit: string;
  readonly label?: string | undefined;
  readonly position?: "top-left" | "top-right" | "bottom-left" | "bottom-right" | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

export interface RemotionBrandEndCardSpec {
  readonly kind: "brand_end_card";
  readonly tagline?: string | undefined;
  readonly ctaText?: string | undefined;
  readonly subtext?: string | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
}

/**
 * Hand-lettered title for a period theatrical short, laid over the painting.
 * The lettering rides above an optional iris, so it stays readable as the
 * picture irises in from black or out to it.
 */
export interface RemotionPeriodTitleSpec {
  readonly kind: "period_title";
  /** Burned-in copy, verbatim. */
  readonly text: string;
  /** "stacked" letters a short leading word small above the rest; "line" letters it on one line. */
  readonly layout: "stacked" | "line";
  /** Centre of the lettering block, in composition pixels. */
  readonly center: { readonly x: number; readonly y: number };
  /** Font size of the main lettering, in composition pixels. */
  readonly sizePx: number;
  readonly palette: {
    readonly fill: string;
    readonly leadFill: string;
    readonly ink: string;
    readonly shadow: string;
  };
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly dissolveInFrames: number;
  readonly dissolveOutFrames: number;
  /** Radius keyframes relative to the title's start frame. */
  readonly iris?: {
    readonly center: { readonly x: number; readonly y: number };
    readonly keys: readonly { readonly frame: number; readonly radiusPx: number }[];
  } | undefined;
}

export type RemotionGraphicSpec =
  | RemotionTechCalloutSpec
  | RemotionTelemetryPillSpec
  | RemotionLocationKickerSpec
  | RemotionEndCardSpec
  | RemotionBrandLowerThirdSpec
  | RemotionBrandStatChipSpec
  | RemotionBrandEndCardSpec
  | RemotionPeriodTitleSpec;

export interface FilmCompositionProps {
  readonly timelineTotalFrames: number;
  /** Frames over which picture and mix resolve at the tail. */
  readonly resolveFrames?: number | undefined;
  /** Override for the music bed. 0 means the score ends itself and must not be faded. */
  readonly musicResolveFrames?: number | undefined;
  readonly fps: number;
  readonly width: number;
  readonly height: number;
  readonly shots: readonly RemotionShotSpec[];
  readonly narration?: readonly RemotionNarrationSpec[] | undefined;
  readonly music?: RemotionMusicSpec | null | undefined;
  readonly ambientBeds?: readonly AmbientBedSpec[] | undefined;
  readonly soundEffects?: readonly SoundEffectSpec[] | undefined;
  readonly captions?: readonly RemotionCaptionSpec[] | null | undefined;
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  /**
   * Deterministic seed pinned for all composition randomness.
   * Remotion's random() uses this seed to ensure cross-thread consistency.
   */
  readonly seed: string;
}
