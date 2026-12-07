import React from "react";
import { AbsoluteFill, useCurrentFrame } from "remotion";
import { EndCard } from "./EndCard.tsx";
import { LocationKicker } from "./LocationKicker.tsx";
import { TechCallout } from "./TechCallout.tsx";
import { PeriodTitle } from "./PeriodTitle.tsx";
import { TelemetryPill } from "./TelemetryPill.tsx";
import { BrandEndCard } from "./brand/BrandEndCard.tsx";
import { LowerThird } from "./brand/LowerThird.tsx";
import { StatChip } from "./brand/StatChip.tsx";
import type { RemotionGraphicSpec } from "./types.ts";

export interface ActiveGraphicItem {
  readonly spec: RemotionGraphicSpec;
  readonly relFrame: number;
  readonly index: number;
}

/**
 * Deterministically filters active graphic items for the current frame
 * and calculates relative frame progress for each.
 */
export function getActiveGraphics(
  graphics: readonly RemotionGraphicSpec[] | null | undefined,
  currentFrame: number,
): readonly ActiveGraphicItem[] {
  if (!graphics || graphics.length === 0) {
    return [];
  }

  const active: ActiveGraphicItem[] = [];
  for (let i = 0; i < graphics.length; i++) {
    const spec = graphics[i]!;
    if (
      currentFrame >= spec.startFrame &&
      currentFrame < spec.startFrame + spec.durationInFrames
    ) {
      active.push({
        spec,
        relFrame: currentFrame - spec.startFrame,
        index: i,
      });
    }
  }

  return active;
}

export interface GraphicsLayerProps {
  readonly graphics?: readonly RemotionGraphicSpec[] | null | undefined;
  readonly frame?: number | undefined;
}

export const GraphicsLayer: React.FC<GraphicsLayerProps> = ({
  graphics,
  frame: propFrame,
}) => {
  let frame = 0;
  if (propFrame !== undefined) {
    frame = propFrame;
  } else {
    try {
      frame = useCurrentFrame();
    } catch {
      frame = 0;
    }
  }

  const active = getActiveGraphics(graphics, frame);

  if (active.length === 0) {
    return null;
  }

  return (
    <AbsoluteFill style={{ pointerEvents: "none", zIndex: 30 }}>
      {active.map((item) => {
        switch (item.spec.kind) {
          case "tech_callout":
            return (
              <TechCallout
                key={`tech-callout-${item.index}`}
                spec={item.spec}
                relFrame={item.relFrame}
              />
            );
          case "telemetry_pill":
            return (
              <TelemetryPill
                key={`telemetry-pill-${item.index}`}
                spec={item.spec}
                relFrame={item.relFrame}
              />
            );
          case "location_kicker":
            return (
              <LocationKicker
                key={`location-kicker-${item.index}`}
                spec={item.spec}
                relFrame={item.relFrame}
              />
            );
          case "end_card":
            return (
              <EndCard
                key={`end-card-${item.index}`}
                spec={item.spec}
                relFrame={item.relFrame}
              />
            );
          case "brand_lower_third":
            return (
              <LowerThird
                key={`brand-lower-third-${item.index}`}
                title={item.spec.title}
                subtitle={item.spec.subtitle}
                relFrame={item.relFrame}
                durationInFrames={item.spec.durationInFrames}
              />
            );
          case "brand_stat_chip":
            return (
              <StatChip
                key={`brand-stat-chip-${item.index}`}
                value={item.spec.value}
                unit={item.spec.unit}
                label={item.spec.label}
                position={item.spec.position}
                relFrame={item.relFrame}
                durationInFrames={item.spec.durationInFrames}
              />
            );
          case "brand_end_card":
            return (
              <BrandEndCard
                key={`brand-end-card-${item.index}`}
                tagline={item.spec.tagline}
                ctaText={item.spec.ctaText}
                subtext={item.spec.subtext}
                relFrame={item.relFrame}
                durationInFrames={item.spec.durationInFrames}
              />
            );
          case "period_title":
            return (
              <PeriodTitle
                key={`period-title-${item.index}`}
                spec={item.spec}
                relFrame={item.relFrame}
              />
            );
          default:
            return null;
        }
      })}
    </AbsoluteFill>
  );
};
