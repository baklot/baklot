import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  BrandColors,
  BrandKit,
  canUseRemotionHooks,
  type BrandColorHex,
} from "./BrandKit.ts";

export type StatChipPosition = "top-left" | "top-right" | "bottom-left" | "bottom-right";

export interface StatChipSpec {
  /** The primary numeric or key metric value, e.g. "2.4" or "185" */
  readonly value: string | number;
  /** Measurement unit, e.g. "LBS" or "MBPS" */
  readonly unit: string;
  /** Metric description, e.g. "TOTAL LAMP WEIGHT" */
  readonly label: string;
  /** Optional secondary detail, e.g. "INTEGRATED LENS" */
  readonly detail?: string | undefined;
  /** Safe-area corner position. Defaults to "top-left" */
  readonly position?: StatChipPosition | undefined;
  /** Duration in timeline frames */
  readonly durationInFrames: number;
  /** Start frame on master composition if scheduled */
  readonly startFrame?: number | undefined;
}

export interface StatChipInterpolation {
  readonly opacity: number;
  readonly slideOffset: number;
  readonly wipeProgress: number;
  readonly metricScale: number;
}

/**
 * Computes deterministic entrance and exit spring interpolation for StatChip.
 * Uses a mask-driven reveal and directional spring slide.
 */
export function interpolateStatChip(
  relFrame: number,
  durationInFrames: number,
  fps: number = 30,
): StatChipInterpolation {
  if (relFrame < 0 || relFrame >= durationInFrames) {
    return {
      opacity: 0,
      slideOffset: -20,
      wipeProgress: 0,
      metricScale: 0.92,
    };
  }

  const exitFrames = 12;
  const isExiting = relFrame >= durationInFrames - exitFrames;
  const exitProgress = isExiting
    ? interpolate(
        relFrame,
        [durationInFrames - exitFrames, durationInFrames],
        [0, 1],
        { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
      )
    : 0;
  const exitMultiplier = 1 - exitProgress;

  const entranceOpacity = interpolate(relFrame, [0, 4], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const springVal = spring({
    frame: relFrame,
    fps,
    config: { damping: 15, stiffness: 130, mass: 0.85 },
  });
  const slideOffset = interpolate(springVal, [0, 1], [-20, 0]);

  const wipeProgress = interpolate(relFrame, [0, 14], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const metricScale = interpolate(springVal, [0, 1], [0.92, 1.0]);

  return {
    opacity: entranceOpacity * exitMultiplier,
    slideOffset: slideOffset + (isExiting ? -exitProgress * 12 : 0),
    wipeProgress: wipeProgress * exitMultiplier,
    metricScale: metricScale * (isExiting ? exitMultiplier : 1),
  };
}

export interface StatChipProps {
  readonly spec?: StatChipSpec | undefined;
  readonly value?: string | number | undefined;
  readonly unit?: string | undefined;
  readonly label?: string | undefined;
  readonly detail?: string | undefined;
  readonly position?: StatChipPosition | undefined;
  readonly durationInFrames?: number | undefined;
  readonly relFrame?: number | undefined;
  readonly fps?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/**
 * Editorial StatChip: States one verified fact with its unit.
 *
 * Clean broadcast layout:
 * - Field (#12263A) card
 * - Paper (#F2F5F8) prominent numeral and descriptor
 * - Accent (#3F8A8A) unit label and vertical anchor rule
 * - Anchored cleanly to declared safe-area margin
 */
export const StatChip: React.FC<StatChipProps> = ({
  spec,
  value: propValue,
  unit: propUnit,
  label: propLabel,
  detail: propDetail,
  position: propPosition,
  durationInFrames: propDuration,
  relFrame: propRelFrame,
  fps: propFps,
  width: propWidth,
  height: propHeight,
}) => {
  let frame = propRelFrame ?? 0;
  let videoFps = propFps ?? 30;
  let videoWidth = propWidth ?? 1280;
  let videoHeight = propHeight ?? 720;

  if (canUseRemotionHooks()) {
    if (propRelFrame === undefined) {
      try {
        frame = useCurrentFrame();
      } catch {
        frame = 0;
      }
    }
    try {
      const cfg = useVideoConfig();
      if (propFps === undefined) videoFps = cfg.fps;
      if (propWidth === undefined) videoWidth = cfg.width;
      if (propHeight === undefined) videoHeight = cfg.height;
    } catch {
      // Test environment fallback
    }
  }

  const value = spec?.value ?? propValue ?? "";
  const unit = spec?.unit ?? propUnit ?? "";
  const label = spec?.label ?? propLabel ?? "";
  const detail = spec?.detail ?? propDetail;
  const position: StatChipPosition = spec?.position ?? propPosition ?? "top-left";
  const duration = spec?.durationInFrames ?? propDuration ?? 90;

  const anim = interpolateStatChip(frame, duration, videoFps);

  if (anim.opacity <= 0.001) {
    return null;
  }

  const safe = BrandKit.getSafeArea(videoWidth, videoHeight);
  const fieldBg: BrandColorHex = BrandColors.field;
  const accentColor: BrandColorHex = BrandColors.accent;
  const paperText: BrandColorHex = BrandColors.paper;

  const positionStyle: React.CSSProperties = {};
  if (position === "top-left") {
    positionStyle.top = safe.top;
    positionStyle.left = safe.left;
  } else if (position === "top-right") {
    positionStyle.top = safe.top;
    positionStyle.right = safe.right;
  } else if (position === "bottom-left") {
    positionStyle.bottom = safe.bottom;
    positionStyle.left = safe.left;
  } else {
    positionStyle.bottom = safe.bottom;
    positionStyle.right = safe.right;
  }

  const clipRightPercent = Math.max(0, Math.min(100, (1 - anim.wipeProgress) * 100));

  return (
    <div
      data-overlay="stat-chip"
      data-position={position}
      style={{
        position: "absolute",
        ...positionStyle,
        display: "flex",
        flexDirection: "row",
        alignItems: "stretch",
        transform: `translate3d(${anim.slideOffset}px, 0, 0)`,
        opacity: anim.opacity,
        clipPath: `inset(0 ${clipRightPercent}% 0 0)`,
        pointerEvents: "none",
        zIndex: 30,
      }}
    >
      {/* Vertical Accent Hairline */}
      <div
        data-accent-line="true"
        style={{
          width: BrandKit.spacing.xs,
          backgroundColor: accentColor,
          flexShrink: 0,
        }}
      />

      {/* Content Card */}
      <div
        style={{
          backgroundColor: fieldBg,
          paddingTop: BrandKit.spacing.sm,
          paddingBottom: BrandKit.spacing.md,
          paddingLeft: BrandKit.spacing.lg,
          paddingRight: BrandKit.spacing.xl,
          display: "flex",
          flexDirection: "column",
          gap: BrandKit.spacing.xs,
          boxSizing: "border-box",
        }}
      >
        {/* Value + Unit Row */}
        <div
          style={{
            display: "flex",
            flexDirection: "row",
            alignItems: "baseline",
            gap: BrandKit.spacing.sm,
            transform: `scale(${anim.metricScale})`,
            transformOrigin: "left bottom",
          }}
        >
          <span
            data-slot="value"
            style={{
              color: paperText,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.statValue.fontSize,
              lineHeight: `${BrandKit.typography.statValue.lineHeight}px`,
              letterSpacing: BrandKit.typography.statValue.letterSpacing,
              fontWeight: BrandKit.typography.statValue.fontWeight,
            }}
          >
            {value}
          </span>
          <span
            data-slot="unit"
            style={{
              // paper, not the accent: accent on field measures 3.82:1, which misses the
              // 4.5:1 bar. Hierarchy comes from size and weight, not from colour.
              color: paperText,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.subheading.fontSize,
              lineHeight: `${BrandKit.typography.subheading.lineHeight}px`,
              letterSpacing: BrandKit.typography.label.letterSpacing,
              fontWeight: BrandKit.typography.caption.fontWeight,
              textTransform: BrandKit.typography.label.textTransform,
            }}
          >
            {unit}
          </span>
        </div>

        {/* Fact Label */}
        <div
          data-slot="label"
          style={{
            color: paperText,
            fontFamily: BrandKit.fonts.sans,
            fontSize: BrandKit.typography.caption.fontSize,
            lineHeight: `${BrandKit.typography.caption.lineHeight}px`,
            letterSpacing: BrandKit.typography.caption.letterSpacing,
            fontWeight: BrandKit.typography.caption.fontWeight,
            textTransform: BrandKit.typography.caption.textTransform,
          }}
        >
          {label}
        </div>

        {/* Optional Secondary Detail */}
        {detail ? (
          <div
            data-slot="detail"
            style={{
              // caption-size text must clear 4.5:1; accent on field is 3.82:1.
              color: paperText,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.caption.fontSize,
              lineHeight: `${BrandKit.typography.caption.lineHeight}px`,
              letterSpacing: BrandKit.typography.label.letterSpacing,
              fontWeight: BrandKit.typography.body.fontWeight,
              textTransform: BrandKit.typography.caption.textTransform,
            }}
          >
            {detail}
          </div>
        ) : null}
      </div>
    </div>
  );
};
