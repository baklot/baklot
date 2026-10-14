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

import type { CursorType, KeystrokeEvent, PointerState, PointerWaypoint } from "./types.ts";

/**
 * Calculates deterministic human cursor state on any given frame:
 * - Minimum-jerk velocity curve (10t^3 - 15t^4 + 6t^5)
 * - Biological curved trajectory arc (transverse normal offset)
 * - Overshoot and damped settle on click approach
 * - Natural pauses before click (target acquisition >= 0.05s) and after click
 * - Click press: dips to 0.84 scale over ~0.08s, releases over ~0.16s
 * - Click pulse: subtle expanding ring
 * - Sub-pixel organic hand micro-tremor (~0.2px)
 */
export function calculateHumanCursor(
  f: number,
  waypoints: readonly PointerWaypoint[],
  _fps = 30,
): PointerState {
  if (waypoints.length === 0) {
    return {
      x: 720,
      y: 450,
      clicking: false,
      pressScale: 1,
      pulseScale: 0.5,
      pulseOpacity: 0,
      cursorType: "default",
    };
  }

  let wpPrevIndex = 0;
  for (let i = 0; i < waypoints.length - 1; i++) {
    if (f >= waypoints[i]!.frame) {
      wpPrevIndex = i;
    }
  }

  const wpA = waypoints[wpPrevIndex]!;
  const wpB = waypoints[Math.min(wpPrevIndex + 1, waypoints.length - 1)]!;

  // Click animation window: 6 frames (~0.20s at 30 fps)
  const isClickingA = Boolean(wpA.click && f >= wpA.frame && f <= wpA.frame + 6);
  const isClickingB = Boolean(wpB.click && f >= wpB.frame && f <= wpB.frame + 6);
  const activeClickWp = isClickingB ? wpB : isClickingA ? wpA : null;

  let pressScale = 1.0;
  let pulseScale = 0.5;
  let pulseOpacity = 0.0;
  if (activeClickWp) {
    const elapsed = f - activeClickWp.frame;
    if (elapsed <= 2) {
      // Press down to 0.84 scale
      pressScale = 1.0 - (0.16 * elapsed) / 2;
    } else {
      // Release back to 1.0 scale
      pressScale = 0.84 + (0.16 * (elapsed - 2)) / 4;
    }
    pulseScale = 0.5 + 0.9 * (elapsed / 6);
    pulseOpacity = Math.max(0, 0.8 * (1 - elapsed / 6));
  }

  const cursorType: CursorType = wpB.cursorType ?? wpA.cursorType ?? (wpB.click ? "pointer" : "default");

  if (wpA === wpB || wpA.frame >= wpB.frame) {
    return {
      x: wpA.x,
      y: wpA.y,
      clicking: Boolean(activeClickWp),
      pressScale,
      pulseScale,
      pulseOpacity,
      cursorType,
    };
  }

  const pauseAfterA = wpA.click ? (wpA.pauseAfterClick ?? 4) + 4 : 0;
  const transitStart = wpA.frame + pauseAfterA;
  const pauseBeforeB = wpB.click ? (wpB.pauseBeforeClick ?? 5) : 0;
  const transitEnd = Math.max(transitStart + 1, wpB.frame - pauseBeforeB);

  // Microscopic hand tremor
  const tremorX = 0.22 * Math.sin(f * 0.28 + wpPrevIndex * 2.1) + 0.10 * Math.cos(f * 0.44);
  const tremorY = 0.18 * Math.cos(f * 0.24 + wpPrevIndex * 1.7) + 0.08 * Math.sin(f * 0.38);

  if (f <= transitStart) {
    return {
      x: wpA.x + tremorX,
      y: wpA.y + tremorY,
      clicking: Boolean(activeClickWp),
      pressScale,
      pulseScale,
      pulseOpacity,
      cursorType: wpA.cursorType ?? (wpA.click ? "pointer" : "default"),
    };
  }

  if (f >= transitEnd) {
    return {
      x: wpB.x + tremorX,
      y: wpB.y + tremorY,
      clicking: Boolean(activeClickWp),
      pressScale,
      pulseScale,
      pulseOpacity,
      cursorType,
    };
  }

  // Active minimum-jerk transit
  const duration = transitEnd - transitStart;
  const t = Math.max(0, Math.min(1, (f - transitStart) / duration));
  const jerkT = t * t * t * (10 + t * (-15 + 6 * t));

  const dx = wpB.x - wpA.x;
  const dy = wpB.y - wpA.y;
  const dist = Math.hypot(dx, dy);

  let curX = wpA.x + dx * jerkT;
  let curY = wpA.y + dy * jerkT;

  if (dist > 25) {
    const nx = -dy / dist;
    const ny = dx / dist;

    let curveStrength = wpB.curveOffset;
    if (curveStrength === undefined) {
      const sign = dx > 0 ? (dy < 0 ? -1 : 1) : dy > 0 ? -1 : 1;
      curveStrength = Math.min(28, Math.max(8, dist * 0.11)) * sign;
    }

    const arc = Math.sin(Math.PI * jerkT) * curveStrength;
    curX += nx * arc;
    curY += ny * arc;

    const shouldOvershoot = wpB.overshoot ?? Boolean(wpB.click && dist > 50);
    if (shouldOvershoot && t > 0.82) {
      const p = (t - 0.82) / 0.18;
      const overshootAmount = Math.sin(Math.PI * p) * Math.min(3.5, dist * 0.024);
      curX += (dx / dist) * overshootAmount;
      curY += (dy / dist) * overshootAmount;
    }
  }

  return {
    x: curX + tremorX,
    y: curY + tremorY,
    clicking: Boolean(activeClickWp),
    pressScale,
    pulseScale,
    pulseOpacity,
    cursorType,
  };
}

/**
 * Deterministic caret blink calculator:
 * Caret blinks at 2.2 Hz with 55% on duty cycle.
 */
export function calculateCaretBlink(frame: number, fps = 30): boolean {
  const tSec = frame / fps;
  const cyclePeriod = 1 / 2.2;
  const posInCycle = tSec % cyclePeriod;
  return posInCycle < cyclePeriod * 0.55;
}

/**
 * Builds deterministic keystroke schedule conforming to product-film typing speed (25-32 chars/s).
 */
export function generateTypingSchedule(
  startFrame: number,
  text: string,
  charsPerSec = 28,
  fps = 30,
): KeystrokeEvent[] {
  const events: KeystrokeEvent[] = [];
  const framesPerChar = fps / charsPerSec;
  let currentFrame = startFrame;

  for (let i = 1; i <= text.length; i++) {
    const char = text[i - 1]!;
    events.push({
      frame: Math.round(currentFrame),
      char,
      textSoFar: text.slice(0, i),
    });

    if (char === "." || char === "!" || char === "?") {
      currentFrame += framesPerChar * 2.8;
    } else if (char === " " || char === ",") {
      currentFrame += framesPerChar * 1.8;
    } else {
      currentFrame += framesPerChar * (0.85 + 0.3 * Math.sin(i * 1.7));
    }
  }

  return events;
}
