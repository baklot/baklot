// Keep validation and the rendered bundle on the same explicit composition catalog.
import "./ColorField.tsx";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { Timeline } from "../timeline.ts";
import type {
  AmbientBedSpec,
  FilmCompositionProps,
  RemotionCaptionSpec,
  RemotionGraphicSpec,
  RemotionMusicSpec,
  RemotionNarrationSpec,
  RemotionShotSpec,
  SoundEffectSpec,
} from "./types.ts";
import { validateComposedShot } from "./compositions.tsx";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Returns absolute path to the registered Remotion Root entrypoint.
 */
export function getRemotionRootPath(): string {
  return path.resolve(__dirname, "Root.tsx");
}

/**
 * Deterministic seed generator. Never uses Math.random().
 */
export function pinSeed(seedPrefix: string, id: string = "0"): string {
  return `${seedPrefix}-seed-${id}`;
}

export interface BuildCompositionPropsOptions {
  readonly timeline: Timeline;
  readonly width: number;
  readonly height: number;
  /** Map from shotId to relative filename in Remotion publicDir. */
  readonly shotMediaMap: Readonly<Record<string, string>>;
  /** Map from cueId to relative filename in Remotion publicDir. */
  readonly narrationMediaMap?: Readonly<Record<string, string>>;
  /** Relative filename in Remotion publicDir for music. */
  readonly musicMediaSrc?: string | null;
  readonly musicVolume?: number | undefined;
  readonly musicDuckedVolume?: number | undefined;
  readonly musicStartFrame?: number | undefined;
  readonly musicDurationInFrames?: number | undefined;
  readonly musicSourceStartFrame?: number | undefined;
  readonly captions?: readonly RemotionCaptionSpec[] | null | undefined;
  readonly ambientBeds?: readonly AmbientBedSpec[] | undefined;
  readonly soundEffects?: readonly SoundEffectSpec[] | undefined;
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  readonly seed?: string | undefined;
  readonly resolveFrames?: number | undefined;
  readonly musicResolveFrames?: number | undefined;
}

/**
 * Builds FilmCompositionProps from a computed Timeline and asset references.
 */
export function buildCompositionProps(
  options: BuildCompositionPropsOptions,
): FilmCompositionProps {
  const { timeline, width, height, shotMediaMap } = options;

  const shots: RemotionShotSpec[] = timeline.shots.map((sp) => {
    const shared = {
      shotId: sp.shotId,
      timelineStartFrame: sp.timelineStartFrame,
      durationInFrames: sp.durationInFrames,
      incomingDissolveFrames: sp.incomingDissolveFrames,
      outgoingDissolveFrames: sp.outgoingDissolveFrames,
      ...(sp.incomingTransitionKind ? { incomingTransitionKind: sp.incomingTransitionKind } : {}),
      ...(sp.outgoingTransitionKind ? { outgoingTransitionKind: sp.outgoingTransitionKind } : {}),
    };
    if (sp.renderKind === "composed") {
      if (!sp.compositionId || sp.props === undefined) {
        throw new Error(`Composed shot '${sp.shotId}' is missing its composition declaration`);
      }
      return {
        ...shared,
        renderKind: "composed" as const,
        compositionId: sp.compositionId,
        props: validateComposedShot(sp.shotId, sp.compositionId, sp.props),
      };
    }
    const mediaSrc = shotMediaMap[sp.shotId];
    if (!mediaSrc) {
      throw new Error(`Missing mediaSrc mapping for shot ${sp.shotId}`);
    }
    return {
      ...shared,
      mediaSrc,
      inFrame: sp.inFrame,
      outFrame: sp.outFrame,
      ...(sp.nativeSpeech ? { nativeSpeech: sp.nativeSpeech } : {}),
    };
  });

  let narration: RemotionNarrationSpec[] | undefined;
  if (timeline.narration.length > 0) {
    narration = [];
    for (const cue of timeline.narration) {
      const audioSrc = options.narrationMediaMap?.[cue.cueId];
      if (!audioSrc) {
        throw new Error(`Missing mediaSrc mapping for narration ${cue.cueId}`);
      }
      narration.push({
        cueId: cue.cueId,
        audioSrc,
        startFrame: cue.startFrame,
        durationInFrames: cue.durationInFrames,
        ...(cue.sourceStartFrame !== undefined ? { sourceStartFrame: cue.sourceStartFrame } : {}),
        ...(cue.volume !== undefined ? { volume: cue.volume } : {}),
        ...(cue.duckTo !== undefined ? { duckTo: cue.duckTo } : {}),
      });
    }
  }

  let music: RemotionMusicSpec | null = null;
  if (options.musicMediaSrc) {
    music = {
      audioSrc: options.musicMediaSrc,
      volume: options.musicVolume ?? 0.3,
      ...(options.musicDuckedVolume !== undefined ? { duckedVolume: options.musicDuckedVolume } : {}),
      startFrame: options.musicStartFrame ?? 0,
      durationInFrames: options.musicDurationInFrames ?? timeline.totalFrames,
      sourceStartFrame: options.musicSourceStartFrame ?? 0,
    };
  }

  return {
    timelineTotalFrames: timeline.totalFrames,
    resolveFrames: options.resolveFrames,
    musicResolveFrames: options.musicResolveFrames,
    fps: timeline.fps,
    width,
    height,
    shots,
    narration,
    music,
    ambientBeds: options.ambientBeds ?? timeline.ambientBeds,
    soundEffects: options.soundEffects ?? timeline.soundEffects,
    captions: options.captions ?? null,
    graphics: options.graphics ?? undefined,
    seed: options.seed ?? pinSeed("backlot", "cut"),
  };
}

/**
 * Whether the composition plays any audio. Mirrors the audio elements in
 * FilmComposition.tsx and AudioLayers.tsx: narration cues, a music bed that is
 * not zero-length, ambient beds, sound effects, and native speech on a shot.
 * Keep the two in step. A cut with audio that is missed here renders muted
 * chunks and loses its mix.
 */
export function compositionHasAudio(props: FilmCompositionProps): boolean {
  const musicPlays = props.music != null && (props.music.durationInFrames ?? props.timelineTotalFrames) !== 0;
  return (
    (props.narration?.length ?? 0) > 0 ||
    musicPlays ||
    (props.ambientBeds?.length ?? 0) > 0 ||
    (props.soundEffects?.length ?? 0) > 0 ||
    // Only a media-backed shot can carry native speech; a composed shot has no
    // source clip to carry it. Narrow rather than widen the union: if a composed
    // shot ever gains its own audio, this must fail to compile and be revisited,
    // because a missed audio source here renders muted chunks and loses the mix.
    props.shots.some((shot) => "nativeSpeech" in shot && Boolean(shot.nativeSpeech))
  );
}
