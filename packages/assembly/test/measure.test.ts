import { describe, expect, test } from "bun:test";
import { parseScdet, parseSignalstats, summarizeJoins } from "../src/program/measure.ts";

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

describe("the join summary", () => {
  test("a forty-minute cut at 60 fps keeps a summary far under the outcome limits", () => {
    // 144,000 frames, each printed as the scdet filter prints them on stderr.
    const frames = 40 * 60 * 60;
    const stderr = Array.from({ length: frames }, (_, index) => `frame:${index} pts:${index} pts_time:${(index / 60).toFixed(4)}\nlavfi.scd.score=${((index * 37) % 1000) / 40}`).join("\n");
    const scores = parseScdet(stderr);
    expect(scores).toHaveLength(frames);
    const summary = summarizeJoins(scores);
    expect(summary.frames).toBe(frames);
    expect(summary.peaks).toHaveLength(200);
    const peakFrames = summary.peaks.map((peak) => peak.frame);
    expect(peakFrames).toEqual([...peakFrames].sort((a, b) => a - b));
    expect(summary.changes).toBeGreaterThan(0);
    expect(Buffer.byteLength(JSON.stringify(summary), "utf8")).toBeLessThan(16 * 1024);
  });
});
