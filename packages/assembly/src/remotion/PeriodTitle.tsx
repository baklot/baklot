import React, { useEffect, useState } from "react";
import {
  AbsoluteFill,
  Easing,
  cancelRender,
  continueRender,
  delayRender,
  interpolate,
  useVideoConfig,
} from "remotion";
import { FONTDINER_SWANKY_TTF_DATA_URI } from "./fonts/fontdiner-swanky.ts";
import type { RemotionPeriodTitleSpec } from "./types.ts";

/**
 * Hand-lettered title for a period theatrical cartoon short.
 *
 * Mid-century cartoon titles were lettered by hand on a cel and laid over the
 * opening painting: fat, bouncy showcard letters with a flat fill, a brush-ink
 * outline and a solid offset shadow, no gradients and no glow. The face here is
 * Fontdiner Swanky, a showcard face drawn from that era's sign lettering, and
 * every color is passed in from the production's own palette.
 *
 * The lettering sits above an optional iris, the period's way of opening on a
 * scene and closing on its last gag, so it stays readable on the black.
 */

const FAMILY = "Backlot Period Showcard";

/** Above the baseline, per em, measured from the face. */
const ASCENT_EM = 0.9;
/** Below the baseline (the R's swash and the d's tail), per em. */
const DESCENT_EM = 0.25;
/** Leading word in the stacked layout, relative to the main size. */
const LEAD_SCALE = 0.46;
/** Brush-ink outline: half shows outside the fill (paint-order stroke). */
const INK_EM = 0.09;
/** Solid offset shadow, down and to the right, per em. */
const SHADOW_EM = { x: 0.045, y: 0.055 };

let faceReady: Promise<void> | null = null;

function loadFace(): Promise<void> {
  if (!faceReady) {
    const face = new FontFace(FAMILY, `url(${FONTDINER_SWANKY_TTF_DATA_URI}) format("truetype")`);
    faceReady = face.load().then((loaded) => {
      // FontFaceSet is setlike in Chrome; the DOM lib in use omits its add().
      const fonts: unknown = document.fonts;
      if (!fonts || typeof fonts !== "object" || !("add" in fonts) || typeof fonts.add !== "function") {
        throw new Error("document.fonts.add is unavailable; the title face cannot be registered");
      }
      fonts.add(loaded);
    });
  }
  return faceReady;
}

let measureContext: CanvasRenderingContext2D | null = null;

function measureWidth(text: string, sizePx: number): number {
  if (!measureContext) {
    measureContext = document.createElement("canvas").getContext("2d");
  }
  if (!measureContext) return text.length * sizePx * 0.6;
  measureContext.font = `${sizePx}px "${FAMILY}"`;
  return measureContext.measureText(text).width;
}

interface LetteredLine {
  readonly text: string;
  readonly sizePx: number;
  readonly x: number;
  readonly baseline: number;
  readonly fill: string;
}

/** Positions each lettered line so the block is centred on `spec.center`. */
export function layoutPeriodTitle(
  spec: RemotionPeriodTitleSpec,
  measure: (text: string, sizePx: number) => number,
): readonly LetteredLine[] {
  const size = spec.sizePx;
  const words = spec.text.trim().split(/\s+/);
  if (spec.layout === "stacked" && words.length > 1) {
    const lead = words[0]!;
    const rest = words.slice(1).join(" ");
    const leadSize = size * LEAD_SCALE;
    const restWidth = measure(rest, size);
    // The block runs from the leading word's ascender to the main line's swash.
    const leadBaselineAboveMain = size * 0.7;
    const blockTop = leadBaselineAboveMain + leadSize * ASCENT_EM;
    const blockHeight = blockTop + size * DESCENT_EM;
    const baseline = spec.center.y - blockHeight / 2 + blockTop;
    const left = spec.center.x - restWidth / 2;
    return [
      {
        text: lead,
        sizePx: leadSize,
        x: left + size * 0.3,
        baseline: baseline - leadBaselineAboveMain,
        fill: spec.palette.leadFill,
      },
      { text: rest, sizePx: size, x: left, baseline, fill: spec.palette.fill },
    ];
  }
  const width = measure(spec.text, size);
  const blockHeight = size * (ASCENT_EM + DESCENT_EM);
  return [
    {
      text: spec.text,
      sizePx: size,
      x: spec.center.x - width / 2,
      baseline: spec.center.y - blockHeight / 2 + size * ASCENT_EM,
      fill: spec.palette.fill,
    },
  ];
}

/** Iris radius at a frame relative to the title's start, eased key to key. */
export function irisRadiusAt(
  keys: readonly { readonly frame: number; readonly radiusPx: number }[],
  relFrame: number,
): number {
  if (keys.length === 0) return Number.POSITIVE_INFINITY;
  if (keys.length === 1) return keys[0]!.radiusPx;
  return interpolate(
    relFrame,
    keys.map((k) => k.frame),
    keys.map((k) => k.radiusPx),
    {
      easing: Easing.inOut(Easing.quad),
      extrapolateLeft: "clamp",
      extrapolateRight: "clamp",
    },
  );
}

/** At or under this radius the iris paints the whole frame black: the picture is shut. */
export const IRIS_SHUT_RADIUS_PX = 0.5;

/**
 * Composition frames where the title's iris is shut, so the picture beneath it
 * is solid black (the lettering may still show), as runs of consecutive frames,
 * both ends inclusive. Empty when the title has no iris.
 */
export function irisShutRanges(
  spec: Pick<RemotionPeriodTitleSpec, "startFrame" | "durationInFrames" | "iris">,
): { fromFrame: number; toFrame: number }[] {
  const ranges: { fromFrame: number; toFrame: number }[] = [];
  if (!spec.iris) return ranges;
  for (let rel = 0; rel < spec.durationInFrames; rel++) {
    if (irisRadiusAt(spec.iris.keys, rel) > IRIS_SHUT_RADIUS_PX) continue;
    const frame = spec.startFrame + rel;
    const last = ranges.at(-1);
    if (last && last.toFrame === frame - 1) last.toFrame = frame;
    else ranges.push({ fromFrame: frame, toFrame: frame });
  }
  return ranges;
}

const Iris: React.FC<{
  readonly center: { readonly x: number; readonly y: number };
  readonly radius: number;
  readonly width: number;
  readonly height: number;
}> = ({ center, radius, width, height }) => {
  const farthest = Math.max(
    Math.hypot(center.x, center.y),
    Math.hypot(width - center.x, center.y),
    Math.hypot(center.x, height - center.y),
    Math.hypot(width - center.x, height - center.y),
  );
  if (radius >= farthest + 2) return null;
  if (radius <= IRIS_SHUT_RADIUS_PX) {
    return <AbsoluteFill style={{ backgroundColor: "#000" }} />;
  }
  // A camera iris has a crisp edge; a pixel and a quarter of soft keeps it from stair-stepping.
  return (
    <AbsoluteFill
      style={{
        background: `radial-gradient(circle at ${center.x}px ${center.y}px, rgba(0,0,0,0) ${Math.max(0, radius - 1.25)}px, #000 ${radius + 1.25}px)`,
      }}
    />
  );
};

export const PeriodTitle: React.FC<{
  readonly spec: RemotionPeriodTitleSpec;
  readonly relFrame: number;
}> = ({ spec, relFrame }) => {
  const { width, height } = useVideoConfig();
  const [handle] = useState(() => delayRender(`Loading the period title face for "${spec.text}"`));
  const [ready, setReady] = useState(false);

  useEffect(() => {
    loadFace()
      .then(() => setReady(true))
      .catch((err: unknown) => cancelRender(err));
  }, []);

  // Released only after the lettered frame has committed, so no frame is ever
  // captured in a fallback face.
  useEffect(() => {
    if (ready) continueRender(handle);
  }, [ready, handle]);

  const fadeIn =
    spec.dissolveInFrames > 0
      ? interpolate(relFrame, [0, spec.dissolveInFrames], [0, 1], {
          extrapolateLeft: "clamp",
          extrapolateRight: "clamp",
        })
      : 1;
  const fadeOut =
    spec.dissolveOutFrames > 0
      ? interpolate(
          relFrame,
          [spec.durationInFrames - spec.dissolveOutFrames, spec.durationInFrames],
          [1, 0],
          { extrapolateLeft: "clamp", extrapolateRight: "clamp" },
        )
      : 1;
  const opacity = Math.min(fadeIn, fadeOut);
  const lines = ready ? layoutPeriodTitle(spec, measureWidth) : [];
  const radius = spec.iris ? irisRadiusAt(spec.iris.keys, relFrame) : Number.POSITIVE_INFINITY;

  return (
    <AbsoluteFill style={{ pointerEvents: "none" }}>
      {spec.iris ? <Iris center={spec.iris.center} radius={radius} width={width} height={height} /> : null}
      {ready && opacity > 0 ? (
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          style={{ position: "absolute", inset: 0, opacity }}
        >
          {lines.map((line, i) => (
            <g key={`shadow-${i}`} transform={`translate(${line.sizePx * SHADOW_EM.x} ${line.sizePx * SHADOW_EM.y})`}>
              <text
                x={line.x}
                y={line.baseline}
                fontFamily={`"${FAMILY}"`}
                fontSize={line.sizePx}
                fill={spec.palette.shadow}
                stroke={spec.palette.ink}
                strokeWidth={line.sizePx * INK_EM}
                strokeLinejoin="round"
                paintOrder="stroke"
              >
                {line.text}
              </text>
            </g>
          ))}
          {lines.map((line, i) => (
            <text
              key={`face-${i}`}
              x={line.x}
              y={line.baseline}
              fontFamily={`"${FAMILY}"`}
              fontSize={line.sizePx}
              fill={line.fill}
              stroke={spec.palette.ink}
              strokeWidth={line.sizePx * INK_EM}
              strokeLinejoin="round"
              paintOrder="stroke"
            >
              {line.text}
            </text>
          ))}
        </svg>
      ) : null}
    </AbsoluteFill>
  );
};
