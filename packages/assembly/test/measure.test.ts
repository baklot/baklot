import { describe, expect, test } from "bun:test";
import { joinFrames, parseScdet, parseSignalstats, summarizeJoins } from "../src/program/measure.ts";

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
  /** Shots of the given lengths joined by cuts, as the picture spec the plan carries. */
  function cutPicture(lengths: readonly number[]) {
    return { items: lengths.map((length) => ({ inFrame: 0, outFrame: length })), joins: lengths.slice(1).map(() => ({ method: "cut", frames: 0 })) };
  }

  test("a join with a low score is reported with its score, not dropped", () => {
    // Shots of 40 frames: the cut at frame 40 starts a new scene, and the cut at frame 80 stays in the same place.
    const scores = Array.from({ length: 119 }, (_, index) => ({ frame: index + 1, score: index + 1 === 40 ? 45 : 0.5 }));
    const summary = summarizeJoins(scores, joinFrames(cutPicture([40, 40, 40])));
    expect(summary?.joins).toEqual([
      { after: 0, frame: 40, frames: 0, score: 45 },
      { after: 1, frame: 80, frames: 0, score: 0.5 },
    ]);
    expect(summary?.changes).toBe(1);
  });

  test("a dissolve starts its join where its overlap starts, and keeps the highest score across it", () => {
    const picture = { items: [{ inFrame: 0, outFrame: 40 }, { inFrame: 0, outFrame: 40 }], joins: [{ method: "dissolve", frames: 10 }] };
    expect(joinFrames(picture)).toEqual([{ after: 0, frame: 30, frames: 10 }]);
    const scores = Array.from({ length: 79 }, (_, index) => ({ frame: index + 1, score: index + 1 === 34 ? 22 : 1 }));
    expect(summarizeJoins(scores, joinFrames(picture))?.joins).toEqual([{ after: 0, frame: 30, frames: 10, score: 22 }]);
  });

  test("a join that no score covers refuses the summary", () => {
    expect(summarizeJoins([], joinFrames(cutPicture([40, 40])))).toBeNull();
  });

  test("a forty-minute cut at 60 fps keeps every join's score, and stays under the record limit", () => {
    // 2,000 shots of 72 frames: 144,000 frames, one scene score each, and 1,999 cuts.
    const frames = 144_000;
    const stderr = Array.from({ length: frames }, (_, index) => `frame:${index} pts:${index} pts_time:${(index / 60).toFixed(4)}\nlavfi.scd.score=${((index * 37) % 1000) / 40}`).join("\n");
    const scores = parseScdet(stderr);
    const summary = summarizeJoins(scores, joinFrames(cutPicture(Array.from({ length: 2000 }, () => 72))));
    expect(summary?.joins).toHaveLength(1999);
    expect(summary?.joins[0]).toEqual({ after: 0, frame: 72, frames: 0, score: ((72 * 37) % 1000) / 40 });
    expect(summary?.joins.at(-1)).toEqual({ after: 1998, frame: 143_928, frames: 0, score: ((143_928 * 37) % 1000) / 40 });
    expect(summary?.peaks).toHaveLength(200);
    expect(Buffer.byteLength(JSON.stringify(summary), "utf8")).toBeLessThan(256 * 1024);
  });
});

describe("the scene scores", () => {
  test("each score line is one frame, in order, in the form scdet prints without frame headers", () => {
    const stderr = "[Parsed_metadata_2 @ 0x1] lavfi.scd.score=0.000\n[Parsed_metadata_2 @ 0x1] lavfi.scd.score=48.047\n[Parsed_metadata_2 @ 0x1] lavfi.scd.score=1.5e-05\n";
    expect(parseScdet(stderr)).toEqual([{ frame: 0, score: 0 }, { frame: 1, score: 48.047 }, { frame: 2, score: 0.000015 }]);
  });
});
