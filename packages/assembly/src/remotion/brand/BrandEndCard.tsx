import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import {
  BrandColors,
  BrandKit,
  BRAND_MARK_PATH,
  canUseRemotionHooks,
  type BrandColorHex,
} from "./BrandKit.ts";
import { BrandMark } from "./BrandMark.tsx";

export interface BrandEndCardSpec {
  /** Campaign tagline, e.g. "LIGHT FOR EVERY HARBOR" */
  readonly tagline?: string | undefined;
  /** Primary call to action, e.g. "HARBORLIGHT.EXAMPLE" */
  readonly ctaText?: string | undefined;
  /** Secondary offering or kicker, e.g. "A MADE-UP STUDIO" */
  readonly subtext?: string | undefined;
  /** Duration in timeline frames */
  readonly durationInFrames: number;
  /** Start frame on master timeline */
  readonly startFrame?: number | undefined;
}

export interface BrandEndCardInterpolation {
  readonly backdropOpacity: number;
  readonly markScale: number;
  readonly markSpring: number;
  readonly dividerWipe: number;
  readonly taglineSpring: number;
  readonly ctaSpring: number;
}

/**
 * Computes deterministic entrance and exit spring interpolation for BrandEndCard.
 * Combines full-field fade, vector mark spring reveal, and divider rule wipe.
 */
export function interpolateBrandEndCard(
  relFrame: number,
  durationInFrames: number,
  fps: number = 30,
): BrandEndCardInterpolation {
  if (relFrame < 0 || relFrame >= durationInFrames) {
    return {
      backdropOpacity: 0,
      markScale: 0.9,
      markSpring: 0,
      dividerWipe: 0,
      taglineSpring: 0,
      ctaSpring: 0,
    };
  }

  const exitFrames = 15;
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

  const backdropFade = interpolate(relFrame, [0, 12], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const markSpringVal = spring({
    frame: Math.max(0, relFrame - 4),
    fps,
    config: { damping: 15, stiffness: 110, mass: 0.9 },
  });
  const markScale = interpolate(markSpringVal, [0, 1], [0.92, 1.0]);

  const dividerWipe = interpolate(relFrame, [10, 22], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const taglineSpringVal = spring({
    frame: Math.max(0, relFrame - 12),
    fps,
    config: { damping: 14, stiffness: 120 },
  });

  const ctaSpringVal = spring({
    frame: Math.max(0, relFrame - 18),
    fps,
    config: { damping: 15, stiffness: 130 },
  });

  return {
    backdropOpacity: backdropFade * exitMultiplier,
    markScale: markScale * (isExiting ? exitMultiplier : 1),
    markSpring: markSpringVal * exitMultiplier,
    dividerWipe: dividerWipe * exitMultiplier,
    taglineSpring: taglineSpringVal * exitMultiplier,
    ctaSpring: ctaSpringVal * exitMultiplier,
  };
}

export interface BrandEndCardProps {
  readonly spec?: BrandEndCardSpec | undefined;
  readonly tagline?: string | undefined;
  readonly ctaText?: string | undefined;
  readonly subtext?: string | undefined;
  readonly durationInFrames?: number | undefined;
  readonly relFrame?: number | undefined;
  readonly fps?: number | undefined;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly assetPath?: string | undefined;
}

/**
 * Editorial BrandEndCard: The definitive closing brand signature.
 *
 * Visual composition:
 * - Field (#12263A) full field
 * - Authentic vector brand mark + wordmark lockup rendered in Paper (#F2F5F8) via BrandMark
 * - Accent (#3F8A8A) precision divider rule
 * - Paper (#F2F5F8) campaign tagline
 * - Paper (#F2F5F8) call to action pill with Field (#12263A) text
 * - Safely bounded inside the declared broadcast safe area
 */
export const BrandEndCard: React.FC<BrandEndCardProps> = ({
  spec,
  tagline: propTagline,
  ctaText: propCta,
  subtext: propSubtext,
  durationInFrames: propDuration,
  relFrame: propRelFrame,
  fps: propFps,
  width: propWidth,
  height: propHeight,
  assetPath = BRAND_MARK_PATH,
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

  const tagline = spec?.tagline ?? propTagline ?? "LIGHT FOR EVERY HARBOR";
  const ctaText = spec?.ctaText ?? propCta ?? "HARBORLIGHT.EXAMPLE";
  const subtext = spec?.subtext ?? propSubtext;
  const duration = spec?.durationInFrames ?? propDuration ?? 100;

  const anim = interpolateBrandEndCard(frame, duration, videoFps);

  if (anim.backdropOpacity <= 0.001) {
    return null;
  }

  const safe = BrandKit.getSafeArea(videoWidth, videoHeight);
  const fieldBg: BrandColorHex = BrandColors.field;
  const accentColor: BrandColorHex = BrandColors.accent;
  const paperText: BrandColorHex = BrandColors.paper;

  const taglineY = interpolate(anim.taglineSpring, [0, 1], [18, 0]);
  const ctaY = interpolate(anim.ctaSpring, [0, 1], [22, 0]);

  // Scaled lockup dimensions respecting viewport scale
  const lockupWidth = Math.min(460, Math.round(videoWidth * 0.36));
  const lockupHeight = Math.round(lockupWidth * (300 / 1500));
  const dividerWidth = Math.round(lockupWidth * 0.75 * anim.dividerWipe);

  return (
    <div
      data-overlay="brand-end-card"
      data-mark-asset={assetPath}
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width: videoWidth,
        height: videoHeight,
        backgroundColor: fieldBg,
        opacity: anim.backdropOpacity,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        paddingLeft: safe.left,
        paddingRight: safe.right,
        paddingTop: safe.top,
        paddingBottom: safe.bottom,
        boxSizing: "border-box",
        pointerEvents: "none",
        zIndex: 50,
        overflow: "hidden",
      }}
    >
      {/* Centered Safe Area Content Block */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          maxWidth: safe.contentWidth,
          maxHeight: safe.contentHeight,
          boxSizing: "border-box",
        }}
      >
        {/* Real Brand Mark & Wordmark Lockup (vector paths, never retyped text) */}
        <div
          data-slot="brand-lockup"
          style={{
            transform: `scale(${anim.markScale})`,
            opacity: anim.markSpring,
          }}
        >
          <BrandMark
            variant="lockup"
            color={paperText}
            width={lockupWidth}
            height={lockupHeight}
            assetPath={assetPath}
          />
        </div>

        {/* Accent Divider Rule */}
        <div
          data-slot="divider"
          style={{
            width: dividerWidth,
            height: BrandKit.spacing.xs,
            backgroundColor: accentColor,
            marginTop: BrandKit.spacing.xl,
            marginBottom: BrandKit.spacing.lg,
            flexShrink: 0,
          }}
        />

        {/* Subtext Kicker if provided */}
        {subtext ? (
          <div
            data-slot="subtext"
            style={{
              color: accentColor,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.label.fontSize,
              lineHeight: `${BrandKit.typography.label.lineHeight}px`,
              letterSpacing: BrandKit.typography.caption.letterSpacing,
              fontWeight: BrandKit.typography.caption.fontWeight,
              textTransform: BrandKit.typography.label.textTransform,
              marginBottom: BrandKit.spacing.xs,
              opacity: anim.taglineSpring,
            }}
          >
            {subtext}
          </div>
        ) : null}

        {/* Campaign Tagline */}
        <div
          data-slot="tagline"
          style={{
            color: paperText,
            fontFamily: BrandKit.fonts.sans,
            fontSize: BrandKit.typography.heading.fontSize,
            lineHeight: `${BrandKit.typography.heading.lineHeight}px`,
            letterSpacing: BrandKit.typography.label.letterSpacing,
            fontWeight: BrandKit.typography.heading.fontWeight,
            textTransform: "uppercase",
            textAlign: "center",
            transform: `translate3d(0, ${taglineY}px, 0)`,
            opacity: anim.taglineSpring,
          }}
        >
          {tagline}
        </div>

        {/* Call to Action Pill */}
        <div
          data-slot="cta"
          style={{
            backgroundColor: paperText,
            marginTop: BrandKit.spacing.xxl,
            paddingTop: BrandKit.spacing.sm,
            paddingBottom: BrandKit.spacing.sm,
            paddingLeft: BrandKit.spacing.xl,
            paddingRight: BrandKit.spacing.xl,
            transform: `translate3d(0, ${ctaY}px, 0)`,
            opacity: anim.ctaSpring,
            boxSizing: "border-box",
          }}
        >
          <span
            style={{
              color: fieldBg,
              fontFamily: BrandKit.fonts.sans,
              fontSize: BrandKit.typography.body.fontSize,
              lineHeight: `${BrandKit.typography.body.lineHeight}px`,
              letterSpacing: BrandKit.typography.label.letterSpacing,
              fontWeight: BrandKit.typography.label.fontWeight,
              textTransform: BrandKit.typography.label.textTransform,
            }}
          >
            {ctaText}
          </span>
        </div>
      </div>
    </div>
  );
};
