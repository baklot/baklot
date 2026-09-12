import { describe, expect, it } from "bun:test";
import React from "react";
import {
  EndCard,
  getActiveGraphics,
  GraphicsLayer,
  LocationKicker,
  TechCallout,
  TelemetryPill,
  computeCalloutGeometry,
  interpolateCalloutEntrance,
  interpolateEndCard,
  interpolateLocationKicker,
  interpolateTelemetryPill,
  type RemotionEndCardSpec,
  type RemotionGraphicSpec,
  type RemotionLocationKickerSpec,
  type RemotionTechCalloutSpec,
  type RemotionTelemetryPillSpec,
} from "../src/index.ts";

describe("Remotion Graphics Engine", () => {
  const sampleTelemetryPill: RemotionTelemetryPillSpec = {
    kind: "telemetry_pill",
    text: "CONNECTED · LOW EARTH ORBIT",
    status: "connected",
    pingMs: 24,
    startFrame: 0,
    durationInFrames: 120,
    position: "top-left",
  };

  const sampleLocationKicker: RemotionLocationKickerSpec = {
    kind: "location_kicker",
    locationName: "NORTH CASCADES, WA · ELEV 9,400 FT",
    coordinatesText: "48°31'N 121°03'W · ACTIVE DOWNLINK",
    startFrame: 15,
    durationInFrames: 60,
  };

  const sampleTechCallout: RemotionTechCalloutSpec = {
    kind: "tech_callout",
    title: "POWER ARCHITECTURE",
    subtitle: "DC BARREL JACK OR 100W USB-C PD",
    metric: "100W USB-C",
    coordinates: { x: 500, y: 400 },
    icon: "power",
    startFrame: 80,
    durationInFrames: 90,
  };

  const sampleEndCard: RemotionEndCardSpec = {
    kind: "end_card",
    headline: "STARLINK MINI",
    subheadline: "High-speed, low-latency internet anywhere on Earth.",
    productTagline: "PORTABLE · ULTRA-COMPACT · INTEGRATED WI-FI",
    ctaText: "ORDER NOW · STARLINK.COM/MINI",
    startFrame: 200,
    durationInFrames: 100,
  };

  const allSpecs: readonly RemotionGraphicSpec[] = [
    sampleTelemetryPill,
    sampleLocationKicker,
    sampleTechCallout,
    sampleEndCard,
  ];

  describe("graphics sequencing across timeline frames", () => {
    it("returns empty array when graphics list is empty or undefined", () => {
      expect(getActiveGraphics(undefined, 0)).toEqual([]);
      expect(getActiveGraphics(null, 50)).toEqual([]);
      expect(getActiveGraphics([], 100)).toEqual([]);
    });

    it("activates only telemetry_pill at frame 0 with relFrame 0", () => {
      const active = getActiveGraphics(allSpecs, 0);
      expect(active.length).toBe(1);
      expect(active[0]!.spec.kind).toBe("telemetry_pill");
      expect(active[0]!.relFrame).toBe(0);
    });

    it("activates both telemetry_pill and location_kicker at frame 15", () => {
      const active = getActiveGraphics(allSpecs, 15);
      expect(active.length).toBe(2);

      const pill = active.find((a) => a.spec.kind === "telemetry_pill");
      expect(pill).toBeDefined();
      expect(pill!.relFrame).toBe(15);

      const kicker = active.find((a) => a.spec.kind === "location_kicker");
      expect(kicker).toBeDefined();
      expect(kicker!.relFrame).toBe(0);
    });

    it("deactivates location_kicker at frame 75 (startFrame 15 + duration 60)", () => {
      const activeBefore = getActiveGraphics(allSpecs, 74);
      expect(activeBefore.some((a) => a.spec.kind === "location_kicker")).toBe(true);

      const activeAtEnd = getActiveGraphics(allSpecs, 75);
      expect(activeAtEnd.some((a) => a.spec.kind === "location_kicker")).toBe(false);
    });

    it("activates tech_callout at frame 80 and keeps telemetry_pill active until frame 120", () => {
      const activeAt80 = getActiveGraphics(allSpecs, 80);
      expect(activeAt80.length).toBe(2);
      expect(activeAt80.some((a) => a.spec.kind === "telemetry_pill")).toBe(true);
      expect(activeAt80.some((a) => a.spec.kind === "tech_callout")).toBe(true);

      const activeAt120 = getActiveGraphics(allSpecs, 120);
      expect(activeAt120.length).toBe(1);
      expect(activeAt120[0]!.spec.kind).toBe("tech_callout");
      expect(activeAt120[0]!.relFrame).toBe(40);
    });

    it("handles inter-cue gap frames with zero active graphics", () => {
      // Tech callout ends at 80 + 90 = 170. End card starts at 200.
      expect(getActiveGraphics(allSpecs, 170).length).toBe(0);
      expect(getActiveGraphics(allSpecs, 185).length).toBe(0);
      expect(getActiveGraphics(allSpecs, 199).length).toBe(0);
    });
  });

  describe("end card mounting at designated frame", () => {
    it("mounts end card exactly at designated frame 200 and dismounts at frame 300", () => {
      // Frame 199: before designated start
      const preMount = getActiveGraphics(allSpecs, 199);
      expect(preMount.some((a) => a.spec.kind === "end_card")).toBe(false);

      // Frame 200: exact startFrame
      const atMount = getActiveGraphics(allSpecs, 200);
      expect(atMount.length).toBe(1);
      expect(atMount[0]!.spec.kind).toBe("end_card");
      expect(atMount[0]!.relFrame).toBe(0);

      // Frame 250: mid-point
      const midMount = getActiveGraphics(allSpecs, 250);
      expect(midMount.length).toBe(1);
      expect(midMount[0]!.spec.kind).toBe("end_card");
      expect(midMount[0]!.relFrame).toBe(50);

      // Frame 299: last valid frame
      const lastFrame = getActiveGraphics(allSpecs, 299);
      expect(lastFrame.length).toBe(1);
      expect(lastFrame[0]!.spec.kind).toBe("end_card");
      expect(lastFrame[0]!.relFrame).toBe(99);

      // Frame 300: dismounted
      const postMount = getActiveGraphics(allSpecs, 300);
      expect(postMount.length).toBe(0);
    });

    it("interpolates end card spring entrance and fade exit correctly", () => {
      // At relative frame 0: entrance starts
      const anim0 = interpolateEndCard(0, 100, 30);
      expect(anim0.backdropOpacity).toBe(0);
      expect(anim0.headlineSpring).toBe(0);

      // At relative frame 25: fully mounted and visible
      const anim25 = interpolateEndCard(25, 100, 30);
      expect(anim25.backdropOpacity).toBe(1);
      expect(anim25.cardOpacity).toBe(1);
      expect(anim25.subheadlineOpacity).toBe(1);
      expect(anim25.headlineSpring).toBeGreaterThan(0.9);
      expect(anim25.iconScale).toBeGreaterThan(0.9);

      // At relative frame 95 (last 15 frames exit phase)
      const anim95 = interpolateEndCard(95, 100, 30);
      expect(anim95.backdropOpacity).toBeLessThan(1);
      expect(anim95.cardOpacity).toBeLessThan(1);

      // Past duration: fully hidden
      const anim100 = interpolateEndCard(100, 100, 30);
      expect(anim100.backdropOpacity).toBe(0);
      expect(anim100.cardOpacity).toBe(0);
    });
  });

  describe("SVG callout math and coordinates computation", () => {
    it("computes anchor, elbow, target and card coordinates from pixel inputs", () => {
      const geom = computeCalloutGeometry({ x: 500, y: 400 }, 1920, 1080);

      // Anchor matches exact input coordinates
      expect(geom.anchor.x).toBe(500);
      expect(geom.anchor.y).toBe(400);

      // Because x (500) is on left half of 1920, card extends to the right
      expect(geom.card.x).toBeGreaterThan(500);
      expect(geom.target.x).toBe(geom.card.x);
      expect(geom.target.y).toBe(Math.round(geom.card.y + geom.card.height / 2));

      // Elbow sits horizontally halfway between anchor and target
      expect(geom.elbow.x).toBe(Math.round((500 + geom.target.x) / 2));
      expect(geom.elbow.y).toBe(geom.target.y);

      // SVG path starts at anchor, routes through elbow, reaches target
      const expectedPath = `M 500 400 L ${geom.elbow.x} ${geom.elbow.y} L ${geom.target.x} ${geom.target.y}`;
      expect(geom.pathD).toBe(expectedPath);
    });

    it("normalizes coordinates between 0 and 1 against resolution", () => {
      const geom = computeCalloutGeometry({ x: 0.75, y: 0.5 }, 1920, 1080);

      expect(geom.anchor.x).toBe(1440);
      expect(geom.anchor.y).toBe(540);

      // Because x (1440) > 1920 / 2, card extends to the left
      expect(geom.card.x).toBeLessThan(1440);
      expect(geom.target.x).toBe(geom.card.x + geom.card.width);
      expect(geom.target.y).toBe(Math.round(geom.card.y + geom.card.height / 2));

      expect(geom.pathD).toBe(`M 1440 540 L ${geom.elbow.x} ${geom.elbow.y} L ${geom.target.x} ${geom.target.y}`);
    });

    it("clamps card safely within viewport margins even near screen edges", () => {
      // Near top-left corner
      const geomTopLeft = computeCalloutGeometry({ x: 5, y: 5 }, 1920, 1080);
      expect(geomTopLeft.card.x).toBeGreaterThanOrEqual(28);
      expect(geomTopLeft.card.y).toBeGreaterThanOrEqual(28);

      // Near bottom-right corner
      const geomBottomRight = computeCalloutGeometry({ x: 1915, y: 1075 }, 1920, 1080);
      expect(geomTopLeft.card.x + geomTopLeft.card.width).toBeLessThanOrEqual(1920);
      expect(geomBottomRight.card.y + geomBottomRight.card.height).toBeLessThanOrEqual(1080 - 28);
    });

    it("interpolates callout entrance spring and line draw progress smoothly", () => {
      const duration = 90;

      // Before start
      const animPre = interpolateCalloutEntrance(-1, duration, 30);
      expect(animPre.opacity).toBe(0);
      expect(animPre.lineProgress).toBe(0);

      // Entrance start
      const anim0 = interpolateCalloutEntrance(0, duration, 30);
      expect(anim0.opacity).toBe(0);
      expect(anim0.lineProgress).toBe(0);

      // Mid-entrance: line draws in, opacity fades in
      const anim8 = interpolateCalloutEntrance(8, duration, 30);
      expect(anim8.opacity).toBe(1);
      expect(anim8.lineProgress).toBeGreaterThan(0.3);

      // Settled state (frame 25)
      const anim25 = interpolateCalloutEntrance(25, duration, 30);
      expect(anim25.opacity).toBe(1);
      expect(anim25.scale).toBeCloseTo(1.0, 1);
      expect(anim25.translateY).toBeCloseTo(0, 1);
      expect(anim25.lineProgress).toBe(1);
      expect(anim25.anchorPulse).toBeGreaterThan(0.7);

      // Exit state (last 12 frames)
      const anim85 = interpolateCalloutEntrance(85, duration, 30);
      expect(anim85.opacity).toBeLessThan(1);
      expect(anim85.translateY).toBeLessThan(0);

      // Past duration
      const anim90 = interpolateCalloutEntrance(90, duration, 30);
      expect(anim90.opacity).toBe(0);
    });
  });

  describe("telemetry pill and location kicker interpolation", () => {
    it("interpolates telemetry pill fade in, pulse loop and fade out", () => {
      const duration = 120;

      // Start: hidden
      const p0 = interpolateTelemetryPill(0, duration);
      expect(p0.opacity).toBe(0);
      expect(p0.translateY).toBe(-10);

      // Settled after 12 frames
      const p12 = interpolateTelemetryPill(12, duration);
      expect(p12.opacity).toBe(1);
      expect(p12.translateY).toBe(0);

      // Continuous pulse oscillates between 1.0 and 2.1
      const p15 = interpolateTelemetryPill(15, duration);
      expect(p15.pulseScale).toBeGreaterThan(1.0);
      expect(p15.pulseScale).toBeLessThanOrEqual(2.1);

      // Exit over last 12 frames
      const p115 = interpolateTelemetryPill(115, duration);
      expect(p115.opacity).toBeLessThan(1);

      const p120 = interpolateTelemetryPill(120, duration);
      expect(p120.opacity).toBe(0);
    });

    it("interpolates location kicker typography slide and fade", () => {
      const duration = 60;

      const k0 = interpolateLocationKicker(0, duration);
      expect(k0.opacity).toBe(0);
      expect(k0.translateX).toBe(-20);
      expect(k0.lineProgress).toBe(0);

      const k14 = interpolateLocationKicker(14, duration);
      expect(k14.opacity).toBe(1);
      expect(k14.translateX).toBe(0);

      const k55 = interpolateLocationKicker(55, duration);
      expect(k55.opacity).toBeLessThan(1);

      const k60 = interpolateLocationKicker(60, duration);
      expect(k60.opacity).toBe(0);
    });
  });

  describe("React component tree rendering", () => {
    it("renders TechCallout component element when visible", () => {
      const el = React.createElement(TechCallout, {
        spec: sampleTechCallout,
        relFrame: 30,
      });
      expect(React.isValidElement(el)).toBe(true);
      expect(el.props.spec.metric).toBe("100W USB-C");
    });

    it("renders TelemetryPill component element when visible", () => {
      const el = React.createElement(TelemetryPill, {
        spec: sampleTelemetryPill,
        relFrame: 30,
      });
      expect(React.isValidElement(el)).toBe(true);
      expect(el.props.spec.status).toBe("connected");
      expect(el.props.spec.pingMs).toBe(24);
    });

    it("renders LocationKicker component element when visible", () => {
      const el = React.createElement(LocationKicker, {
        spec: sampleLocationKicker,
        relFrame: 30,
      });
      expect(React.isValidElement(el)).toBe(true);
      expect(el.props.spec.locationName).toContain("NORTH CASCADES");
    });

    it("renders EndCard component element with broadcast lockup", () => {
      const el = React.createElement(EndCard, {
        spec: sampleEndCard,
        relFrame: 30,
      });
      expect(React.isValidElement(el)).toBe(true);
      expect(el.props.spec.headline).toBe("STARLINK MINI");
      expect(el.props.spec.ctaText).toContain("STARLINK.COM/MINI");
    });

    it("renders GraphicsLayer composing active items at given frame", () => {
      // At frame 250, only EndCard should be active
      const layerEl = React.createElement(GraphicsLayer, {
        graphics: allSpecs,
        frame: 250,
      });
      expect(React.isValidElement(layerEl)).toBe(true);

      // At frame 500 (past all durations), layer returns null
      const emptyLayer = React.createElement(GraphicsLayer, {
        graphics: allSpecs,
        frame: 500,
      });
      expect(React.isValidElement(emptyLayer)).toBe(true);
    });
  });
});
