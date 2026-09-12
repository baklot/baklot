import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { RemotionTechCalloutSpec } from "./types.ts";

export interface CalloutGeometry {
  readonly anchor: { readonly x: number; readonly y: number };
  readonly elbow: { readonly x: number; readonly y: number };
  readonly target: { readonly x: number; readonly y: number };
  readonly card: {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
  };
  readonly pathD: string;
}

export interface CalloutInterpolation {
  readonly opacity: number;
  readonly scale: number;
  readonly translateY: number;
  readonly lineProgress: number;
  readonly anchorPulse: number;
}

/**
 * Computes deterministic screen coordinates for anchor, connecting line,
 * and frosted glass callout pill. Normalizes (0..1) or pixel inputs.
 */
export function computeCalloutGeometry(
  coordinates: { readonly x: number; readonly y: number },
  width: number = 1920,
  height: number = 1080,
): CalloutGeometry {
  const isNormalized = coordinates.x <= 1 && coordinates.y <= 1 && coordinates.x >= 0 && coordinates.y >= 0;
  const anchorX = Math.round(isNormalized ? coordinates.x * width : coordinates.x);
  const anchorY = Math.round(isNormalized ? coordinates.y * height : coordinates.y);

  const cardWidth = 240;
  const cardHeight = 78;
  const margin = 28;

  // Decide whether card extends to the right or left of anchor
  const isRightHalf = anchorX > width / 2;
  const isBottomHalf = anchorY > height / 2;

  const xOffset = isRightHalf ? -100 : 100;
  const yOffset = isBottomHalf ? -50 : 50;

  let idealCardX = isRightHalf ? anchorX + xOffset - cardWidth : anchorX + xOffset;
  let idealCardY = anchorY + yOffset - cardHeight / 2;

  // Clamp within safe viewport bounds
  const cardX = Math.max(margin, Math.min(width - cardWidth - margin, idealCardX));
  const cardY = Math.max(margin, Math.min(height - cardHeight - margin, idealCardY));

  // Connect hairline line to nearest horizontal edge of card
  const targetX = isRightHalf ? cardX + cardWidth : cardX;
  const targetY = Math.round(cardY + cardHeight / 2);

  // Dogleg elbow halfway horizontally
  const elbowX = Math.round((anchorX + targetX) / 2);
  const elbowY = targetY;

  const pathD = `M ${anchorX} ${anchorY} L ${elbowX} ${elbowY} L ${targetX} ${targetY}`;

  return {
    anchor: { x: anchorX, y: anchorY },
    elbow: { x: elbowX, y: elbowY },
    target: { x: targetX, y: targetY },
    card: { x: cardX, y: cardY, width: cardWidth, height: cardHeight },
    pathD,
  };
}

/**
 * Computes deterministic entrance, hold, and exit animation state.
 */
export function interpolateCalloutEntrance(
  relFrame: number,
  durationInFrames: number,
  fps: number = 30,
): CalloutInterpolation {
  const entranceFrames = 15;
  const exitFrames = 12;

  if (relFrame < 0) {
    return {
      opacity: 0,
      scale: 0.85,
      translateY: 15,
      lineProgress: 0,
      anchorPulse: 1,
    };
  }

  // Anchor reticle continuous subtle pulse
  const anchorPulse = 0.85 + 0.15 * Math.sin((Math.max(0, relFrame) / fps) * Math.PI * 2);

  if (relFrame >= durationInFrames) {
    return {
      opacity: 0,
      scale: 0.95,
      translateY: -10,
      lineProgress: 0,
      anchorPulse: 1,
    };
  }

  // Exit transition
  if (relFrame >= durationInFrames - exitFrames) {
    const exitProgress = interpolate(
      relFrame,
      [durationInFrames - exitFrames, durationInFrames],
      [0, 1],
      { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
    );
    return {
      opacity: interpolate(exitProgress, [0, 1], [1, 0]),
      scale: interpolate(exitProgress, [0, 1], [1, 0.95]),
      translateY: interpolate(exitProgress, [0, 1], [0, -10]),
      lineProgress: interpolate(exitProgress, [0, 0.8], [1, 0], {
        extrapolateLeft: "clamp",
        extrapolateRight: "clamp",
      }),
      anchorPulse,
    };
  }

  // Entrance transition
  const springVal = spring({
    frame: relFrame,
    fps,
    config: { damping: 14, stiffness: 120, mass: 0.8 },
  });

  const opacity = interpolate(relFrame, [0, 8], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const scale = interpolate(springVal, [0, 1], [0.85, 1]);
  const translateY = interpolate(springVal, [0, 1], [15, 0]);
  const lineProgress = interpolate(relFrame, [2, entranceFrames], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  return {
    opacity,
    scale,
    translateY,
    lineProgress,
    anchorPulse,
  };
}

function renderTechIcon(icon?: string, title?: string): React.JSX.Element {
  const key = (icon ?? title ?? "").toLowerCase();

  if (key.includes("power") || key.includes("watt") || key.includes("100w") || key.includes("usb")) {
    // Lightning bolt / power icon
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
      </svg>
    );
  }

  if (key.includes("speed") || key.includes("mbps") || key.includes("latency") || key.includes("downlink")) {
    // Gauge / antenna speed icon
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 2v4M4.93 4.93l2.83 2.83M2 12h4M4.93 19.07l2.83-2.83M12 18a6 6 0 1 0 0-12 6 6 0 0 0 0 12z" />
        <line x1="12" y1="12" x2="15" y2="9" />
      </svg>
    );
  }

  if (key.includes("weight") || key.includes("size") || key.includes("dimension") || key.includes("backpack") || key.includes("compact")) {
    // Compact device dimension icon
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <line x1="16" y1="2" x2="16" y2="6" />
        <line x1="8" y1="2" x2="8" y2="6" />
        <line x1="3" y1="10" x2="21" y2="10" />
      </svg>
    );
  }

  if (key.includes("ip67") || key.includes("weather") || key.includes("rugged") || key.includes("temp")) {
    // Shield / environmental protection icon
    return (
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
      </svg>
    );
  }

  // Default phased array signal icon
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#06b6d4" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="2" />
      <path d="M16.24 7.76a6 6 0 0 1 0 8.49M7.76 16.24a6 6 0 0 1 0-8.49" />
      <path d="M19.07 4.93a10 10 0 0 1 0 14.14M4.93 19.07a10 10 0 0 1 0-14.14" />
    </svg>
  );
}

export interface TechCalloutProps {
  readonly spec: RemotionTechCalloutSpec;
  readonly relFrame?: number | undefined;
}

export const TechCallout: React.FC<TechCalloutProps> = ({ spec, relFrame: propRelFrame }) => {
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

  let width = 1920;
  let height = 1080;
  let fps = 30;
  try {
    const cfg = useVideoConfig();
    width = cfg.width;
    height = cfg.height;
    fps = cfg.fps;
  } catch {
    // Fallback for test environments without Remotion context
  }

  const geometry = computeCalloutGeometry(spec.coordinates, width, height);
  const anim = interpolateCalloutEntrance(frame, spec.durationInFrames, fps);

  if (anim.opacity <= 0.001) {
    return null;
  }

  const { anchor, target, card, pathD } = geometry;
  const lineLength = 320;
  const dashOffset = lineLength * (1 - anim.lineProgress);

  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width,
        height,
        pointerEvents: "none",
        overflow: "hidden",
      }}
    >
      {/* SVG Vector Layer: Anchor reticle and connecting hairline */}
      <svg
        width={width}
        height={height}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: "100%",
          height: "100%",
          opacity: anim.opacity,
        }}
      >
        {/* Animated Hairline Vector */}
        <path
          d={pathD}
          fill="none"
          stroke="rgba(6, 182, 212, 0.85)"
          strokeWidth="1.5"
          strokeDasharray={lineLength}
          strokeDashoffset={dashOffset}
        />

        {/* Target junction dot */}
        <circle cx={target.x} cy={target.y} r={3} fill="#06b6d4" />

        {/* Anchor Outer Reticle Ring */}
        <circle
          cx={anchor.x}
          cy={anchor.y}
          r={15}
          fill="none"
          stroke="rgba(255, 255, 255, 0.35)"
          strokeWidth="1"
          strokeDasharray="3 3"
        />

        {/* Anchor Pulsing Inner Ring */}
        <circle
          cx={anchor.x}
          cy={anchor.y}
          r={7 * anim.anchorPulse}
          fill="none"
          stroke="#06b6d4"
          strokeWidth="1.5"
          opacity={0.8}
        />

        {/* Anchor Center Dot */}
        <circle cx={anchor.x} cy={anchor.y} r={3} fill="#06b6d4" />

        {/* Anchor Crosshair Ticks */}
        <line
          x1={anchor.x - 20}
          y1={anchor.y}
          x2={anchor.x - 6}
          y2={anchor.y}
          stroke="rgba(255, 255, 255, 0.7)"
          strokeWidth="1.2"
        />
        <line
          x1={anchor.x + 6}
          y1={anchor.y}
          x2={anchor.x + 20}
          y2={anchor.y}
          stroke="rgba(255, 255, 255, 0.7)"
          strokeWidth="1.2"
        />
        <line
          x1={anchor.x}
          y1={anchor.y - 20}
          x2={anchor.x}
          y2={anchor.y - 6}
          stroke="rgba(255, 255, 255, 0.7)"
          strokeWidth="1.2"
        />
        <line
          x1={anchor.x}
          y1={anchor.y + 6}
          x2={anchor.x}
          y2={anchor.y + 20}
          stroke="rgba(255, 255, 255, 0.7)"
          strokeWidth="1.2"
        />
      </svg>

      {/* Frosted Glass Pill Container */}
      <div
        style={{
          position: "absolute",
          left: card.x,
          top: card.y,
          width: card.width,
          boxSizing: "border-box",
          backgroundColor: "rgba(10, 17, 34, 0.82)",
          backdropFilter: "blur(16px)",
          WebkitBackdropFilter: "blur(16px)",
          border: "1px solid rgba(6, 182, 212, 0.35)",
          borderRadius: 12,
          padding: "10px 16px",
          boxShadow: "0 8px 32px rgba(0, 0, 0, 0.45), inset 0 1px 0 rgba(255, 255, 255, 0.1)",
          transform: `translate3d(0, ${anim.translateY}px, 0) scale(${anim.scale})`,
          opacity: anim.opacity,
          display: "flex",
          flexDirection: "column",
          gap: 2,
        }}
      >
        {/* Header Row: Title & Tech Icon */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              letterSpacing: "0.14em",
              textTransform: "uppercase",
              color: "#94a3b8",
              fontFamily: "system-ui, -apple-system, sans-serif",
            }}
          >
            {spec.title}
          </span>
          {renderTechIcon(spec.icon, spec.title)}
        </div>

        {/* Metric Value */}
        <div
          style={{
            fontSize: 20,
            fontWeight: 800,
            color: "#f8fafc",
            letterSpacing: "-0.02em",
            fontFamily: "system-ui, -apple-system, sans-serif",
            lineHeight: 1.15,
          }}
        >
          {spec.metric}
        </div>

        {/* Subtitle / Unit spec */}
        <div
          style={{
            fontSize: 11,
            fontWeight: 500,
            color: "#38bdf8",
            letterSpacing: "0.04em",
            fontFamily: "system-ui, -apple-system, sans-serif",
          }}
        >
          {spec.subtitle}
        </div>
      </div>
    </div>
  );
};
