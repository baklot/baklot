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

import type { Page } from "playwright";
import type {
  HoldMovementAudit,
  MotionAuditResult,
  PointerRestAudit,
  SpikeAudit,
  StatelessSeekAudit,
} from "./types.ts";

export interface RunMotionAuditOptions {
  readonly shotId: string;
  readonly page: Page;
  readonly setupShot: (page: Page, shotId: string) => Promise<void>;
  readonly totalFrames: number;
  readonly fps: number;
  readonly plannedHolds?: readonly number[];
  readonly sampleFramesCount?: number;
}

/**
 * Audits a rendered beat for defects ported from display-dev/product-film:
 * 1. Pointer rests >= 0.25s
 * 2. Holds that freeze a moving pointer (velocity > 1px in 0.06s before hold)
 * 3. One-frame jumps/spikes in position, dimensions, opacity, or text
 * 4. Stateless seek invariance (sequential seeking vs fresh load direct seek)
 */
export async function runMotionAudit(options: RunMotionAuditOptions): Promise<MotionAuditResult> {
  const { shotId, page, setupShot, totalFrames, fps, plannedHolds = [] } = options;
  const durationSec = totalFrames / fps;

  await setupShot(page, shotId);
  await page.waitForLoadState("domcontentloaded");

  // Run sequential timeline evaluation and collect geometry/pointer telemetry
  const evalData = await page.evaluate(
    ({ n, fps }) => {
      const ptrTrack: Array<{ x: number; y: number; opacity: number } | null> = [];
      const trackedElements = Array.from(document.querySelectorAll("#pf-cam [id], #stage [id]")).filter(
        (el) => el.id !== "pf-ptr" && !el.id.startsWith("c-"),
      );
      const elementTelemetry: Array<
        Array<{ x: number; y: number; width: number; height: number; opacity: number; text: string } | null>
      > = trackedElements.map(() => []);

      const snapMap: Record<number, Array<{ id: string; text: string }>> = {};
      const snapInterval = Math.max(1, Math.floor(n / 16));

      const seekFn = (window as unknown as { seekBeatFrame?: (f: number) => void }).seekBeatFrame;

      for (let i = 0; i < n; i++) {
        if (typeof seekFn === "function") {
          seekFn(i);
        }

        // Pointer telemetry
        const ptrEl = document.getElementById("pf-ptr");
        if (ptrEl && ptrEl.style.display !== "none") {
          const style = ptrEl.style.transform || "";
          const match = /translate\(([-\d.e]+)px,\s*([-\d.e]+)px\)/.exec(style);
          if (match) {
            ptrTrack.push({
              x: parseFloat(match[1]!),
              y: parseFloat(match[2]!),
              opacity: parseFloat(ptrEl.style.opacity || "1"),
            });
          } else {
            ptrTrack.push(null);
          }
        } else {
          ptrTrack.push(null);
        }

        // Snapshots for stateless seek comparison
        if (i % snapInterval === 0) {
          snapMap[i] = trackedElements
            .filter((e) => (e as HTMLElement).offsetParent !== null)
            .map((e) => ({
              id: e.id,
              text: (e.textContent || "").trim().slice(0, 100),
            }));
        }

        // Element bounding telemetry
        trackedElements.forEach((el, elIdx) => {
          const b = el.getBoundingClientRect();
          const cs = window.getComputedStyle(el);
          const isVis = b.width > 0 && b.height > 0 && cs.visibility !== "hidden" && cs.display !== "none";
          if (isVis) {
            elementTelemetry[elIdx]!.push({
              x: b.x + b.width / 2,
              y: b.y + b.height / 2,
              width: b.width,
              height: b.height,
              opacity: parseFloat(cs.opacity || "1"),
              text: el.childElementCount === 0 ? (el.textContent || "").trim() : "",
            });
          } else {
            elementTelemetry[elIdx]!.push(null);
          }
        });
      }

      return {
        ptrTrack,
        trackedIds: trackedElements.map((e) => e.id),
        elementTelemetry,
        snapMap,
      };
    },
    { n: totalFrames, fps },
  );

  // 1. Analyze pointer rests >= 0.25s
  const rests: PointerRestAudit[] = [];
  let restStartFrame: number | null = null;
  for (let i = 1; i < totalFrames; i++) {
    const a = evalData.ptrTrack[i - 1];
    const b = evalData.ptrTrack[i];
    const isStationary =
      a !== null &&
      b !== null &&
      a !== undefined &&
      b !== undefined &&
      a.opacity > 0.5 &&
      b.opacity > 0.5 &&
      Math.hypot(b.x - a.x, b.y - a.y) < 0.35;

    if (isStationary && restStartFrame === null) {
      restStartFrame = i - 1;
    } else if (!isStationary && restStartFrame !== null) {
      const restDuration = (i - 1 - restStartFrame) / fps;
      if (restDuration >= 0.25) {
        rests.push({
          startSec: restStartFrame / fps,
          endSec: (i - 1) / fps,
          durationSec: restDuration,
          isTypingOrHold: restDuration > 0.5,
        });
      }
      restStartFrame = null;
    }
  }

  // 2. Holds that freeze moving pointer
  const holdFreezes: HoldMovementAudit[] = [];
  for (const holdFrame of plannedHolds) {
    if (holdFrame > 2 && holdFrame < totalFrames) {
      const pPre = evalData.ptrTrack[holdFrame - 2];
      const pHold = evalData.ptrTrack[holdFrame];
      if (pPre && pHold) {
        const moved = Math.hypot(pHold.x - pPre.x, pHold.y - pPre.y);
        holdFreezes.push({
          holdSec: holdFrame / fps,
          movedPixels: moved,
          isMoving: moved > 1.0,
        });
      }
    }
  }

  // 3. One-frame spikes / jumps
  const spikes: SpikeAudit[] = [];
  evalData.elementTelemetry.forEach((telemetry, elIdx) => {
    const elId = evalData.trackedIds[elIdx]!;
    for (let i = 1; i < totalFrames - 1; i++) {
      const a = telemetry[i - 1];
      const m = telemetry[i];
      const z = telemetry[i + 1];
      if (!a || !m || !z) continue;

      // Coordinate deviation from linear interpolation of neighbors
      const checkDev = (valA: number, valM: number, valZ: number, threshold: number) => {
        const interp = (valA + valZ) / 2;
        const dev = Math.abs(valM - interp);
        const neighborDelta = Math.abs(valA - valZ);
        return dev >= Math.max(threshold, 3 * neighborDelta);
      };

      if (checkDev(a.x, m.x, z.x, 3.0)) {
        spikes.push({ elementId: elId, timeSec: i / fps, property: "x", deviation: m.x - a.x });
      }
      if (checkDev(a.y, m.y, z.y, 3.0)) {
        spikes.push({ elementId: elId, timeSec: i / fps, property: "y", deviation: m.y - a.y });
      }
      if (checkDev(a.width, m.width, z.width, 3.0)) {
        spikes.push({ elementId: elId, timeSec: i / fps, property: "width", deviation: m.width - a.width });
      }
      if (checkDev(a.height, m.height, z.height, 3.0)) {
        spikes.push({ elementId: elId, timeSec: i / fps, property: "height", deviation: m.height - a.height });
      }
      if (checkDev(a.opacity, m.opacity, z.opacity, 0.25)) {
        spikes.push({ elementId: elId, timeSec: i / fps, property: "opacity", deviation: m.opacity - a.opacity });
      }
      if (a.text && z.text && a.text === z.text && m.text !== a.text) {
        spikes.push({ elementId: elId, timeSec: i / fps, property: "text", deviation: 1 });
      }
    }
  });

  // 4. Stateless seek verification
  const seekDrifts: StatelessSeekAudit[] = [];
  const framesToTest = Object.keys(evalData.snapMap)
    .map(Number)
    .slice(0, 8);

  for (const testFrame of framesToTest) {
    const expected = evalData.snapMap[testFrame] ?? [];
    // Reload page from scratch
    await setupShot(page, shotId);
    await page.waitForLoadState("domcontentloaded");

    const directSeekState = await page.evaluate(
      ({ f }) => {
        const seekFn = (window as unknown as { seekBeatFrame?: (f: number) => void }).seekBeatFrame;
        if (typeof seekFn === "function") {
          seekFn(f);
        }
        const trackedElements = Array.from(document.querySelectorAll("#pf-cam [id], #stage [id]")).filter(
          (el) => el.id !== "pf-ptr" && !el.id.startsWith("c-"),
        );
        return trackedElements
          .filter((e) => (e as HTMLElement).offsetParent !== null)
          .map((e) => ({
            id: e.id,
            text: (e.textContent || "").trim().slice(0, 100),
          }));
      },
      { f: testFrame },
    );

    const directMap = new Map(directSeekState.map((item) => [item.id, item.text]));
    for (const exp of expected) {
      const actText = directMap.get(exp.id);
      if (actText !== undefined && actText !== exp.text) {
        seekDrifts.push({
          elementId: exp.id,
          timeSec: testFrame / fps,
          expectedText: exp.text,
          actualText: actText,
        });
      }
    }
  }

  const badFreezes = holdFreezes.filter((h) => h.isMoving).length;
  const badSpikes = spikes.length;
  const badDrifts = seekDrifts.length;
  const passed = badFreezes === 0 && badSpikes === 0 && badDrifts === 0;

  return {
    shotId,
    durationSec,
    totalFrames,
    rests,
    holdFreezes,
    spikes,
    seekDrifts,
    passed,
  };
}
