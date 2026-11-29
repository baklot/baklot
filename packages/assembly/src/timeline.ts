import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import {
  findSpeechConflicts,
  resolveNativeSpeechWindow,
  type NativeSpeech,
  type SpeechConflict,
  type SpeechSpan,
} from "../../core/src/speech.ts";
import type { AmbientBedSpec, SoundEffectSpec } from "./remotion/types.ts";

/**
 * Exact rational arithmetic for audio-to-frame conversion.
 * Avoids any floating-point second accumulation.
 */
export function audioSamplesToFrames(
  samples: number | bigint,
  sampleRate: number,
  fps: number,
): number {
  if (sampleRate <= 0) {
    throw new Error(`Sample rate must be positive, got ${sampleRate}`);
  }
  if (fps <= 0) {
    throw new Error(`FPS must be positive, got ${fps}`);
  }
  const s = BigInt(samples);
  const sr = BigInt(sampleRate);
  const f = BigInt(Math.round(fps));
  // Round to nearest frame: (s * f + sr / 2) / sr
  const frames = (s * f + sr / 2n) / sr;
  return Number(frames);
}

/**
 * Convert exact rational seconds (numerator / denominator) to frames.
 */
export function rationalSecondsToFrames(
  num: number | bigint,
  den: number | bigint,
  fps: number,
): number {
  const d = BigInt(den);
  if (d <= 0n) {
    throw new Error(`Denominator must be positive, got ${den}`);
  }
  const n = BigInt(num);
  const f = BigInt(Math.round(fps));
  // Round to nearest frame: (n * f + d / 2) / d
  const frames = (n * f + d / 2n) / d;
  return Number(frames);
}

/**
 * Convert seconds to frames using exact rational fraction representation
 * (up to microseconds precision) to prevent rounding drift.
 */
export function measuredSecondsToFrames(seconds: number, fps: number): number {
  if (seconds < 0) {
    throw new Error(`Seconds cannot be negative, got ${seconds}`);
  }
  // Convert float seconds to integer microseconds to perform rational conversion
  const micros = BigInt(Math.round(seconds * 1_000_000));
  const den = 1_000_000n;
  const f = BigInt(Math.round(fps));
  const frames = (micros * f + den / 2n) / den;
  return Number(frames);
}

export const TRANSITION_EFFECT_KINDS = ["fade_black", "fade_white", "slide_left", "slide_right", "zoom_in"] as const;
export const TRANSITION_KINDS = ["cut", "dissolve", ...TRANSITION_EFFECT_KINDS] as const;
export type TransitionKind = (typeof TRANSITION_KINDS)[number];

export interface TransitionSpec {
  readonly fromShotId: ShotId;
  readonly toShotId: ShotId;
  readonly kind: TransitionKind;
  /** Number of frames for the transition. Must be 0 for a cut, positive for an overlap. */
  readonly frames: number;
}

export type ShotTimelineInput =
  | {
    readonly renderKind?: "media" | undefined;
  readonly id: ShotId;
  /** Target visible duration in frames at the production fps. */
  readonly targetFrames: number;
  /**
   * Extra frames generated on each side to give the editor transition handles.
   * A shot with insufficient handles cannot participate in a dissolve.
   */
  readonly handleFrames: number;
  readonly digest?: ArtifactDigest;
  readonly narrationCueId?: string | null;
  readonly nativeSpeech?: NativeSpeech | undefined;
}
  | {
    readonly renderKind: "composed";
    readonly id: ShotId;
    readonly targetFrames: number;
    /** Composed shots need no media handles but keep the field for uniform transition validation. */
    readonly handleFrames: number;
    readonly compositionId: string;
    readonly props: unknown;
    readonly narrationCueId?: string | null;
    readonly digest?: ArtifactDigest | undefined;
  };

export interface MeasuredNarrationCueInput {
  readonly id: string;
  readonly digest?: ArtifactDigest;
  /**
   * Measured audio duration. Never a character-count estimate.
   */
  readonly measuredDuration:
    | { readonly kind: "samples"; readonly samples: number | bigint; readonly sampleRate: number }
    | { readonly kind: "rational_seconds"; readonly num: number | bigint; readonly den: number | bigint }
    | { readonly kind: "seconds"; readonly seconds: number }
    | { readonly kind: "frames"; readonly frames: number };
  /**
   * Shot to align with. If specified, cue begins at the start of that shot
   * plus offsetFrames.
   */
  readonly alignToShotId?: ShotId | null;
  readonly offsetFramesFromShot?: number;
}
export interface BuildTimelineOptions {
  readonly fps: number;
  readonly shots: readonly ShotTimelineInput[];
  /** Default transition between shots when not explicitly specified in transitions array. */
  readonly defaultTransition?: {
    readonly kind: TransitionKind;
    readonly frames: number;
  };
  readonly transitions?: readonly TransitionSpec[];
  readonly narrationCues?: readonly MeasuredNarrationCueInput[];
  readonly ambientBeds?: readonly AmbientBedSpec[];
  readonly soundEffects?: readonly SoundEffectSpec[];
}

export interface TimelineTransitionPlacement {
  readonly fromShotId: ShotId;
  readonly toShotId: ShotId;
  readonly kind: TransitionKind;
  readonly frames: number;
  readonly startFrame: number;
  /** Actual SMPTE offsets. Supply both or neither. Omitted offsets use floor(D/2) and D-floor(D/2). */
  readonly inOffsetFrames?: number | undefined;
  readonly outOffsetFrames?: number | undefined;
}

export interface TimelineShotPlacement {
  readonly renderKind?: "media" | "composed" | undefined;
  readonly shotId: ShotId;
  readonly digest?: ArtifactDigest | undefined;
  readonly compositionId?: string | undefined;
  readonly props?: unknown;
  readonly timelineStartFrame: number;
  readonly timelineEndFrame: number;
  readonly durationInFrames: number;
  /** Media trim points. Composed shots carry 0 and their duration for compatibility with OTIO geometry. */
  readonly inFrame: number;
  readonly outFrame: number;
  readonly incomingDissolveFrames: number;
  readonly outgoingDissolveFrames: number;
  readonly incomingTransitionKind?: TransitionKind | undefined;
  readonly outgoingTransitionKind?: TransitionKind | undefined;
  /** Resolved against this placement's trim: source frames and a definite gain. */
  readonly nativeSpeech?: (NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number }) | undefined;
}

export interface TimelineNarrationPlacement {
  readonly cueId: string;
  readonly digest?: ArtifactDigest | undefined;
  readonly startFrame: number;
  readonly durationInFrames: number;
  readonly endFrame: number;
  readonly sourceStartFrame?: number | undefined;
  readonly volume?: number | undefined;
  /** Music level while this cue speaks. Omit for the bed's ducked level. */
  readonly duckTo?: number | undefined;
}

export interface Timeline {
  readonly fps: number;
  readonly totalFrames: number;
  readonly shots: readonly TimelineShotPlacement[];
  readonly transitions: readonly TimelineTransitionPlacement[];
  readonly narration: readonly TimelineNarrationPlacement[];
  readonly ambientBeds?: readonly AmbientBedSpec[];
  readonly soundEffects?: readonly SoundEffectSpec[];
}

export type TimelineError =
  | {
      readonly kind: "insufficient_handle";
      readonly shotId: ShotId;
      readonly requiredFrames: number;
      readonly actualFrames: number;
      readonly transitionIndex: number;
      readonly side: "incoming" | "outgoing";
      readonly message: string;
    }
  | {
      readonly kind: "invalid_transition";
      readonly transitionIndex: number;
      readonly message: string;
    }
  | {
      readonly kind: "invalid_shot_duration";
      readonly shotId: ShotId;
      readonly durationFrames: number;
    }
  | {
      readonly kind: "invalid_fps";
      readonly fps: number;
    }
  | {
      readonly kind: "empty_shots";
    }
  | {
      readonly kind: "unmatched_narration_cue";
      readonly cueId: string;
      readonly shotId: ShotId;
    }
  | {
      readonly kind: "talk_over";
      readonly conflicts: readonly SpeechConflict[];
    };

export type TimelineResult =
  | { readonly ok: true; readonly timeline: Timeline }
  | { readonly ok: false; readonly error: TimelineError };

/**
 * Pure timeline builder. Computes exact frame placements, validates transition handles,
 * and aligns measured narration cues without any I/O or floating-point second accumulation.
 */
export function buildTimeline(options: BuildTimelineOptions): TimelineResult {
  const { fps, shots } = options;

  if (fps <= 0 || !Number.isFinite(fps)) {
    return { ok: false, error: { kind: "invalid_fps", fps } };
  }

  if (shots.length === 0) {
    return { ok: false, error: { kind: "empty_shots" } };
  }

  for (const shot of shots) {
    if (shot.targetFrames <= 0 || !Number.isInteger(shot.targetFrames)) {
      return {
        ok: false,
        error: { kind: "invalid_shot_duration", shotId: shot.id, durationFrames: shot.targetFrames },
      };
    }
  }

  // Resolve transitions between each pair of adjacent shots
  const transitionCount = shots.length - 1;
  const resolvedTransitions: { kind: TransitionKind; frames: number }[] = [];

  for (let i = 0; i < transitionCount; i++) {
    const fromShot = shots[i]!;
    const toShot = shots[i + 1]!;

    let spec: { kind: TransitionKind; frames: number } | undefined;
    if (options.transitions && options.transitions.length > 0) {
      const explicit = options.transitions.find(
        (t) => t.fromShotId === fromShot.id && t.toShotId === toShot.id,
      );
      if (explicit) {
        spec = { kind: explicit.kind, frames: explicit.frames };
      }
    }

    if (!spec) {
      spec = options.defaultTransition ?? { kind: "cut", frames: 0 };
    }

    if (!Number.isInteger(spec.frames) || (spec.kind === "cut" ? spec.frames !== 0 : spec.frames <= 0)) {
      return {
        ok: false,
        error: { kind: "invalid_transition", transitionIndex: i, message: `Invalid ${spec.kind} duration: ${spec.frames} frames` },
      };
    }

    if (spec.kind !== "cut") {
      const dissolveFrames = spec.frames;

      // Check outgoing shot's handleFrames
      if (fromShot.handleFrames < dissolveFrames) {
        return {
          ok: false,
          error: {
            kind: "insufficient_handle",
            shotId: fromShot.id,
            requiredFrames: dissolveFrames,
            actualFrames: fromShot.handleFrames,
            transitionIndex: i,
            side: "outgoing",
            message: `Shot ${fromShot.id} has only ${fromShot.handleFrames} handle frames, but ${spec.kind} requires ${dissolveFrames} frames`,
          },
        };
      }

      // Check incoming shot's handleFrames
      if (toShot.handleFrames < dissolveFrames) {
        return {
          ok: false,
          error: {
            kind: "insufficient_handle",
            shotId: toShot.id,
            requiredFrames: dissolveFrames,
            actualFrames: toShot.handleFrames,
            transitionIndex: i,
            side: "incoming",
            message: `Shot ${toShot.id} has only ${toShot.handleFrames} handle frames, but ${spec.kind} requires ${dissolveFrames} frames`,
          },
        };
      }
    }

    resolvedTransitions.push(spec);
  }

  // Compute timeline shot placements
  const shotPlacements: TimelineShotPlacement[] = [];
  const transitionPlacements: TimelineTransitionPlacement[] = [];

  let currentStartFrame = 0;

  for (let i = 0; i < shots.length; i++) {
    const shot = shots[i]!;
    const incomingT = i > 0 ? resolvedTransitions[i - 1] : null;
    const outgoingT = i < transitionCount ? resolvedTransitions[i] : null;

    const incomingDissolve = incomingT && incomingT.kind !== "cut" ? incomingT.frames : 0;
    const outgoingDissolve = outgoingT && outgoingT.kind !== "cut" ? outgoingT.frames : 0;

    const durationInFrames = shot.targetFrames;
    const timelineStartFrame = currentStartFrame;
    const timelineEndFrame = timelineStartFrame + durationInFrames;

    if (shot.renderKind === "composed") {
      shotPlacements.push({
        renderKind: "composed",
        shotId: shot.id,
        compositionId: shot.compositionId,
        props: shot.props,
        timelineStartFrame,
        timelineEndFrame,
        durationInFrames,
        inFrame: 0,
        outFrame: durationInFrames,
        incomingDissolveFrames: incomingDissolve,
        outgoingDissolveFrames: outgoingDissolve,
        ...(incomingDissolve && incomingT!.kind !== "dissolve" ? { incomingTransitionKind: incomingT!.kind } : {}),
        ...(outgoingDissolve && outgoingT!.kind !== "dissolve" ? { outgoingTransitionKind: outgoingT!.kind } : {}),
        ...(shot.digest ? { digest: shot.digest } : {}),
      });
    } else {
    // Source candidate trim offsets:
    // When handles exist, the center is the target duration.
    // In-point starts at handleFrames - incomingDissolve.
    // Out-point is inFrame + durationInFrames + outgoingDissolve.
    const inFrame = Math.max(0, shot.handleFrames - incomingDissolve);
    const outFrame = inFrame + durationInFrames + outgoingDissolve;

      let placedNativeSpeech: NativeSpeech & { readonly fromFrame: number; readonly toFrame: number; readonly volume: number } | undefined;
    if (shot.nativeSpeech) {
      const window = resolveNativeSpeechWindow(shot.id, shot.nativeSpeech, inFrame, inFrame + durationInFrames);
      placedNativeSpeech = {
        speakerId: shot.nativeSpeech.speakerId,
        text: shot.nativeSpeech.text,
        ...window,
      };
    }

    shotPlacements.push({
      shotId: shot.id,
      digest: shot.digest,
      timelineStartFrame,
      timelineEndFrame,
      durationInFrames,
      inFrame,
      outFrame,
      incomingDissolveFrames: incomingDissolve,
      outgoingDissolveFrames: outgoingDissolve,
      ...(incomingDissolve && incomingT!.kind !== "dissolve" ? { incomingTransitionKind: incomingT!.kind } : {}),
      ...(outgoingDissolve && outgoingT!.kind !== "dissolve" ? { outgoingTransitionKind: outgoingT!.kind } : {}),
      ...(placedNativeSpeech ? { nativeSpeech: placedNativeSpeech } : {}),
    });
    }

    if (outgoingT) {
      const dissolveOverlap = outgoingT.kind !== "cut" ? outgoingT.frames : 0;
      transitionPlacements.push({
        fromShotId: shot.id,
        toShotId: shots[i + 1]!.id,
        kind: outgoingT.kind,
        frames: outgoingT.frames,
        startFrame: timelineEndFrame - dissolveOverlap,
      });

      // Next shot begins at currentEndFrame minus dissolve overlap
      currentStartFrame = timelineEndFrame - dissolveOverlap;
    }
  }

  const lastPlacement = shotPlacements[shotPlacements.length - 1]!;
  const totalFrames = lastPlacement.timelineEndFrame;

  // Process measured narration cues
  const narrationPlacements: TimelineNarrationPlacement[] = [];
  const shotMap = new Map<ShotId, TimelineShotPlacement>();
  for (const sp of shotPlacements) {
    shotMap.set(sp.shotId, sp);
  }

  if (options.narrationCues) {
    let nextSequentialFrame = 0;

    for (const cue of options.narrationCues) {
      // Exact rational conversion of measured duration to frames
      let durationFrames: number;
      switch (cue.measuredDuration.kind) {
        case "samples":
          durationFrames = audioSamplesToFrames(
            cue.measuredDuration.samples,
            cue.measuredDuration.sampleRate,
            fps,
          );
          break;
        case "rational_seconds":
          durationFrames = rationalSecondsToFrames(
            cue.measuredDuration.num,
            cue.measuredDuration.den,
            fps,
          );
          break;
        case "seconds":
          durationFrames = measuredSecondsToFrames(cue.measuredDuration.seconds, fps);
          break;
        case "frames":
          durationFrames = cue.measuredDuration.frames;
          break;
      }

      let startFrame: number;
      if (cue.alignToShotId) {
        const target = shotMap.get(cue.alignToShotId);
        if (!target) {
          return {
            ok: false,
            error: { kind: "unmatched_narration_cue", cueId: cue.id, shotId: cue.alignToShotId },
          };
        }
        startFrame = target.timelineStartFrame + (cue.offsetFramesFromShot ?? 0);
      } else {
        startFrame = nextSequentialFrame;
      }

      const endFrame = startFrame + durationFrames;
      narrationPlacements.push({
        cueId: cue.id,
        digest: cue.digest,
        startFrame,
        durationInFrames: durationFrames,
        endFrame,
      });

      nextSequentialFrame = endFrame;
    }
  }

  const speechSpans: SpeechSpan[] = narrationPlacements.map((np) => ({
    id: np.cueId,
    speakerId: null,
    source: "cue",
    startFrame: np.startFrame,
    endFrame: np.endFrame,
  }));

  for (const sp of shotPlacements) {
    if (sp.renderKind === "composed" || !sp.nativeSpeech) continue;
      const nativeStart = sp.timelineStartFrame + (sp.nativeSpeech.fromFrame - sp.inFrame);
      const nativeEnd = sp.timelineStartFrame + (sp.nativeSpeech.toFrame - sp.inFrame);
      speechSpans.push({
        id: `shot:${sp.shotId}`,
        speakerId: sp.nativeSpeech.speakerId,
        source: "native",
        startFrame: nativeStart,
        endFrame: nativeEnd,
        text: sp.nativeSpeech.text,
      });
  }

  const conflicts = findSpeechConflicts(speechSpans);
  if (conflicts.length > 0) {
    return {
      ok: false,
      error: {
        kind: "talk_over",
        conflicts,
      },
    };
  }

  return {
    ok: true,
    timeline: {
      fps,
      totalFrames,
      shots: shotPlacements,
      transitions: transitionPlacements,
      narration: narrationPlacements,
      ...(options.ambientBeds ? { ambientBeds: options.ambientBeds } : {}),
      ...(options.soundEffects ? { soundEffects: options.soundEffects } : {}),
    },
  };
}
