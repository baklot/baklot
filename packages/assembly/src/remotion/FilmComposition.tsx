import React from "react";
import {
  AbsoluteFill,
  Audio,
  OffthreadVideo,
  Sequence,
  interpolate,
  random,
  staticFile,
  useCurrentFrame,
} from "remotion";
import { GraphicsLayer } from "./GraphicsLayer.tsx";
import { computeResolveCover } from "./cadence.ts";
import type { FilmCompositionProps, RemotionShotSpec } from "./types.ts";
import { AudioLayers } from "./AudioLayers.tsx";
import { getComposedShotComposition } from "./compositions.tsx";

/**
 * Individual shot renderer handling trim points (inFrame, outFrame)
 * and transition opacity (incoming and outgoing dissolves).
 */
const ShotItem: React.FC<{
  readonly shot: RemotionShotSpec;
}> = ({ shot }) => {
  const frame = useCurrentFrame();

  // Handle incoming dissolve: fade in from opacity 0 to 1 over incomingDissolveFrames
  let fadeIn = 1;
  if (shot.incomingDissolveFrames > 0) {
    fadeIn = interpolate(frame, [0, shot.incomingDissolveFrames], [0, 1], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
  }

  // Handle outgoing dissolve: fade out from opacity 1 to 0 over outgoingDissolveFrames
  let fadeOut = 1;
  if (shot.outgoingDissolveFrames > 0) {
    const fadeStart = shot.durationInFrames - shot.outgoingDissolveFrames;
    fadeOut = interpolate(frame, [fadeStart, shot.durationInFrames], [1, 0], {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    });
  }

  const opacity = Math.min(fadeIn, fadeOut);

  if (shot.renderKind === "composed") {
    const definition = getComposedShotComposition(shot.compositionId);
    if (!definition) {
      throw new Error(`Composed shot '${shot.shotId}' names unknown composition '${shot.compositionId}'`);
    }
    const Component = definition.component as React.ComponentType<typeof shot.props>;
    return (
      <AbsoluteFill style={{ opacity }}>
        <Component {...shot.props} />
      </AbsoluteFill>
    );
  }

  if (!shot.nativeSpeech) {
    return (
      <AbsoluteFill style={{ opacity }}>
        <OffthreadVideo
          src={staticFile(shot.mediaSrc)}
          startFrom={shot.inFrame}
          endAt={shot.outFrame}
          muted
          volume={0}
        />
      </AbsoluteFill>
    );
  }

  const { fromFrame, toFrame, volume = 1 } = shot.nativeSpeech;
  const speechStart = fromFrame - shot.inFrame;
  const speechEnd = toFrame - shot.inFrame;
  const duration = speechEnd - speechStart;
  const fade = Math.min(3, Math.max(1, Math.floor(duration / 2)));

  return (
    <AbsoluteFill style={{ opacity }}>
      <OffthreadVideo
        src={staticFile(shot.mediaSrc)}
        startFrom={shot.inFrame}
        endAt={shot.outFrame}
        volume={(f) => {
          if (f < speechStart || f >= speechEnd) return 0;
          if (f < speechStart + fade) {
            return interpolate(f, [speechStart, speechStart + fade], [0, volume], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
          }
          if (f > speechEnd - fade) {
            return interpolate(f, [speechEnd - fade, speechEnd], [volume, 0], {
              extrapolateLeft: "clamp",
              extrapolateRight: "clamp",
            });
          }
          return volume;
        }}
      />
    </AbsoluteFill>
  );
};

/**
 * OmniOpera Film Composition.
 * Pure, deterministic Remotion composition with pinned random seeds and no wall-clock dependencies.
 */
export const FilmComposition: React.FC<FilmCompositionProps> = (props) => {
  // Pinned random seed for cross-thread rendering consistency. Never use Math.random().
  const seed = props.seed || "backlot-pinned-seed-0";
  const _deterministicRandomValue = random(seed);

  return (
    <AbsoluteFill style={{ backgroundColor: "black" }}>
      {/* Later entries paint above earlier ones. Track order is this array order. */}
      {props.shots.map((shot) => (
        <Sequence
          key={`shot-${shot.shotId}`}
          from={shot.timelineStartFrame}
          durationInFrames={shot.durationInFrames}
          name={`Shot-${shot.shotId}`}
        >
          <ShotItem shot={shot} />
        </Sequence>
      ))}

      {/* Every audio element below is mirrored by compositionHasAudio in remotion/project.ts. Keep them in step. */}
      {/* 2. Narration Audio Layer */}
      {props.narration?.map((cue) => (
        <Sequence
          key={`narration-${cue.cueId}`}
          from={cue.startFrame}
          durationInFrames={cue.durationInFrames}
          name={`Narration-${cue.cueId}`}
        >
          <Audio
            src={staticFile(cue.audioSrc)}
            startFrom={cue.sourceStartFrame ?? 0}
            volume={cue.volume ?? 1}
          />
        </Sequence>
      ))}

      {/* 3. Multi-track Audio Layers (ducked music, ambient beds, sound effects) */}
      <AudioLayers
        music={props.music}
        narration={props.narration}
        shots={props.shots}
        ambientBeds={props.ambientBeds}
        soundEffects={props.soundEffects}
        timelineTotalFrames={props.timelineTotalFrames}
        resolveFrames={props.musicResolveFrames ?? props.resolveFrames}
      />

      {/* 4. Captions Layer */}
      {props.captions?.map((cap, index) => (
        <Sequence
          key={`caption-${index}`}
          from={cap.startFrame}
          durationInFrames={Math.max(1, cap.endFrame - cap.startFrame)}
          name={`Caption-${index}`}
        >
          <AbsoluteFill
            style={{
              justifyContent: "flex-end",
              alignItems: "center",
              paddingBottom: Math.round(props.height * 0.08),
            }}
          >
            <div
              style={{
                backgroundColor: "rgba(0, 0, 0, 0.75)",
                color: "white",
                padding: "8px 20px",
                borderRadius: 6,
                fontSize: Math.max(16, Math.round(props.height * 0.035)),
                fontFamily: "sans-serif",
                textAlign: "center",
                maxWidth: "80%",
              }}
            >
              {cap.text}
            </div>
          </AbsoluteFill>
        </Sequence>
      ))}

      {/* 5. Motion Graphics Layer */}
      <GraphicsLayer graphics={props.graphics} />

      {/* 6. Cadence: picture resolves on the same curve as the mix, so the film
          settles out instead of stopping. Sits above everything, including the
          graphics, so nothing is left burning on the final frame. */}
      <AbsoluteFill
        style={{
          backgroundColor: "black",
          opacity: computeResolveCover(
            useCurrentFrame(),
            props.timelineTotalFrames,
            props.resolveFrames,
          ),
          pointerEvents: "none",
          zIndex: 100,
        }}
      />
    </AbsoluteFill>
  );
};
