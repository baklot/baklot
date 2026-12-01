import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  BrandColors,
  BrandKit,
  canUseRemotionHooks,
  type BrandColorHex,
} from "./BrandKit.ts";

export interface LowerThirdSpec {
  /** Primary location or moment name, e.g. "NORTH CASCADES, WA" */
  readonly title: string;
  /** Secondary detail, e.g. "OFF-GRID FIELD LAB · ELEV 6,200 FT" */
  readonly subtitle?: string | undefined;
  /** Editorial category or kicker, e.g. "LOCATION 04" */
  readonly kicker?: string | undefined;
  /** Total duration in timeline frames */
  readonly durationInFrames: number;
  /** Timeline start frame if scheduled on master composition */
  readonly startFrame?: number | undefined;
}

export interface LowerThirdInterpolation {
  readonly opacity: number;
  readonly slideOffset: number;
  readonly wipeProgress: number;
  readonly accentProgress: number;
}

/**
 * Computes deterministic entrance and exit spring interpolation for LowerThird.
 * Uses a mask-driven wipe and horizontal spring slide rather than a fade and drift.
 */
export function interpolateLowerThird(
  relFrame: number,
  durationInFrames: number,
  fps: number = 30,
): LowerThirdInterpolation {
  if (relFrame < 0 || relFrame >= durationInFrames) {
    return {
      opacity: 0,
      slideOffset: -24,
      wipeProgress: 0,
      accentProgress: 0,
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

  const slideSpring = spring({
    frame: relFrame,
    fps,
    config: { damping: 16, stiffness: 120, mass: 0.9 },
  });
  const slideOffset = interpolate(slideSpring, [0, 1], [-24, 0]);

  const wipeProgress = interpolate(relFrame, [0, 16], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const accentSpring = spring({
    frame: relFrame,
    fps,
    config: { damping: 14, stiffness: 160 },
  });
  const accentProgress = interpolate(accentSpring, [0, 1], [0, 1]);

  return {
    opacity: entranceOpacity * exitMultiplier,
    slideOffset: slideOffset + (isExiting ? -exitProgress * 16 : 0),
    wipeProgress: wipeProgress * exitMultiplier,
    accentProgress: accentProgress * exitMultiplier,
  };
}

export interface LowerThirdProps {
  readonly spec?: LowerThirdSpec | undefined;
  readonly title?: string | undefined;
  readonly subtitle?: string | undefined;
  readonly kicker?: string | undefined;
  readonly durationInFrames?: number | undefined;
  readonly relFrame?: number | undefined;
  readonly fps?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/**
 * Editorial LowerThird: Names a place or a moment on the timeline.
 *
 * Restrained broadcast aesthetic:
 * - Field (#12263A) card field
 * - Paper (#F2F5F8) typography
 * - Accent (#3F8A8A) vertical accent hairline
 * - Mask-driven wipe reveal anchored to the declared safe area margin
 */
export const LowerThird: React.FC<LowerThirdProps> = ({
  spec,
  title: propTitle,
  subtitle: propSubtitle,
  kicker: propKicker,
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
  const title = spec?.title ?? propTitle ?? "";
  const subtitle = spec?.subtitle ?? propSubtitle;
  const kicker = spec?.kicker ?? propKicker;
  const duration = spec?.durationInFrames ?? propDuration ?? 90;

  const anim = interpolateLowerThird(frame, duration, videoFps);

  if (anim.opacity <= 0.001) {
    return null;
  }

  const safe = BrandKit.getSafeArea(videoWidth, videoHeight);
  const fieldBg: BrandColorHex = BrandColors.field;
  const accentColor: BrandColorHex = BrandColors.accent;
  const paperText: BrandColorHex = BrandColors.paper;

  const clipRightPercent = Math.max(0, Math.min(100, (1 - anim.wipeProgress) * 100));

  return (
    <div
      data-overlay="lower-third"
      style={{
        position: "absolute",
        left: safe.left,
        bottom: safe.bottom,
        maxWidth: safe.contentWidth,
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
          transform: `scaleY(${anim.accentProgress})`,
          transformOrigin: "bottom",
          flexShrink: 0,
        }}
      />

      {/* Editorial Content Card */}
      <div
        style={{
          backgroundColor: fieldBg,
          paddingTop: BrandKit.spacing.md,
          paddingBottom: BrandKit.spacing.md,
          paddingLeft: BrandKit.spacing.lg,
          paddingRight: BrandKit.spacing.xl,
          display: "flex",
          flexDirection: "column",
          gap: BrandKit.spacing.xs,
          boxSizing: "border-box",
        }}
      >
        {kicker ? (
          <div
            data-slot="kicker"
            style={{
              color: accentColor,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.caption.fontSize,
              lineHeight: `${BrandKit.typography.caption.lineHeight}px`,
              letterSpacing: BrandKit.typography.caption.letterSpacing,
              fontWeight: BrandKit.typography.caption.fontWeight,
              textTransform: BrandKit.typography.caption.textTransform,
            }}
          >
            {kicker}
          </div>
        ) : null}

        <div
          data-slot="title"
          style={{
            color: paperText,
            fontFamily: BrandKit.fonts.sans,
            fontSize: BrandKit.typography.heading.fontSize,
            lineHeight: `${BrandKit.typography.heading.lineHeight}px`,
            letterSpacing: BrandKit.typography.heading.letterSpacing,
            fontWeight: BrandKit.typography.heading.fontWeight,
          }}
        >
          {title}
        </div>

        {subtitle ? (
          <div
            data-slot="subtitle"
            style={{
              color: paperText,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.label.fontSize,
              lineHeight: `${BrandKit.typography.label.lineHeight}px`,
              letterSpacing: BrandKit.typography.label.letterSpacing,
              fontWeight: BrandKit.typography.body.fontWeight,
            }}
          >
            {subtitle}
          </div>
        ) : null}
      </div>
    </div>
  );
};
