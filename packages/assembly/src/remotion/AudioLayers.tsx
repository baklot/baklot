import React from "react";
import { Audio, Sequence, interpolate, staticFile, useCurrentFrame } from "remotion";
import { computeCadence } from "./cadence.ts";
import type {
  AmbientBedSpec,
  RemotionMusicSpec,
  RemotionNarrationSpec,
  RemotionShotSpec,
  SoundEffectSpec,
} from "./types.ts";

export interface AudioLayersProps {
  readonly music?: RemotionMusicSpec | null | undefined;
  readonly narration?: readonly RemotionNarrationSpec[] | undefined;
  readonly shots?: readonly RemotionShotSpec[] | undefined;
  readonly ambientBeds?: readonly AmbientBedSpec[] | undefined;
  readonly soundEffects?: readonly SoundEffectSpec[] | undefined;
  /** Total timeline length, required for the mix to resolve at its tail. */
  readonly timelineTotalFrames?: number | undefined;
  /**
   * Frames over which the bed settles out. Set to 0 when the score COMPOSES its
   * own ending: fading a piece that already resolves flattens the final chord and
   * turns a real cadence back into the fade it was written to avoid.
   */
  readonly resolveFrames?: number | undefined;
}

export const DEFAULT_MUSIC_VOLUME = 0.35;
export const DEFAULT_DUCKED_VOLUME = 0.12;
export const DEFAULT_ATTACK_FRAMES = 15;
export const DEFAULT_RELEASE_FRAMES = 25;

/** Anything the bed ducks under: a narration cue or a shot's own dialogue window. */
interface DuckSpan {
  readonly startFrame: number;
  readonly durationInFrames?: number | undefined;
  readonly endFrame?: number | undefined;
  readonly duckTo?: number | undefined;
}

/**
 * Compute the ducked music volume at a specific frame based on narration cues.
 *
 * Uses Remotion interpolate to ensure smooth attack (volume dips before speech)
 * and smooth release (volume restores after speech), preventing pop and click artifacts
 * from instant step volume changes. A cue that carries its own `duckTo` ducks the
 * bed to that level instead, so a whisper can sit over a deeper dip than a
 * bellow without moving every other line.
 */
export function computeDuckedVolume(
  frame: number,
  narration?: readonly DuckSpan[] | undefined,
  baseVolume: number = DEFAULT_MUSIC_VOLUME,
  duckedVolume: number = DEFAULT_DUCKED_VOLUME,
  attackFrames: number = DEFAULT_ATTACK_FRAMES,
  releaseFrames: number = DEFAULT_RELEASE_FRAMES,
  nativeSpeech?: readonly DuckSpan[] | undefined,
): number {
  if (baseVolume <= 0) {
    return 0;
  }

  const allCues = [...(narration ?? []), ...(nativeSpeech ?? [])];
  if (allCues.length === 0) {
    return baseVolume;
  }

  const effectiveDucked = Math.min(duckedVolume, baseVolume);
  const attack = Math.max(1, attackFrames);
  const release = Math.max(1, releaseFrames);

  let minVol = baseVolume;

  for (const cue of allCues) {
    const duration =
      "durationInFrames" in cue && cue.durationInFrames !== undefined
        ? cue.durationInFrames
        : "endFrame" in cue && cue.endFrame !== undefined
        ? cue.endFrame - cue.startFrame
        : 0;
    if (duration <= 0) {
      continue;
    }

    const attackStart = cue.startFrame - attack;
    const attackEnd = cue.startFrame;
    const releaseStart = cue.startFrame + duration;
    const releaseEnd = releaseStart + release;

    const cueDucked = Math.min(cue.duckTo ?? effectiveDucked, baseVolume);
    const cueVol = interpolate(
      frame,
      [attackStart, attackEnd, releaseStart, releaseEnd],
      [baseVolume, cueDucked, cueDucked, baseVolume],
      {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      },
    );

    if (cueVol < minVol) {
      minVol = cueVol;
    }
  }

  return minVol;
}

/**
 * Compute ambient bed volume at a sequence-local frame, applying fade-in and fade-out curves.
 */
export function computeAmbientVolume(
  frame: number,
  bed: AmbientBedSpec,
): number {
  const targetVolume = bed.volume ?? 1;
  if (targetVolume <= 0) {
    return 0;
  }

  const fadeInFrames = bed.fadeInFrames ?? 0;
  const fadeOutFrames = bed.fadeOutFrames ?? 0;
  const duration = bed.durationInFrames;

  let fadeIn = targetVolume;
  if (fadeInFrames > 0) {
    fadeIn = interpolate(frame, [0, fadeInFrames], [0, targetVolume], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
  }

  let fadeOut = targetVolume;
  if (fadeOutFrames > 0 && duration > 0) {
    const fadeStart = Math.max(0, duration - fadeOutFrames);
    fadeOut = interpolate(frame, [fadeStart, duration], [targetVolume, 0], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
  }

  return Math.min(fadeIn, fadeOut);
}

/** Bed fades are timed from the bed's placement, not a trimmed audio callback. */
export function bedLocalFrame(globalFrame: number, bedStartFrame: number): number {
  return globalFrame - bedStartFrame;
}

/** Music ducking and cadence stay on the composition clock. */
export function musicEnvelopeFrame(globalFrame: number): number {
  return globalFrame;
}

/**
 * Multi-track sound design layer for Remotion composition.
 * Renders ducked music, ambient environmental beds, and exact-frame sound effects.
 */
export const AudioLayers: React.FC<AudioLayersProps> = (props) => {
  const globalFrame = useCurrentFrame();
  const nativeSpeechCues = React.useMemo(() => {
    if (!props.shots) return undefined;
    const list: { startFrame: number; durationInFrames: number }[] = [];
    for (const s of props.shots) {
      if (s.renderKind === "composed" || !s.nativeSpeech) continue;
        const start = s.timelineStartFrame + (s.nativeSpeech.fromFrame - s.inFrame);
        const end = s.timelineStartFrame + (s.nativeSpeech.toFrame - s.inFrame);
        if (end > start) {
          list.push({ startFrame: start, durationInFrames: end - start });
      }
    }
    return list;
  }, [props.shots]);

  const musicStart = props.music?.startFrame ?? 0;
  const musicDuration = props.music?.durationInFrames ?? props.timelineTotalFrames;
  const envelopeFrame = musicEnvelopeFrame(globalFrame);

  // Each audio element here is mirrored by compositionHasAudio in remotion/project.ts. Keep them in step.
  return (
    <>
      {/* 1. Dynamic ducked music layer. The window cuts; it does not invent fades. */}
      {props.music && musicDuration !== 0 && (
        <Sequence
          from={musicStart}
          {...(musicDuration !== undefined ? { durationInFrames: musicDuration } : {})}
          name="Music"
        >
          <Audio
            src={staticFile(props.music.audioSrc)}
            startFrom={props.music.sourceStartFrame ?? 0}
            volume={() =>
              computeDuckedVolume(
                envelopeFrame,
                props.narration,
                props.music?.volume ?? DEFAULT_MUSIC_VOLUME,
                props.music?.duckedVolume ?? DEFAULT_DUCKED_VOLUME,
                DEFAULT_ATTACK_FRAMES,
                DEFAULT_RELEASE_FRAMES,
                nativeSpeechCues,
              ) *
              (props.timelineTotalFrames && props.resolveFrames !== 0
                ? computeCadence(envelopeFrame, props.timelineTotalFrames, props.resolveFrames)
                : 1)
            }
          />
        </Sequence>
      )}

      {/* 2. Ambient environmental beds with fade curves */}
      {props.ambientBeds?.map((bed) => (
        <Sequence
          key={`ambient-${bed.id}`}
          from={bed.startFrame}
          durationInFrames={bed.durationInFrames}
          name={`Ambient-${bed.id}`}
        >
          <Audio
            src={staticFile(bed.audioSrc)}
            startFrom={bed.sourceStartFrame ?? 0}
            volume={() => computeAmbientVolume(bedLocalFrame(globalFrame, bed.startFrame), bed)}
          />
        </Sequence>
      ))}

      {/* 3. Sound effects triggered at exact frame boundaries */}
      {props.soundEffects?.map((sfx) => (
        <Sequence
          key={`sfx-${sfx.id}`}
          from={sfx.triggerFrame}
          {...(sfx.durationInFrames ? { durationInFrames: sfx.durationInFrames } : {})}
          name={`SFX-${sfx.id}`}
        >
          <Audio
            src={staticFile(sfx.audioSrc)}
            startFrom={sfx.sourceStartFrame ?? 0}
            volume={sfx.volume ?? 1}
          />
        </Sequence>
      ))}
    </>
  );
};
