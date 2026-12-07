import React from "react";
import { BrandColors, BRAND_MARK_PATH, type BrandColorHex } from "./BrandKit.ts";

export interface BrandMarkProps {
  /**
   * "mark": the standalone mark (square 1:1 aspect ratio).
   * "lockup": the mark beside a wordmark bar (5:1 aspect ratio).
   */
  readonly variant?: "mark" | "lockup";
  /** Colour applied to all SVG geometry. Defaults to BrandColors.field. */
  readonly color?: BrandColorHex;
  readonly width?: number | string;
  readonly height?: number | string;
  readonly assetPath?: string;
  readonly style?: React.CSSProperties;
  readonly className?: string;
}

/**
 * A made-up mark: a ring with a dot in its centre, in a 250 by 250 box. Nothing here belongs to a business; a production's own mark
 * is a shared asset on its account, not a constant in this file.
 */
export const BRAND_MARK_PATH_DATA =
  "M125,25a100,100,0,1,0,0.001,0ZM125,55a70,70,0,1,1,-0.001,0ZM125,100a25,25,0,1,0,0.001,0Z";

/** The lockup's wordmark stand-in: three bars at the right of the mark, in a 1500 by 300 box. */
const WORDMARK_BARS: readonly { readonly x: number; readonly y: number; readonly width: number; readonly height: number }[] = [
  { x: 360, y: 70, width: 900, height: 36 },
  { x: 360, y: 132, width: 640, height: 36 },
  { x: 360, y: 194, width: 760, height: 36 },
];

export const BrandMark: React.FC<BrandMarkProps> = ({
  variant = "mark",
  color = BrandColors.field,
  width,
  height,
  assetPath = BRAND_MARK_PATH,
  style,
  className,
}) => {
  if (variant === "mark") {
    const finalWidth = width ?? (height !== undefined ? undefined : 48);
    const finalHeight = height ?? (width !== undefined ? undefined : 48);

    return (
      <svg
        viewBox="0 0 250 250"
        width={finalWidth}
        height={finalHeight}
        data-mark-asset={assetPath}
        data-brand-mark="mark"
        role="img"
        aria-label="Brand mark"
        className={className}
        style={{
          display: "block",
          flexShrink: 0,
          ...style,
        }}
      >
        <path d={BRAND_MARK_PATH_DATA} fill={color} fillRule="evenodd" />
      </svg>
    );
  }

  const finalWidth = width ?? (height !== undefined ? undefined : 300);
  const finalHeight = height ?? (width !== undefined ? undefined : 60);

  return (
    <svg
      viewBox="0 0 1500 300"
      width={finalWidth}
      height={finalHeight}
      data-mark-asset={assetPath}
      data-brand-mark="lockup"
      role="img"
      aria-label="Brand lockup"
      className={className}
      style={{
        display: "block",
        flexShrink: 0,
        ...style,
      }}
    >
      <g transform="translate(25,25) scale(1)">
        <path d={BRAND_MARK_PATH_DATA} fill={color} fillRule="evenodd" />
      </g>
      {WORDMARK_BARS.map((bar) => (
        <rect key={bar.y} x={bar.x} y={bar.y} width={bar.width} height={bar.height} fill={color} />
      ))}
    </svg>
  );
};
