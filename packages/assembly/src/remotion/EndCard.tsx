import React from "react";
import { interpolate, spring, useCurrentFrame, useVideoConfig } from "remotion";
import type { RemotionEndCardSpec } from "./types.ts";

export interface EndCardInterpolation {
  readonly backdropOpacity: number;
  readonly cardOpacity: number;
  readonly headlineSpring: number;
  readonly subheadlineOpacity: number;
  readonly ctaSpring: number;
  readonly iconScale: number;
}

/**
 * Computes deterministic entrance and exit spring interpolation for the broadcast end card.
 */
export function interpolateEndCard(
  relFrame: number,
  durationInFrames: number,
  fps: number = 30,
): EndCardInterpolation {
  if (relFrame < 0 || relFrame >= durationInFrames) {
    return {
      backdropOpacity: 0,
      cardOpacity: 0,
      headlineSpring: 0,
      subheadlineOpacity: 0,
      ctaSpring: 0,
      iconScale: 0.8,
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

  const backdropFade = interpolate(relFrame, [0, 16], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });
  const cardFade = interpolate(relFrame, [4, 18], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const iconSpringVal = spring({
    frame: relFrame,
    fps,
    config: { damping: 15, stiffness: 100, mass: 0.9 },
  });

  const headlineSpringVal = spring({
    frame: Math.max(0, relFrame - 5),
    fps,
    config: { damping: 14, stiffness: 110, mass: 0.8 },
  });

  const subheadlineFade = interpolate(relFrame, [12, 24], [0, 1], {
    extrapolateLeft: "clamp",
    extrapolateRight: "clamp",
  });

  const ctaSpringVal = spring({
    frame: Math.max(0, relFrame - 16),
    fps,
    config: { damping: 15, stiffness: 130 },
  });

  return {
    backdropOpacity: backdropFade * exitMultiplier,
    cardOpacity: cardFade * exitMultiplier,
    headlineSpring: headlineSpringVal * exitMultiplier,
    subheadlineOpacity: subheadlineFade * exitMultiplier,
    ctaSpring: ctaSpringVal * exitMultiplier,
    iconScale: interpolate(iconSpringVal, [0, 1], [0.8, 1]) * (isExiting ? exitMultiplier : 1),
  };
}

export interface EndCardProps {
  readonly spec: RemotionEndCardSpec;
  readonly relFrame?: number | undefined;
}

export const EndCard: React.FC<EndCardProps> = ({ spec, relFrame: propRelFrame }) => {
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

  const anim = interpolateEndCard(frame, spec.durationInFrames, fps);

  if (anim.backdropOpacity <= 0.001) {
    return null;
  }

  const headlineY = interpolate(anim.headlineSpring, [0, 1], [30, 0]);
  const ctaY = interpolate(anim.ctaSpring, [0, 1], [25, 0]);

  const isBaseplot =
    spec.headline?.toLowerCase().includes("baseplot") ||
    spec.ctaText?.toLowerCase().includes("baseplot");

  if (isBaseplot) {
    return (
      <div
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width,
          height,
          backgroundColor: "#f1f2ee",
          opacity: anim.backdropOpacity,
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          pointerEvents: "none",
          zIndex: 50,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            flexDirection: "column",
            alignItems: "center",
            maxWidth: 960,
            textAlign: "center",
            padding: "0 40px",
            gap: 22,
            opacity: anim.cardOpacity,
          }}
        >
          {/* Golden Hour Tent-Peak Mark + Lowercase Wordmark */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: 16,
              transform: `scale(${anim.iconScale}) translate3d(0, ${headlineY}px, 0)`,
            }}
          >
            <svg
              width="64"
              height="64"
              viewBox="0 0 28 28"
              fill="none"
              stroke="#28372e"
              strokeWidth="1.8"
            >
              <path d="m2 22 12-18 12 18H2Zm6-8h12M14 4v18" />
            </svg>
            <span
              style={{
                fontFamily: "Barlow, system-ui, -apple-system, sans-serif",
                fontSize: 64,
                fontWeight: 600,
                color: "#28372e",
                letterSpacing: "-0.03em",
                lineHeight: 1,
              }}
            >
              baseplot
            </span>
          </div>

          {/* Subheadline in deep leaf */}
          <div
            style={{
              opacity: anim.subheadlineOpacity,
              fontSize: 24,
              fontWeight: 500,
              color: "#354b39",
              fontFamily: "Barlow, system-ui, -apple-system, sans-serif",
              maxWidth: 720,
              lineHeight: 1.4,
              letterSpacing: "-0.01em",
            }}
          >
            {spec.subheadline}
          </div>

          {/* Product Tagline */}
          {spec.productTagline && (
            <div
              style={{
                opacity: anim.subheadlineOpacity,
                fontSize: 14,
                fontWeight: 600,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
                color: "#566d5b",
                fontFamily: "Barlow, system-ui, -apple-system, sans-serif",
              }}
            >
              {spec.productTagline}
            </div>
          )}

          {/* Golden Hour CTA Pill */}
          <div
            style={{
              transform: `translate3d(0, ${ctaY}px, 0)`,
              opacity: anim.ctaSpring,
              marginTop: 10,
            }}
          >
            <div
              style={{
                display: "inline-block",
                padding: "16px 42px",
                borderRadius: 9999,
                backgroundColor: "#28372e",
                color: "#f1f2ee",
                boxShadow: "0 8px 24px rgba(40, 55, 46, 0.2)",
                fontSize: 16,
                fontWeight: 600,
                letterSpacing: "0.04em",
                fontFamily: "Barlow, system-ui, -apple-system, sans-serif",
              }}
            >
              {spec.ctaText}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      style={{
        position: "absolute",
        left: 0,
        top: 0,
        width,
        height,
        backgroundColor: "rgba(2, 6, 23, 0.95)",
        backgroundImage:
          "radial-gradient(ellipse at 50% 45%, rgba(15, 23, 42, 0.96) 0%, rgba(2, 6, 23, 0.99) 100%)",
        opacity: anim.backdropOpacity,
        display: "flex",
        flexDirection: "column",
        alignItems: "center",
        justifyContent: "center",
        pointerEvents: "none",
        zIndex: 50,
        overflow: "hidden",
      }}
    >
      {/* Background Orbital Lattice Geometry (SVG) */}
      <svg
        width={width}
        height={height}
        style={{
          position: "absolute",
          left: 0,
          top: 0,
          width: "100%",
          height: "100%",
          opacity: 0.12 * anim.backdropOpacity,
          pointerEvents: "none",
        }}
      >
        <circle cx={width / 2} cy={height / 2} r={320} fill="none" stroke="#06b6d4" strokeWidth="1" strokeDasharray="4 8" />
        <circle cx={width / 2} cy={height / 2} r={460} fill="none" stroke="#38bdf8" strokeWidth="1" strokeDasharray="2 12" />
        <line x1={width / 2 - 500} y1={height / 2} x2={width / 2 + 500} y2={height / 2} stroke="rgba(255, 255, 255, 0.2)" strokeWidth="0.8" strokeDasharray="6 6" />
      </svg>

      {/* Main Lockup Container */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          maxWidth: 960,
          textAlign: "center",
          padding: "0 40px",
          gap: 20,
          opacity: anim.cardOpacity,
        }}
      >
        {/* Starlink Mini Hardware Vector Graphic */}
        <div
          style={{
            transform: `scale(${anim.iconScale})`,
            marginBottom: 8,
          }}
        >
          <svg width="120" height="90" viewBox="0 0 160 120" fill="none">
            {/* Kickstand shadow / baseline */}
            <ellipse cx="80" cy="112" rx="55" ry="5" fill="rgba(0, 0, 0, 0.5)" />

            {/* Rear kickstand leg */}
            <path
              d="M 50 75 L 65 110 L 95 110 L 110 75"
              fill="none"
              stroke="#64748b"
              strokeWidth="4"
              strokeLinejoin="round"
            />

            {/* Dish main rectangular chassis (flat phased array angled back) */}
            <rect
              x="25"
              y="18"
              width="110"
              height="74"
              rx="6"
              fill="#0f172a"
              stroke="#06b6d4"
              strokeWidth="2"
            />

            {/* Inner antenna face */}
            <rect
              x="30"
              y="23"
              width="100"
              height="64"
              rx="4"
              fill="#1e293b"
            />

            {/* Phased array subtle grid pattern */}
            <line x1="30" y1="44" x2="130" y2="44" stroke="#334155" strokeWidth="1" />
            <line x1="30" y1="66" x2="130" y2="66" stroke="#334155" strokeWidth="1" />
            <line x1="55" y1="23" x2="55" y2="87" stroke="#334155" strokeWidth="1" />
            <line x1="80" y1="23" x2="80" y2="87" stroke="#334155" strokeWidth="1" />
            <line x1="105" y1="23" x2="105" y2="87" stroke="#334155" strokeWidth="1" />

            {/* Emerald Power / Wi-Fi Status LED */}
            <circle cx="120" cy="78" r="2.5" fill="#10b981" />
            <circle cx="120" cy="78" r="5" fill="none" stroke="#10b981" strokeWidth="1" opacity={0.6} />
          </svg>
        </div>

        {/* Product Headline with Spring Entrance */}
        <div
          style={{
            transform: `translate3d(0, ${headlineY}px, 0)`,
            opacity: anim.headlineSpring,
          }}
        >
          <h1
            style={{
              margin: 0,
              fontSize: 50,
              fontWeight: 900,
              letterSpacing: "0.24em",
              textTransform: "uppercase",
              color: "#ffffff",
              fontFamily: "system-ui, -apple-system, sans-serif",
              textShadow: "0 4px 24px rgba(0, 0, 0, 0.9)",
              lineHeight: 1.1,
            }}
          >
            {spec.headline}
          </h1>
        </div>

        {/* Product Subheadline */}
        <div
          style={{
            opacity: anim.subheadlineOpacity,
            fontSize: 22,
            fontWeight: 400,
            letterSpacing: "0.04em",
            color: "#cbd5e1",
            fontFamily: "system-ui, -apple-system, sans-serif",
            maxWidth: 720,
            lineHeight: 1.4,
          }}
        >
          {spec.subheadline}
        </div>

        {/* Cyan Product Tagline */}
        <div
          style={{
            opacity: anim.subheadlineOpacity,
            fontSize: 13,
            fontWeight: 700,
            letterSpacing: "0.24em",
            textTransform: "uppercase",
            color: "#06b6d4",
            fontFamily: "system-ui, -apple-system, sans-serif",
            marginTop: 4,
          }}
        >
          {spec.productTagline}
        </div>

        {/* Call To Action Button with Spring Entrance */}
        <div
          style={{
            transform: `translate3d(0, ${ctaY}px, 0)`,
            opacity: anim.ctaSpring,
            marginTop: 14,
          }}
        >
          <div
            style={{
              display: "inline-block",
              padding: "14px 44px",
              borderRadius: 9999,
              backgroundColor: "rgba(255, 255, 255, 0.08)",
              backdropFilter: "blur(12px)",
              WebkitBackdropFilter: "blur(12px)",
              border: "1.5px solid rgba(255, 255, 255, 0.35)",
              boxShadow: "0 0 28px rgba(6, 182, 212, 0.35), inset 0 1px 0 rgba(255, 255, 255, 0.2)",
              fontSize: 14,
              fontWeight: 800,
              letterSpacing: "0.18em",
              textTransform: "uppercase",
              color: "#ffffff",
              fontFamily: "system-ui, -apple-system, sans-serif",
            }}
          >
            {spec.ctaText}
          </div>
        </div>
      </div>
    </div>
  );
};
