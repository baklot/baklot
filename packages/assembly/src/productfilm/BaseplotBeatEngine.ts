/**
 * Ported from display-dev/product-film (https://github.com/display-dev/product-film)
 * Licensed under the MIT License:
 * Copyright (c) 2024 display-dev
 */

import type { CameraSegment, PointerWaypoint, ShotBeatDefinition } from "./types.ts";
import { generateTypingSchedule } from "./PointerSystem.ts";

/**
 * Shot definitions for the 5 Baseplot App Shots:
 * Slot lengths strictly conform to v13 master timeline:
 * - S01: 300 frames (10.00s @ 30 fps)
 * - S02: 330 frames (11.00s @ 30 fps)
 * - S05: 310 frames (10.33s @ 30 fps)
 * - S07: 200 frames (6.67s @ 30 fps)
 * - S10: 260 frames (8.67s @ 30 fps)
 */

// S01: The planner opens the plan (Landing #home -> CTA click -> Site plan #plan)
export const S01_SEGMENTS: CameraSegment[] = [
  { frame: 0, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 135, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 216, camX: 1040, camY: 240, scale: 1.38, deadZoneRadiusX: 140, deadZoneRadiusY: 100, settle: true },
  { frame: 265, camX: 660, camY: 410, scale: 1.38, deadZoneRadiusX: 150, deadZoneRadiusY: 110, settle: true },
  { frame: 299, camX: 680, camY: 420, scale: 1.26 },
];

export const S01_WAYPOINTS: PointerWaypoint[] = [
  { frame: 0, x: 440, y: 480, cursorType: "default" },
  { frame: 45, x: 480, y: 520, cursorType: "default" },
  { frame: 95, x: 450, y: 550, cursorType: "default" },
  { frame: 140, x: 500, y: 560, cursorType: "default" },
  { frame: 165, x: 540, y: 540, cursorType: "default" },
  {
    frame: 216,
    x: 1290,
    y: 52,
    click: true,
    pauseBeforeClick: 5,
    pauseAfterClick: 5,
    curveOffset: -16,
    overshoot: true,
    cursorType: "pointer",
  },
  { frame: 255, x: 740, y: 380, curveOffset: 12, cursorType: "default" },
  { frame: 280, x: 640, y: 420, cursorType: "default" },
  { frame: 299, x: 660, y: 430, cursorType: "default" },
];

// S02: Layers come on (Multi-trade layers toggled in left sidebar)
export const S02_SEGMENTS: CameraSegment[] = [
  { frame: 0, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 30, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 70, camX: 460, camY: 380, scale: 1.40, deadZoneRadiusX: 160, deadZoneRadiusY: 140, settle: true },
  { frame: 255, camX: 460, camY: 380, scale: 1.40, deadZoneRadiusX: 160, deadZoneRadiusY: 140 },
  { frame: 295, camX: 680, camY: 420, scale: 1.38, deadZoneRadiusX: 150, deadZoneRadiusY: 110, settle: true },
  { frame: 329, camX: 700, camY: 430, scale: 1.28 },
];

export const S02_WAYPOINTS: PointerWaypoint[] = [
  { frame: 0, x: 280, y: 200, cursorType: "default" },
  // Toggle Tents off
  { frame: 45, x: 27, y: 227, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Stage off
  { frame: 80, x: 27, y: 295, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Power off
  { frame: 115, x: 27, y: 362, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Catering off
  { frame: 150, x: 27, y: 421, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Tents back on
  { frame: 190, x: 27, y: 227, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Stage back on
  { frame: 225, x: 27, y: 295, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Power back on
  { frame: 260, x: 27, y: 362, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Glide across into active site plan canvas
  { frame: 295, x: 580, y: 390, curveOffset: 12, cursorType: "default" },
  { frame: 329, x: 680, y: 420, cursorType: "default" },
];

// S05: The Wi-Fi and network layer is added and measured
export const S05_SEGMENTS: CameraSegment[] = [
  { frame: 0, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 30, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  // Push into modal dialog
  { frame: 65, camX: 720, camY: 440, scale: 1.38, deadZoneRadiusX: 160, deadZoneRadiusY: 120, settle: true },
  { frame: 155, camX: 720, camY: 440, scale: 1.38, deadZoneRadiusX: 160, deadZoneRadiusY: 120 },
  // Reframe to Measure tool on toolbar
  { frame: 195, camX: 580, camY: 280, scale: 1.40, deadZoneRadiusX: 140, deadZoneRadiusY: 100, settle: true },
  // Reframe to concourse measure line
  { frame: 235, camX: 640, camY: 390, scale: 1.38, deadZoneRadiusX: 160, deadZoneRadiusY: 120 },
  { frame: 275, camX: 640, camY: 390, scale: 1.38, deadZoneRadiusX: 160, deadZoneRadiusY: 120 },
  // Ease back out
  { frame: 309, camX: 660, camY: 400, scale: 1.26 },
];

export const S05_TYPING_SCHEDULE = generateTypingSchedule(72, "Wi-Fi and network", 28, 30);

export const S05_WAYPOINTS: PointerWaypoint[] = [
  { frame: 0, x: 280, y: 200, cursorType: "default" },
  // Click Add Layer button on toolbar
  { frame: 45, x: 177, y: 148, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "pointer" },
  // Focus into layer name input in modal
  { frame: 68, x: 580, y: 470, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "text" },
  // Dwell while typing (frame 72 to 142)
  { frame: 142, x: 582, y: 471, cursorType: "text" },
  // Click Add my layer submit button
  { frame: 162, x: 920, y: 525, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "pointer" },
  // Move to Measure tool button on toolbar
  { frame: 198, x: 410, y: 148, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "pointer" },
  // Click first measure point on concourse
  { frame: 232, x: 520, y: 360, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Glide across concourse to second point
  { frame: 255, x: 640, y: 390, curveOffset: -10, cursorType: "pointer" },
  // Click second measure point
  { frame: 275, x: 760, y: 420, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  { frame: 309, x: 740, y: 410, cursorType: "default" },
];

// S07: Indoors a table is checked (Grand Ballroom #plan/indoor)
export const S07_SEGMENTS: CameraSegment[] = [
  { frame: 0, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 25, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  // Push in on Indoor plan switch
  { frame: 55, camX: 640, camY: 360, scale: 1.38, deadZoneRadiusX: 150, deadZoneRadiusY: 110, settle: true },
  // Table selection and inspector card
  { frame: 95, camX: 800, camY: 460, scale: 1.40, deadZoneRadiusX: 150, deadZoneRadiusY: 120, settle: true },
  { frame: 125, camX: 800, camY: 460, scale: 1.40, deadZoneRadiusX: 150, deadZoneRadiusY: 120 },
  // Reframe to indoor layer list toggles
  { frame: 165, camX: 520, camY: 460, scale: 1.38, deadZoneRadiusX: 150, deadZoneRadiusY: 120, settle: true },
  { frame: 199, camX: 560, camY: 450, scale: 1.26 },
];

export const S07_WAYPOINTS: PointerWaypoint[] = [
  { frame: 0, x: 420, y: 200, cursorType: "default" },
  // Click Indoor tab
  { frame: 40, x: 336, y: 148, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "pointer" },
  // Select banquet table in center
  { frame: 85, x: 640, y: 420, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "pointer" },
  // Toggle Stage AV layer
  { frame: 125, x: 27, y: 379, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  // Toggle Egress layer
  { frame: 160, x: 27, y: 624, click: true, pauseBeforeClick: 4, pauseAfterClick: 4, cursorType: "pointer" },
  { frame: 185, x: 600, y: 410, curveOffset: 10, cursorType: "default" },
  { frame: 199, x: 600, y: 410, cursorType: "default" },
];

// S10: Overview readiness & message releases catering (#overview)
export const S10_SEGMENTS: CameraSegment[] = [
  { frame: 0, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  { frame: 45, camX: 720, camY: 450, scale: 0.74, deadZoneRadiusX: 180, deadZoneRadiusY: 130 },
  // Push in to People + messages thread
  { frame: 95, camX: 980, camY: 620, scale: 1.40, deadZoneRadiusX: 160, deadZoneRadiusY: 130, settle: true },
  { frame: 220, camX: 980, camY: 620, scale: 1.40, deadZoneRadiusX: 160, deadZoneRadiusY: 130 },
  // Ease back out
  { frame: 259, camX: 980, camY: 620, scale: 1.28 },
];

export const S10_TYPING_SCHEDULE = generateTypingSchedule(104, "Frame handover signed. Releasing catering.", 28, 30);

export const S10_WAYPOINTS: PointerWaypoint[] = [
  { frame: 0, x: 480, y: 280, cursorType: "default" },
  { frame: 35, x: 520, y: 320, cursorType: "default" },
  { frame: 65, x: 540, y: 340, cursorType: "default" },
  // Move down to message thread reply box
  { frame: 98, x: 980, y: 801, click: true, pauseBeforeClick: 4, pauseAfterClick: 6, cursorType: "text" },
  // Dwell while typing reply
  { frame: 192, x: 982, y: 802, cursorType: "text" },
  // Click Reply button
  { frame: 210, x: 1220, y: 801, click: true, pauseBeforeClick: 4, pauseAfterClick: 5, cursorType: "pointer" },
  { frame: 235, x: 1140, y: 810, cursorType: "default" },
  { frame: 259, x: 1100, y: 820, cursorType: "default" },
];

export const BASEPLOT_SHOTS: Record<string, ShotBeatDefinition> = {
  S01: {
    id: "S01",
    frames: 300,
    fps: 30,
    route: "#home",
    seed: 1.0,
    proofFrames: [0, 45, 120, 180, 230, 290],
    baseRotX: 5.6,
    baseRotY: -2.2,
    cameraSegments: S01_SEGMENTS,
    waypoints: S01_WAYPOINTS,
  },
  S02: {
    id: "S02",
    frames: 330,
    fps: 30,
    route: "#plan",
    seed: 2.0,
    proofFrames: [0, 30, 80, 150, 240, 315],
    baseRotX: 4.8,
    baseRotY: 1.8,
    cameraSegments: S02_SEGMENTS,
    waypoints: S02_WAYPOINTS,
  },
  S05: {
    id: "S05",
    frames: 310,
    fps: 30,
    route: "#plan",
    seed: 5.0,
    proofFrames: [0, 30, 90, 140, 230, 295],
    baseRotX: 6.0,
    baseRotY: -1.5,
    cameraSegments: S05_SEGMENTS,
    waypoints: S05_WAYPOINTS,
    typingSchedule: S05_TYPING_SCHEDULE,
  },
  S07: {
    id: "S07",
    frames: 200,
    fps: 30,
    route: "#plan",
    seed: 7.0,
    proofFrames: [0, 25, 60, 95, 135, 185],
    baseRotX: 5.0,
    baseRotY: 2.2,
    cameraSegments: S07_SEGMENTS,
    waypoints: S07_WAYPOINTS,
  },
  S10: {
    id: "S10",
    frames: 260,
    fps: 30,
    route: "#overview",
    seed: 10.0,
    proofFrames: [0, 35, 70, 120, 180, 245],
    baseRotX: 5.8,
    baseRotY: -2.0,
    cameraSegments: S10_SEGMENTS,
    waypoints: S10_WAYPOINTS,
    typingSchedule: S10_TYPING_SCHEDULE,
  },
};
