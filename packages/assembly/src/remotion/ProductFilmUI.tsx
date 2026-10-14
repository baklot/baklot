/**
 * Ported from display-dev/product-film (https://github.com/display-dev/product-film)
 * Licensed under the MIT License:
 * Copyright (c) 2024 display-dev
 */

import React from "react";
import { AbsoluteFill, OffthreadVideo, staticFile, useCurrentFrame } from "remotion";
import type { CameraKeyframe } from "../productfilm/types.ts";

export interface ProductFilmUIProps {
  readonly videoSrc: string;
  readonly durationInFrames: number;
  readonly cameraTrack: readonly CameraKeyframe[];
  readonly perspective?: number;
  readonly backgroundColor?: string;
  readonly badgeText?: string;
}

export const ProductFilmUI: React.FC<ProductFilmUIProps> = ({
  videoSrc,
  durationInFrames,
  cameraTrack,
  perspective = 2200,
  backgroundColor = "#f1f2ee",
  badgeText = "Prototype · design study",
}) => {
  const frame = useCurrentFrame();
  const track = cameraTrack[Math.min(frame, cameraTrack.length - 1)] || {
    frame,
    camX: 720,
    camY: 450,
    rotX: 5.0,
    rotY: -2.0,
    scale: 1.0,
  };

  const resolvedSrc =
    videoSrc.startsWith("http") || videoSrc.startsWith("/") || videoSrc.startsWith("data:")
      ? videoSrc
      : staticFile(videoSrc);

  const blurX = Math.max(0, Math.min(8, track.motionBlurX ?? 0));
  const blurY = Math.max(0, Math.min(8, track.motionBlurY ?? 0));
  const hasMotionBlur = blurX > 0.1 || blurY > 0.1;
  const filterId = `pf-motion-blur-${frame}`;

  return (
    <AbsoluteFill
      style={{
        backgroundColor,
        overflow: "hidden",
        width: 1280,
        height: 720,
      }}
    >
      {hasMotionBlur && (
        <svg style={{ position: "absolute", width: 0, height: 0, pointerEvents: "none" }} aria-hidden="true">
          <filter id={filterId}>
            <feGaussianBlur stdDeviation={`${blurX.toFixed(2)} ${blurY.toFixed(2)}`} />
          </filter>
        </svg>
      )}

      {/* 3D Perspective World */}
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
        {/* UI Stage Plane */}
        <div
          style={{
            width: 1440,
            height: 900,
            flexShrink: 0,
            transformStyle: "preserve-3d",
            transformOrigin: "50% 50%",
            transform: `
              translate3d(${-(track.camX - 720) * track.scale}px, ${-(track.camY - 450) * track.scale}px, 0px)
              rotateX(${track.rotX}deg)
              rotateY(${track.rotY}deg)
              scale(${track.scale})
            `,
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
        </div>
      </div>

      {/* Screen-space Prototype badge */}
      {badgeText && (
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
          {badgeText}
        </div>
      )}
    </AbsoluteFill>
  );
};
