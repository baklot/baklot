import React from "react";
import { interpolate, useCurrentFrame } from "remotion";
import type { RemotionTelemetryPillSpec } from "./types.ts";

export interface TelemetryPillInterpolation {
  readonly opacity: number;
  readonly translateY: number;
  readonly pulseScale: number;
  readonly pulseOpacity: number;
}

/**
 * Computes deterministic entrance, pulse loop, and exit interpolation.
 */
export function interpolateTelemetryPill(
  relFrame: number,
  durationInFrames: number,
): TelemetryPillInterpolation {
  if (relFrame < 0 || relFrame >= durationInFrames) {
    return {
      opacity: 0,
      translateY: -10,
      pulseScale: 1,
      pulseOpacity: 0,
    };
  }

  const fadeIn = interpolate(relFrame, [0, 12], [0, 1], {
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

  const translateY = interpolate(relFrame, [0, 12], [-10, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  // 30-frame continuous pulse cycle
  const cycle = Math.max(0, relFrame) % 30;
  const pulseScale = interpolate(cycle, [0, 30], [1, 2.1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const pulseOpacity = interpolate(cycle, [0, 10, 30], [0.85, 0.4, 0], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return {
    opacity,
    translateY,
    pulseScale,
    pulseOpacity,
  };
}

export interface TelemetryPillProps {
  readonly spec: RemotionTelemetryPillSpec;
  readonly relFrame?: number | undefined;
}

export const TelemetryPill: React.FC<TelemetryPillProps> = ({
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

  const anim = interpolateTelemetryPill(frame, spec.durationInFrames);

  if (anim.opacity <= 0.001) {
    return null;
  }

  const isConnected = spec.status === "connected";
  const statusColor = isConnected ? "#10b981" : "#f59e0b";
  const position = spec.position ?? "top-left";
  const isRight = position === "top-right";

  return (
    <div
      style={{
        position: "absolute",
        top: 44,
        ...(isRight ? { right: 56 } : { left: 56 }),
        display: "inline-flex",
        alignItems: "center",
        gap: 10,
        padding: "8px 18px",
        borderRadius: 9999,
        backgroundColor: "rgba(10, 16, 32, 0.84)",
        backdropFilter: "blur(16px)",
        WebkitBackdropFilter: "blur(16px)",
        border: "1px solid rgba(255, 255, 255, 0.15)",
        boxShadow: "0 8px 30px rgba(0, 0, 0, 0.45)",
        transform: `translate3d(0, ${anim.translateY}px, 0)`,
        opacity: anim.opacity,
        pointerEvents: "none",
        zIndex: 40,
      }}
    >
      {/* Pulsing Orbital Status Indicator */}
      <div
        style={{
          position: "relative",
          width: 9,
          height: 9,
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <div
          style={{
            position: "absolute",
            width: 9,
            height: 9,
            borderRadius: "50%",
            backgroundColor: statusColor,
            transform: `scale(${anim.pulseScale})`,
            opacity: anim.pulseOpacity,
          }}
        />
        <div
          style={{
            width: 8,
            height: 8,
            borderRadius: "50%",
            backgroundColor: statusColor,
            boxShadow: `0 0 8px ${statusColor}`,
          }}
        />
      </div>

      {/* Satellite Icon SVG */}
      <svg
        width="15"
        height="15"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#94a3b8"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        {/* Central satellite body */}
        <rect x="9" y="9" width="6" height="6" rx="1" stroke="#38bdf8" fill="rgba(56, 189, 248, 0.2)" />
        {/* Left solar array wing */}
        <line x1="9" y1="12" x2="3" y2="12" stroke="#94a3b8" />
        <rect x="2" y="9.5" width="4" height="5" rx="0.5" stroke="#94a3b8" />
        {/* Right solar array wing */}
        <line x1="15" y1="12" x2="21" y2="12" stroke="#94a3b8" />
        <rect x="18" y="9.5" width="4" height="5" rx="0.5" stroke="#94a3b8" />
        {/* Downlink communication signal wave */}
        <path d="M7 19a7 7 0 0 0 10 0" stroke="#06b6d4" strokeWidth="1.4" />
      </svg>

      {/* Pill Text */}
      <span
        style={{
          fontSize: 11,
          fontWeight: 700,
          letterSpacing: "0.14em",
          textTransform: "uppercase",
          color: "#f1f5f9",
          fontFamily: "system-ui, -apple-system, sans-serif",
        }}
      >
        {spec.text}
      </span>

      {/* Optional Latency Indicator */}
      {spec.pingMs !== undefined && (
        <>
          <div
            style={{
              width: 1,
              height: 12,
              backgroundColor: "rgba(255, 255, 255, 0.22)",
            }}
          />
          <span
            style={{
              fontSize: 11,
              fontWeight: 600,
              color: "#38bdf8",
              fontFamily: "system-ui, -apple-system, sans-serif",
              letterSpacing: "0.04em",
            }}
          >
            {spec.pingMs}ms
          </span>
        </>
      )}
    </div>
  );
};
