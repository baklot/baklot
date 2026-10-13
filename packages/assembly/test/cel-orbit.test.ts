import { describe, expect, it } from "bun:test";
import { drawCel, holeWeight, keyGreenCel, placementMatrix, seamlessFill, type Raster } from "../src/cel-orbit.ts";

const GREEN = [0, 177, 64] as const;
const BROWN = [74, 59, 48] as const;

/** A brown disc of radius r on flat key green, with a one-pixel antialiased rim. */
function greenDrawing(width: number, height: number, r: number): Uint8Array {
  const data = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const d = Math.hypot(x - width / 2, y - height / 2);
      const a = Math.min(1, Math.max(0, r + 0.5 - d));
      for (let c = 0; c < 3; c++) data[(y * width + x) * 3 + c] = Math.round(a * (BROWN[c] ?? 0) + (1 - a) * (GREEN[c] ?? 0));
    }
  }
  return data;
}

function flat(width: number, height: number, rgb: readonly [number, number, number]): Raster {
  const data = new Uint8Array(width * height * 3);
  for (let p = 0; p < width * height; p++) for (let c = 0; c < 3; c++) data[p * 3 + c] = rgb[c] ?? 0;
  return { width, height, data };
}

describe("keyGreenCel", () => {
  it("measures the backdrop, keeps the figure opaque and unmixes the green out of its rim", () => {
    const { cel, report } = keyGreenCel(greenDrawing(200, 160, 40), 200, 160, 4);
    expect(report.background).toEqual([0, 177, 64]);
    expect(report.borderUniformity).toBe(1);
    const level = cel.levels[0];
    if (!level) throw new Error("no level");
    // Centre of the disc: fully opaque brown.
    const cx = Math.round(cel.anchorX);
    const cy = Math.round(cel.anchorY);
    const o = (cy * level.width + cx) * 4;
    expect(level.data[o + 3]).toBeCloseTo(1, 3);
    expect(Math.round(255 * (level.data[o] ?? 0))).toBe(BROWN[0]);
    // No rim pixel may come out greener than the figure is.
    for (let p = 0; p < level.width * level.height; p++) {
      const a = level.data[p * 4 + 3] ?? 0;
      if (a <= 0) continue;
      const r = (level.data[p * 4] ?? 0) / a;
      const g = (level.data[p * 4 + 1] ?? 0) / a;
      expect(g - r).toBeLessThan(0.12);
    }
  });

  it("refuses a drawing that is not on green", () => {
    const grey = flat(64, 64, [140, 140, 140]);
    expect(() => keyGreenCel(grey.data, 64, 64)).toThrow(/not a saturated green/);
  });
});

describe("drawCel", () => {
  it("lands the anchor on the placement and hides what the holdout covers", () => {
    const { cel } = keyGreenCel(greenDrawing(200, 160, 40), 200, 160, 4);
    const frame = flat(400, 300, [150, 200, 190]);
    const holdout = new Float32Array(400 * 300);
    for (let y = 0; y < 300; y++) for (let x = 0; x < 200; x++) holdout[y * 400 + x] = 1;
    const drawn = drawCel(frame, cel, { x: 200, y: 150, m: placementMatrix(0.5, 0.3) }, undefined, holdout);
    expect(drawn).not.toBeNull();
    // The right half of the disc shows, the left half sits behind the holdout.
    const right = (150 * 400 + 205) * 3;
    const left = (150 * 400 + 195) * 3;
    expect(frame.data[right]).toBe(BROWN[0]);
    expect(frame.data[left]).toBe(150);
    expect((drawn?.hidden ?? 0) / (drawn?.coverage ?? 1)).toBeGreaterThan(0.4);
  });
});

describe("seamlessFill", () => {
  it("fills a hole from a darker source without leaving a step at the seam", () => {
    const width = 160;
    const height = 120;
    // A vertical sky gradient with a dark blob in it.
    const target: Raster = { width, height, data: new Uint8Array(width * height * 3) };
    const source: Raster = { width, height, data: new Uint8Array(width * height * 3) };
    const mask = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const p = y * width + x;
        const sky = 120 + y * 0.5;
        const blob = Math.hypot(x - 80, y - 60) < 15;
        mask[p] = blob ? 1 : 0;
        for (let c = 0; c < 3; c++) {
          target.data[p * 3 + c] = Math.round(blob ? 40 : sky);
          source.data[p * 3 + c] = Math.round(sky - 12); // same gradient, exposed 12 levels darker
        }
      }
    }
    const weight = holeWeight(mask, width, height, 3, 3);
    seamlessFill(target, source, weight, { x: 40, y: 20, width: 80, height: 80 }, { dx: 0, dy: 0 }, 4, 300);
    let worst = 0;
    for (let y = 30; y < 90; y++) {
      for (let x = 50; x < 110; x++) {
        const expected = 120 + y * 0.5;
        worst = Math.max(worst, Math.abs((target.data[(y * width + x) * 3] ?? 0) - expected));
      }
    }
    expect(worst).toBeLessThan(2.5);
  });
});
