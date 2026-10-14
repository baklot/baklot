/**
 * Ported from display-dev/product-film (https://github.com/display-dev/product-film)
 * Licensed under the MIT License:
 * Copyright (c) 2024 display-dev
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */

export interface CameraKeyframe {
  readonly frame: number;
  readonly camX: number;
  readonly camY: number;
  readonly rotX: number;
  readonly rotY: number;
  readonly scale: number;
  readonly motionBlurX?: number;
  readonly motionBlurY?: number;
}

export interface CameraSegment {
  readonly frame: number;
  readonly camX: number;
  readonly camY: number;
  readonly scale: number;
  readonly deadZoneRadiusX?: number;
  readonly deadZoneRadiusY?: number;
  readonly settle?: boolean;
}

export type CursorType = "default" | "pointer" | "text";

export interface PointerWaypoint {
  readonly frame: number;
  readonly x: number;
  readonly y: number;
  readonly click?: boolean;
  readonly pauseBeforeClick?: number;
  readonly pauseAfterClick?: number;
  readonly curveOffset?: number;
  readonly overshoot?: boolean;
  readonly cursorType?: CursorType;
}

export interface PointerState {
  readonly x: number;
  readonly y: number;
  readonly clicking: boolean;
  readonly pressScale: number;
  readonly pulseScale: number;
  readonly pulseOpacity: number;
  readonly cursorType: CursorType;
}

export interface KeystrokeEvent {
  readonly frame: number;
  readonly char: string;
  readonly textSoFar: string;
}

export interface ShotBeatDefinition {
  readonly id: string;
  readonly frames: number;
  readonly fps: number;
  readonly route: string;
  readonly seed: number;
  readonly proofFrames: readonly number[];
  readonly baseRotX: number;
  readonly baseRotY: number;
  readonly cameraSegments: readonly CameraSegment[];
  readonly waypoints: readonly PointerWaypoint[];
  readonly typingSchedule?: readonly KeystrokeEvent[];
}

export interface PointerRestAudit {
  readonly startSec: number;
  readonly endSec: number;
  readonly durationSec: number;
  readonly targetId?: string;
  readonly isTypingOrHold: boolean;
}

export interface HoldMovementAudit {
  readonly holdSec: number;
  readonly movedPixels: number;
  readonly isMoving: boolean;
}

export interface SpikeAudit {
  readonly elementId: string;
  readonly timeSec: number;
  readonly property: "x" | "y" | "width" | "height" | "opacity" | "text";
  readonly deviation: number;
}

export interface StatelessSeekAudit {
  readonly elementId: string;
  readonly timeSec: number;
  readonly expectedText: string;
  readonly actualText: string;
}

export interface MotionAuditResult {
  readonly shotId: string;
  readonly durationSec: number;
  readonly totalFrames: number;
  readonly rests: readonly PointerRestAudit[];
  readonly holdFreezes: readonly HoldMovementAudit[];
  readonly spikes: readonly SpikeAudit[];
  readonly seekDrifts: readonly StatelessSeekAudit[];
  readonly passed: boolean;
}
