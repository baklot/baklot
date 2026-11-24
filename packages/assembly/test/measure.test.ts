import { describe, expect, test } from "bun:test";
import { parseSignalstats } from "../src/program/measure.ts";

/** One frame's metadata as the declared metadata filter prints it on stderr. */
function frame(key: "YMIN" | "YMAX", value: number): string {
  return `frame:0 pts:0 pts_time:0\nlavfi.signalstats.${key}=${value}\n`;
}

describe("the levels parser", () => {
  test("reads the darkest and brightest luma when every frame prints both extremes", () => {
    expect(parseSignalstats(frame("YMIN", 16) + frame("YMAX", 90) + frame("YMIN", 20) + frame("YMAX", 103))).toEqual({ ymin: 16, ymax: 103 });
  });

  test("refuses output that carries only one of the two extremes", () => {
    expect(parseSignalstats(frame("YMAX", 90) + frame("YMAX", 103))).toBeNull();
    expect(parseSignalstats(frame("YMIN", 16) + frame("YMIN", 20))).toBeNull();
  });

  test("refuses output in which the two extremes do not pair up frame by frame", () => {
    expect(parseSignalstats(frame("YMIN", 16) + frame("YMAX", 90) + frame("YMIN", 20))).toBeNull();
  });
});
