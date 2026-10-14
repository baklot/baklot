import React from "react";
import { AbsoluteFill, OffthreadVideo, Img, staticFile, useCurrentFrame } from "remotion";

export interface CameraKeyframe {
  readonly frame: number;
  readonly camX: number;
  readonly camY: number;
  readonly rotX: number;
  readonly rotY: number;
  readonly scale: number;
  readonly motionBlurX?: number;
  readonly motionBlurY?: number;
}

export interface LiftedElement {
  readonly id: string;
  readonly imageSrc: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly startFrame: number;
  readonly peakFrame: number;
  readonly holdFrame?: number;
  readonly endFrame: number;
  readonly maxScale?: number;
  readonly maxLiftY?: number;
  readonly borderRadius?: number;
}
export const MAX_AERIAL_MAGNIFICATION = 1.2;
export const MAX_AERIAL_CAMERA_SCALE = 3.76;

export interface FlyoverUIProps {
  readonly videoSrc: string;
  readonly durationInFrames: number;
  readonly cameraTrack: readonly CameraKeyframe[];
  readonly liftedElements?: readonly LiftedElement[];
  readonly perspective?: number;
  readonly backgroundColor?: string;
}

export const FlyoverUI: React.FC<FlyoverUIProps> = ({
  videoSrc,
  durationInFrames,
  cameraTrack,
  liftedElements = [],
  perspective = 2200,
  backgroundColor = "#f1f2ee",
}) => {
  const frame = useCurrentFrame();
  const track = cameraTrack[Math.min(frame, cameraTrack.length - 1)] || {
    frame,
    camX: 720,
    camY: 450,
    rotX: 6.5,
    rotY: -2.0,
    scale: 2.0,
  };

  const resolvedSrc =
    videoSrc.startsWith("http") || videoSrc.startsWith("/") || videoSrc.startsWith("data:")
      ? videoSrc
      : staticFile(videoSrc);

  const blurX = Math.max(0, Math.min(12, track.motionBlurX ?? 0));
  const blurY = Math.max(0, Math.min(12, track.motionBlurY ?? 0));
  const hasMotionBlur = blurX > 0.1 || blurY > 0.1;
  const filterId = `flyover-motion-blur-${frame}`;

  return (
    <AbsoluteFill
      style={{
        backgroundColor,
        overflow: "hidden",
        width: 1280,
        height: 720,
      }}
    >
      {/* SVG Motion Blur Filter Definition */}
      {hasMotionBlur && (
        <svg
          style={{ position: "absolute", width: 0, height: 0, pointerEvents: "none" }}
          aria-hidden="true"
        >
          <filter id={filterId}>
            <feGaussianBlur stdDeviation={`${blurX.toFixed(2)} ${blurY.toFixed(2)}`} />
          </filter>
        </svg>
      )}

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
            boxShadow: "0 24px 60px -15px rgba(35, 50, 42, 0.16), 0 10px 24px -8px rgba(35, 50, 42, 0.08)",
            borderRadius: 12,
            overflow: "hidden",
            position: "relative",
            filter: hasMotionBlur ? `url(#${filterId})` : "none",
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

          {/* Lifted Elements during interactions */}
          {liftedElements.map((el) => {
            if (frame < el.startFrame || frame > el.endFrame) {
              return null;
            }

            const peak = el.peakFrame;
            const hold = el.holdFrame ?? peak + 4;
            let t = 0;
            if (frame <= peak) {
              const alpha = Math.max(0, Math.min(1, (frame - el.startFrame) / Math.max(1, peak - el.startFrame)));
              t = alpha * alpha * (3 - 2 * alpha);
            } else if (frame <= hold) {
              t = 1;
            } else {
              const alpha = Math.max(0, Math.min(1, (frame - hold) / Math.max(1, el.endFrame - hold)));
              t = 1 - alpha * alpha * (3 - 2 * alpha);
            }

            if (t <= 0.001) return null;

            const maxScale = el.maxScale ?? 1.03;
            const maxLiftY = el.maxLiftY ?? -4;
            const currentScale = 1 + (maxScale - 1) * t;
            const currentLiftY = maxLiftY * t;
            const shadowY = 12 * t;
            const shadowBlur = 24 * t;
            const shadowOpacity = 0.14 * t;

            const resolvedImgSrc =
              el.imageSrc.startsWith("http") || el.imageSrc.startsWith("/") || el.imageSrc.startsWith("data:")
                ? el.imageSrc
                : staticFile(el.imageSrc);

            return (
              <div
                key={el.id}
                style={{
                  position: "absolute",
                  left: el.x,
                  top: el.y,
                  width: el.width,
                  height: el.height,
                  transform: `translateY(${currentLiftY}px) scale(${currentScale})`,
                  transformOrigin: "50% 50%",
                  boxShadow: `0 ${shadowY}px ${shadowBlur}px -4px rgba(35, 50, 42, ${shadowOpacity}), 0 ${shadowY * 0.5}px ${shadowBlur * 0.5}px -2px rgba(35, 50, 42, ${shadowOpacity * 0.6})`,
                  borderRadius: el.borderRadius ?? 8,
                  overflow: "hidden",
                  zIndex: 200,
                  pointerEvents: "none",
                  opacity: t > 0.02 ? 1 : 0,
                }}
              >
                <Img
                  src={resolvedImgSrc}
                  style={{
                    width: "100%",
                    height: "100%",
                    objectFit: "cover",
                    display: "block",
                  }}
                />
              </div>
            );
          })}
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
