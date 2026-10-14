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

import type { CameraKeyframe, CameraSegment } from "./types.ts";

/**
 * Exact analytical 3D perspective projection matching CSS 3D transform on 1440x900 plane.
 * Projects world coordinates (u, v) on the UI plane to 1280x720 stage screen coordinates.
 */
export function projectCorner(
  u: number,
  v: number,
  cam: { camX: number; camY: number; rotX: number; rotY: number; scale: number },
  D = 2200,
): { x: number; y: number } {
  const x0 = u - 720;
  const y0 = v - 450;
  const x1 = cam.scale * x0;
  const y1 = cam.scale * y0;
  const z1 = 0;

  const radY = (cam.rotY * Math.PI) / 180;
  const x2 = x1 * Math.cos(radY) + z1 * Math.sin(radY);
  const y2 = y1;
  const z2 = -x1 * Math.sin(radY) + z1 * Math.cos(radY);

  const radX = (cam.rotX * Math.PI) / 180;
  const x3 = x2;
  const y3 = y2 * Math.cos(radX) - z2 * Math.sin(radX);
  const z3 = y2 * Math.sin(radX) + z2 * Math.cos(radX);

  const tx = -(cam.camX - 720) * cam.scale;
  const ty = -(cam.camY - 450) * cam.scale;
  const x4 = x3 + tx;
  const y4 = y3 + ty;
  const z4 = z3;

  const factor = D / (D - z4);
  return { x: 640 + x4 * factor, y: 360 + y4 * factor };
}

/**
 * Verify that all four 1280x720 viewport corners (plus safety margin) lie strictly inside projected plane quad.
 * Used to guarantee zero dark borders or uncovered canvas space when zoomed in.
 */
export function checkQuadCoverage(
  camX: number,
  camY: number,
  scale: number,
  rotX: number,
  rotY: number,
  margin = 10,
): boolean {
  const cam = { camX, camY, rotX, rotY, scale };
  const q0 = projectCorner(0, 0, cam);
  const q1 = projectCorner(1440, 0, cam);
  const q2 = projectCorner(1440, 900, cam);
  const q3 = projectCorner(0, 900, cam);

  const quad = [q0, q1, q2, q3];

  function cross(a: { x: number; y: number }, b: { x: number; y: number }, p: { x: number; y: number }) {
    return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
  }

  const c012 = cross(q0, q1, q2);
  const sign = c012 >= 0 ? 1 : -1;

  const vpCorners = [
    { x: -margin, y: -margin },
    { x: 1280 + margin, y: -margin },
    { x: 1280 + margin, y: 720 + margin },
    { x: -margin, y: 720 + margin },
  ];

  for (const p of vpCorners) {
    for (let i = 0; i < 4; i++) {
      const a = quad[i]!;
      const b = quad[(i + 1) % 4]!;
      if (cross(a, b, p) * sign < 0) {
        return false;
      }
    }
  }
  return true;
}

/**
 * Generates continuous, organic camera keyframes:
 * - Interpolated with minimum-jerk easing (10t^3 - 15t^4 + 6t^5)
 * - Dead zone around frame center: small cursor moves do NOT pull camera
 * - Settle on major moves
 * - Continuous residual drift: camera never completely stops on any frame
 * - Eased return toward base framing before cuts
 * - Directional motion blur only on genuinely fast moves
 */
export function generateCameraTrack(
  segments: readonly CameraSegment[],
  totalFrames: number,
  baseRotX: number,
  baseRotY: number,
  shotSeed: number,
  cursorTrack?: readonly { x: number; y: number }[],
): CameraKeyframe[] {
  const sortedSegs = [...segments].sort((a, b) => a.frame - b.frame);
  const track: CameraKeyframe[] = [];

  for (let f = 0; f < totalFrames; f++) {
    let segA = sortedSegs[0]!;
    let segB = sortedSegs[sortedSegs.length - 1]!;

    for (let i = 0; i < sortedSegs.length - 1; i++) {
      if (f >= sortedSegs[i]!.frame && f <= sortedSegs[i + 1]!.frame) {
        segA = sortedSegs[i]!;
        segB = sortedSegs[i + 1]!;
        break;
      }
    }

    let baseCamX = segA.camX;
    let baseCamY = segA.camY;
    let baseScale = segA.scale;

    if (segA !== segB && segB.frame > segA.frame) {
      const dur = segB.frame - segA.frame;
      const alpha = Math.max(0, Math.min(1, (f - segA.frame) / dur));
      // Minimum-jerk polynomial: 10t^3 - 15t^4 + 6t^5
      const ease = alpha * alpha * alpha * (10 + alpha * (-15 + 6 * alpha));

      baseCamX = segA.camX + (segB.camX - segA.camX) * ease;
      baseCamY = segA.camY + (segB.camY - segA.camY) * ease;
      baseScale = segA.scale + (segB.scale - segA.scale) * ease;

      // Settle on major moves (damped oscillation)
      if (segB.settle && alpha > 0.70) {
        const p = (alpha - 0.70) / 0.30;
        const dist = Math.hypot(segB.camX - segA.camX, segB.camY - segA.camY);
        const settleAmount = Math.sin(Math.PI * p) * Math.exp(-2.5 * p) * Math.min(6, dist * 0.02);
        baseCamX += ((segB.camX - segA.camX) / Math.max(1, dist)) * settleAmount;
        baseCamY += ((segB.camY - segA.camY) / Math.max(1, dist)) * settleAmount;
      }
    }

    // Dead zone around subject: small cursor moves inside dead zone do not move camera
    let deadZoneOffsetCamX = 0;
    let deadZoneOffsetCamY = 0;
    if (cursorTrack && cursorTrack.length > 0) {
      const cp = cursorTrack[Math.min(f, cursorTrack.length - 1)] ?? { x: 720, y: 450 };
      const deadRadX = segB.deadZoneRadiusX ?? 160;
      const deadRadY = segB.deadZoneRadiusY ?? 110;

      const diffX = cp.x - baseCamX;
      const diffY = cp.y - baseCamY;

      if (Math.abs(diffX) > deadRadX) {
        const excessX = diffX > 0 ? diffX - deadRadX : diffX + deadRadX;
        deadZoneOffsetCamX = excessX * 0.18;
      }
      if (Math.abs(diffY) > deadRadY) {
        const excessY = diffY > 0 ? diffY - deadRadY : diffY + deadRadY;
        deadZoneOffsetCamY = excessY * 0.18;
      }
    }

    // Continuous organic residual drift (product-film: camera never stops)
    const driftX = 2.2 * Math.sin(f * 0.016 + shotSeed * 3.1) + 1.1 * Math.cos(f * 0.033 + shotSeed * 1.7);
    const driftY = 1.6 * Math.cos(f * 0.014 + shotSeed * 2.3) + 0.8 * Math.sin(f * 0.027 + shotSeed * 4.1);
    const driftRotX = 0.22 * Math.sin(f * 0.012 + shotSeed * 1.9);
    const driftRotY = 0.30 * Math.cos(f * 0.009 + shotSeed * 2.7);

    const finalCamX = Math.round((baseCamX + deadZoneOffsetCamX + driftX) * 10) / 10;
    const finalCamY = Math.round((baseCamY + deadZoneOffsetCamY + driftY) * 10) / 10;
    const finalRotX = Math.round((baseRotX + driftRotX) * 100) / 100;
    const finalRotY = Math.round((baseRotY + driftRotY) * 100) / 100;
    const finalScale = Math.round(Math.min(1.45, baseScale) * 1000) / 1000;

    // Directional motion blur only on fast moves
    let motionBlurX = 0;
    let motionBlurY = 0;
    if (f > 0) {
      const prev = track[f - 1]!;
      const vx = finalCamX - prev.camX;
      const vy = finalCamY - prev.camY;
      const speed = Math.hypot(vx, vy);
      if (speed > 16) {
        motionBlurX = Math.min(4.0, Math.abs(vx) * 0.18);
        motionBlurY = Math.min(4.0, Math.abs(vy) * 0.18);
      }
    }

    track.push({
      frame: f,
      camX: finalCamX,
      camY: finalCamY,
      rotX: finalRotX,
      rotY: finalRotY,
      scale: finalScale,
      motionBlurX,
      motionBlurY,
    });
  }

  return track;
}
