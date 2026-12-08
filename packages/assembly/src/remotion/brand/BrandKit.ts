import React from "react";

/**
 * BrandKit: the default look of the brand overlays (lower third, stat chip, end card) in Remotion.
 *
 * The values are a made-up palette and mark, so the components render without any business's identity in the code. A
 * production's own colours and mark belong to its account (a brand document and its shared assets), not to this file.
 *
 * - field: #12263A (deep navy field)
 * - accent: #3F8A8A (muted teal accent)
 * - ink: #0B1620 (dark neutral)
 * - paper: #F2F5F8 (off-white)
 *
 * Anchor all overlays to the 4px baseline grid and declared broadcast safe areas.
 */

export const BrandColors = {
  field: "#12263A",
  accent: "#3F8A8A",
  ink: "#0B1620",
  paper: "#F2F5F8",
} as const;

export type BrandColorName = keyof typeof BrandColors;
export type BrandColorHex = (typeof BrandColors)[BrandColorName];

export const BRAND_PALETTE: readonly BrandColorHex[] = [
  BrandColors.field,
  BrandColors.accent,
  BrandColors.ink,
  BrandColors.paper,
] as const;

export const BRAND_MARK_PATH = "packages/assembly/src/remotion/brand/assets/logo.svg";

/** 4px baseline grid unit */
export const GRID_BASE = 4;

export const SpacingScale = {
  none: 0,
  xs: 4,     // 1x grid
  sm: 8,     // 2x grid
  md: 16,    // 4x grid
  lg: 24,    // 6x grid
  xl: 32,    // 8x grid
  xxl: 48,   // 12x grid
  xxxl: 64,  // 16x grid
  huge: 96,  // 24x grid
} as const;

export const FontFamilies = {
  sans: "system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
  mono: "'SF Mono', Monaco, Consolas, monospace",
} as const;

export const TypeScale = {
  caption: {
    fontSize: 12,
    lineHeight: 16,
    letterSpacing: "0.12em",
    fontWeight: 700,
    textTransform: "uppercase" as const,
  },
  label: {
    fontSize: 14,
    lineHeight: 20,
    letterSpacing: "0.08em",
    fontWeight: 700,
    textTransform: "uppercase" as const,
  },
  body: {
    fontSize: 16,
    lineHeight: 24,
    letterSpacing: "0.01em",
    fontWeight: 500,
    textTransform: "none" as const,
  },
  subheading: {
    fontSize: 20,
    lineHeight: 28,
    letterSpacing: "0.02em",
    fontWeight: 600,
    textTransform: "none" as const,
  },
  heading: {
    fontSize: 28,
    lineHeight: 36,
    letterSpacing: "-0.01em",
    fontWeight: 700,
    textTransform: "none" as const,
  },
  statValue: {
    fontSize: 48,
    lineHeight: 48,
    letterSpacing: "-0.02em",
    fontWeight: 800,
    textTransform: "none" as const,
  },
  display: {
    fontSize: 56,
    lineHeight: 64,
    letterSpacing: "-0.02em",
    fontWeight: 800,
    textTransform: "none" as const,
  },
} as const;

/**
 * Declared broadcast safe area margins at standard 1280x720 video resolution.
 * Horizontal: 64px (5.0%)
 * Vertical: 48px (6.67%)
 */
export const SafeArea1280x720 = {
  width: 1280,
  height: 720,
  left: 64,
  right: 64,
  top: 48,
  bottom: 48,
  horizontal: 64,
  vertical: 48,
} as const;

export function getSafeArea(width: number = 1280, height: number = 720) {
  const horizontal = Math.round(width * 0.05);
  const vertical = Math.round(height * (48 / 720));
  return {
    left: horizontal,
    right: horizontal,
    top: vertical,
    bottom: vertical,
    horizontal,
    vertical,
    contentWidth: width - horizontal * 2,
    contentHeight: height - vertical * 2,
  };
}

const LOWERCASE_PALETTE: readonly string[] = BRAND_PALETTE.map((c) => c.toLowerCase());

export function isBrandColor(color: string): boolean {
  return LOWERCASE_PALETTE.includes(color.toLowerCase());
}

/**
 * Safely determines whether React hooks can be called without triggering
 * dispatcher errors in SSR, static analysis, or headless test runners.
 */
export function canUseRemotionHooks(): boolean {
  const internals = React as unknown as {
    __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?: { H?: unknown };
    __SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?: { ReactCurrentDispatcher?: { current?: unknown } };
  };
  return Boolean(
    internals.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE?.H ||
      internals.__SECRET_INTERNALS_DO_NOT_USE_OR_YOU_WILL_BE_FIRED?.ReactCurrentDispatcher?.current,
  );
}

export const BrandKit = {
  colors: BrandColors,
  palette: BRAND_PALETTE,
  markPath: BRAND_MARK_PATH,
  grid: GRID_BASE,
  spacing: SpacingScale,
  fonts: FontFamilies,
  typography: TypeScale,
  safeArea: SafeArea1280x720,
  getSafeArea,
  isBrandColor,
  canUseRemotionHooks,
} as const;
