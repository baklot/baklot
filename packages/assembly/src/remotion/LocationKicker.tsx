import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import type { RemotionLocationKickerSpec } from "./types.ts";

export interface LocationKickerInterpolation {
  readonly opacity: number;
  readonly translateX: number;
  readonly lineProgress: number;
}

/**
 * Computes deterministic entrance and exit interpolation for the location kicker.
 */
export function interpolateLocationKicker(
  relFrame: number,
  durationInFrames: number,
): LocationKickerInterpolation {
  if (relFrame < 0 || relFrame >= durationInFrames) {
    return {
      opacity: 0,
      translateX: -20,
      lineProgress: 0,
    };
  }

  const fadeIn = interpolate(relFrame, [0, 14], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const fadeOut = interpolate(
    relFrame,
    [Math.max(0, durationInFrames - 12), durationInFrames],
    [1, 0],
    {
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    },
  );
  const opacity = Math.min(fadeIn, fadeOut);

  const translateX = interpolate(relFrame, [0, 14], [-20, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const lineProgress = interpolate(relFrame, [2, 16], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return {
    opacity,
    translateX,
    lineProgress,
  };
}

export interface LocationKickerProps {
  readonly spec: RemotionLocationKickerSpec;
  readonly relFrame?: number | undefined;
}

export const LocationKicker: React.FC<LocationKickerProps> = ({
  spec,
  relFrame: propRelFrame,
}) => {
  let frame = 0;
  if (propRelFrame !== undefined) {
    frame = propRelFrame;
  } else {
    try {
      frame = useCurrentFrame();
    } catch {
      frame = 0;
    }
  }

  const anim = interpolateLocationKicker(frame, spec.durationInFrames);

  if (anim.opacity <= 0.001) {
    return null;
  }

  return (
    <div
      style={{
        position: "absolute",
        bottom: 60,
        left: 64,
        display: "flex",
        alignItems: "center",
        gap: 14,
        transform: `translate3d(${anim.translateX}px, 0, 0)`,
        opacity: anim.opacity,
        pointerEvents: "none",
        zIndex: 30,
      }}
    >
      {/* Accent Hairline Bar */}
      <div
        style={{
          width: 3,
          height: 38,
          backgroundColor: "#06b6d4",
          borderRadius: 2,
          transform: `scaleY(${anim.lineProgress})`,
          transformOrigin: "bottom",
          boxShadow: "0 0 12px rgba(6, 182, 212, 0.7)",
        }}
      />

      {/* Two-line Location Typography */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 2,
        }}
      >
        <div
          style={{
            fontSize: 14,
            fontWeight: 800,
            letterSpacing: "0.2em",
            textTransform: "uppercase",
            color: "#ffffff",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textShadow: "0 2px 12px rgba(0, 0, 0, 0.85)",
          }}
        >
          {spec.locationName}
        </div>
        <div
          style={{
            fontSize: 11,
            fontWeight: 600,
            letterSpacing: "0.14em",
            textTransform: "uppercase",
            color: "#94a3b8",
            fontFamily: "system-ui, -apple-system, sans-serif",
            textShadow: "0 2px 8px rgba(0, 0, 0, 0.85)",
          }}
        >
          {spec.coordinatesText}
        </div>
      </div>
    </div>
  );
};
