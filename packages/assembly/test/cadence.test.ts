import { describe, expect, test } from "bun:test";
import { computeCadence, computeResolveCover } from "../src/remotion/cadence.ts";

/**
 * A cut that stops at its last frame reads as a dropped connection. These assert
 * the property that matters: at the FINAL RENDERED FRAME, which is
 * totalFrames - 1, both the mix and the picture have already resolved.
 */
describe("cadence", () => {
  const TOTAL = 1800;
  const RESOLVE = 34;

  test("holds full presence through the body", () => {
    expect(computeCadence(900, TOTAL, RESOLVE)).toBe(1);
    expect(computeResolveCover(900, TOTAL, RESOLVE)).toBe(0);
  });

  test("audio has fallen silent by the final rendered frame", () => {
    expect(computeCadence(TOTAL - 1, TOTAL, RESOLVE)).toBe(0);
  });

  test("picture is fully covered by the final rendered frame", () => {
    expect(computeResolveCover(TOTAL - 1, TOTAL, RESOLVE)).toBe(1);
  });

  test("resolution is monotonic, never bouncing back up", () => {
    let prevAudio = Infinity;
    let prevCover = -Infinity;
    for (let f = TOTAL - RESOLVE - 6; f < TOTAL; f++) {
      const a = computeCadence(f, TOTAL, RESOLVE);
      const c = computeResolveCover(f, TOTAL, RESOLVE);
      expect(a).toBeLessThanOrEqual(prevAudio + 1e-9);
      expect(c).toBeGreaterThanOrEqual(prevCover - 1e-9);
      prevAudio = a;
      prevCover = c;
    }
  });

  test("picture and mix resolve together rather than one before the other", () => {
    // Midway through the tail both should be partially resolved, not one finished.
    const mid = TOTAL - Math.round(RESOLVE / 2) - 4;
    const audio = computeCadence(mid, TOTAL, RESOLVE);
    const cover = computeResolveCover(mid, TOTAL, RESOLVE);
    expect(audio).toBeGreaterThan(0);
    expect(audio).toBeLessThan(1);
    expect(cover).toBeGreaterThan(0);
    expect(cover).toBeLessThan(1);
    // They track each other: cover rises as audio falls, to within a tolerance.
    expect(Math.abs(1 - audio - cover)).toBeLessThan(0.2);
  });

  test("establishes from silence at the head", () => {
    expect(computeCadence(0, TOTAL, RESOLVE)).toBe(0);
    expect(computeCadence(12, TOTAL, RESOLVE)).toBe(1);
  });
});
