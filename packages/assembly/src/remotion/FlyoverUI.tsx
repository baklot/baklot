import React from "react";
import { AbsoluteFill, OffthreadVideo, staticFile, useCurrentFrame } from "remotion";

export interface CameraKeyframe {
  readonly frame: number;
  readonly camX: number;
  readonly camY: number;
  readonly rotX: number;
  readonly rotY: number;
  readonly scale: number;
}

export interface FlyoverUIProps {
  readonly videoSrc: string;
  readonly durationInFrames: number;
  readonly cameraTrack: readonly CameraKeyframe[];
  readonly perspective?: number;
  readonly backgroundColor?: string;
}

export const FlyoverUI: React.FC<FlyoverUIProps> = ({
  videoSrc,
  durationInFrames,
  cameraTrack,
  perspective = 2200,
  backgroundColor = "#f1f2ee",
}) => {
  const frame = useCurrentFrame();
  const track = cameraTrack[Math.min(frame, cameraTrack.length - 1)] || {
    frame,
    camX: 720,
    camY: 450,
    rotX: 13.5,
    rotY: -2.8,
    scale: 1.74,
  };

  const resolvedSrc =
    videoSrc.startsWith("http") || videoSrc.startsWith("/") || videoSrc.startsWith("data:")
      ? videoSrc
      : staticFile(videoSrc);

  return (
    <AbsoluteFill
      style={{
        backgroundColor,
        overflow: "hidden",
        width: 1280,
        height: 720,
      }}
    >
      {/* 3D Perspective Stage */}
      <div
        style={{
          position: "absolute",
          width: 1280,
          height: 720,
          perspective: `${perspective}px`,
          perspectiveOrigin: "50% 50%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor,
        }}
      >
        {/* 3D Tilted Plane */}
        <div
          style={{
            width: 1440,
            height: 900,
            flexShrink: 0,
            transformStyle: "preserve-3d",
            transform: `
              translate3d(${-(track.camX - 720) * track.scale}px, ${-(track.camY - 450) * track.scale}px, 0px)
              rotateX(${track.rotX}deg)
              rotateY(${track.rotY}deg)
              scale(${track.scale})
            `,
            transformOrigin: "50% 50%",
            boxShadow: "0 35px 80px rgba(10, 20, 14, 0.35)",
          }}
        >
          <OffthreadVideo
            src={resolvedSrc}
            startFrom={0}
            endAt={durationInFrames}
            style={{
              width: "100%",
              height: "100%",
              objectFit: "cover",
              display: "block",
            }}
          />
        </div>
      </div>

      {/* Screen-Space Prototype Badge */}
      <div
        style={{
          position: "absolute",
          bottom: 20,
          right: 24,
          background: "#f1f2ee",
          color: "#28372e",
          fontFamily: "Barlow, system-ui, sans-serif",
          fontSize: 13,
          fontWeight: 600,
          letterSpacing: "0.06em",
          textTransform: "uppercase",
          padding: "6px 12px",
          borderRadius: 4,
          border: "1px solid #dfe3d9",
          boxShadow: "0 2px 8px rgba(0, 0, 0, 0.08)",
          pointerEvents: "none",
          zIndex: 1000,
        }}
      >
        Prototype · design study
      </div>
    </AbsoluteFill>
  );
};
