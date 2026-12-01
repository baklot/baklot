import { describe, expect, test } from "bun:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BrandColors } from "../src/remotion/brand/BrandKit.ts";
import { LowerThird } from "../src/remotion/brand/LowerThird.tsx";
import { StatChip } from "../src/remotion/brand/StatChip.tsx";

/**
 * Jason rejected the previous overlays. One measurable reason: secondary text
 * was drawn in accent on a field, which is 3.82:1 and misses the 4.5:1 bar.
 * These tests make that a build failure rather than something noticed on a screen.
 */

function srgbToLinear(channel: number): number {
  const c = channel / 255;
  return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(hex: string): number {
  const h = hex.replace("#", "");
  const r = Number.parseInt(h.slice(0, 2), 16);
  const g = Number.parseInt(h.slice(2, 4), 16);
  const b = Number.parseInt(h.slice(4, 6), 16);
  return 0.2126 * srgbToLinear(r) + 0.7152 * srgbToLinear(g) + 0.0722 * srgbToLinear(b);
}

export function contrastRatio(fg: string, bg: string): number {
  const a = relativeLuminance(fg);
  const b = relativeLuminance(bg);
  const [hi, lo] = a > b ? [a, b] : [b, a];
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Pull every text `color:` declaration out of rendered inline styles.
 *
 * The boundary matters. `background-color:#5da271` CONTAINS the substring
 * `color:#5da271`, so a naive /color:\s*(#..)/ matches surfaces as if they were
 * text. An earlier version of this file then "cleaned up" by deleting every hex
 * that also appeared as a background, which silently deleted the very defect
 * being tested and made the whole suite vacuous. Match a real declaration start.
 */
function textColorsIn(markup: string): string[] {
  const found = new Set<string>();
  for (const m of markup.matchAll(/(?:^|[;{"'\s])color:\s*(#[0-9a-fA-F]{6})/g)) {
    found.add(m[1]!.toLowerCase());
  }
  return [...found];
}
describe("overlay text contrast on the field", () => {
  test("accent on field is the known-bad pairing and must stay rejected", () => {
    const ratio = contrastRatio(BrandColors.accent, BrandColors.field);
    expect(ratio).toBeLessThan(4.5);
    expect(ratio).toBeGreaterThan(3.0);
  });

  test("paper on field clears the bar", () => {
    expect(contrastRatio(BrandColors.paper, BrandColors.field)).toBeGreaterThan(4.5);
  });

  test("StatChip renders no text below 4.5:1", () => {
    const markup = renderToStaticMarkup(
      React.createElement(StatChip, {
        value: "2.5",
        unit: "LBS",
        label: "HARBOR LAMP",
        detail: "SHIPPED READY TO USE",
        relFrame: 30,
        durationInFrames: 120,
      })
    );
    const colors = textColorsIn(markup);
    expect(colors.length).toBeGreaterThan(0);
    for (const c of colors) {
      expect({ color: c, ratio: contrastRatio(c, BrandColors.field) }).toMatchObject({
        ratio: expect.any(Number),
      });
      expect(contrastRatio(c, BrandColors.field)).toBeGreaterThanOrEqual(4.5);
    }
  });

  test("LowerThird renders no text below 4.5:1", () => {
    const markup = renderToStaticMarkup(
      React.createElement(LowerThird, {
        title: "NORTH CASCADES, WA",
        subtitle: "THE FIELD OFFICE",
        relFrame: 30,
        durationInFrames: 120,
      })
    );
    for (const c of textColorsIn(markup)) {
      expect(contrastRatio(c, BrandColors.field)).toBeGreaterThanOrEqual(4.5);
    }
  });
});
