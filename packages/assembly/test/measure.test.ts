import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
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
    const output = Array.from({ length: frames }, (_, index) => `frame:${index} pts:${index} pts_time:${(index / 60).toFixed(4)}\nlavfi.scd.score=${((index * 37) % 1000) / 40}`).join("\n");
    const scores = parseScdet(output, frames) ?? [];
    expect(scores).toHaveLength(frames);
    const summary = summarizeJoins(scores, joinFrames(cutPicture(Array.from({ length: 2000 }, () => 72))));
    expect(summary?.joins).toHaveLength(1999);
    expect(summary?.joins[0]).toEqual({ after: 0, frame: 72, frames: 0, score: ((72 * 37) % 1000) / 40 });
    expect(summary?.joins.at(-1)).toEqual({ after: 1998, frame: 143_928, frames: 0, score: ((143_928 * 37) % 1000) / 40 });
    expect(summary?.peaks).toHaveLength(200);
    expect(Buffer.byteLength(JSON.stringify(summary), "utf8")).toBeLessThan(256 * 1024);
  });
});

describe("the scene scores", () => {
  /** scdet's stdout for the renderer's two-take cut (frames 0 to 29 from one take, 30 to 59 from the next), per ffmpeg build. */
  const printed = (version: string): string => readFileSync(new URL(`./fixtures/scdet/ffmpeg-${version}-two-takes.stdout`, import.meta.url), "utf8");
  const cut = joinFrames({ items: [{ inFrame: 0, outFrame: 30 }, { inFrame: 0, outFrame: 30 }], joins: [{ method: "cut", frames: 0 }] });

  test("ffmpeg 8.1 prints a frame header and one score per frame, and the cut scores where the second take starts", () => {
    const scores = parseScdet(printed("8.1.2"), 60);
    expect(scores?.slice(29, 32)).toEqual([{ frame: 29, score: 0 }, { frame: 30, score: 5.469 }, { frame: 31, score: 1.172 }]);
    expect(summarizeJoins(scores ?? [], cut)?.joins).toEqual([{ after: 0, frame: 30, frames: 0, score: 5.469 }]);
  });

  test("ffmpeg 7.1 prints the same stdout for the same cut, and reads to the same scores", () => {
    expect(printed("7.1.5")).toBe(printed("8.1.2"));
    expect(parseScdet(printed("7.1.5"), 60)).toEqual(parseScdet(printed("8.1.2"), 60));
  });

  test("a score line with no frame header takes its place in the output", () => {
    const headerless = printed("8.1.2").split("\n").filter((line) => !line.startsWith("frame:")).join("\n");
    expect(parseScdet(headerless, 60)).toEqual(parseScdet(printed("8.1.2"), 60));
  });

  test("refuses output with a score missing, or with one extra", () => {
    const lines = printed("8.1.2").split("\n");
    const first = lines.findIndex((line) => line.startsWith("lavfi.scd.score="));
    expect(parseScdet(lines.filter((_, index) => index !== first).join("\n"), 60)).toBeNull();
    expect(parseScdet([...lines, ...lines.slice(first - 1, first + 1)].join("\n"), 60)).toBeNull();
  });

  test("refuses frame headers that skip a number or repeat one", () => {
    expect(parseScdet(printed("8.1.2").replace(/^frame:31\s+pts:/m, "frame:32 pts:"), 60)).toBeNull();
    expect(parseScdet(printed("8.1.2").replace(/^frame:31\s+pts:/m, "frame:30 pts:"), 60)).toBeNull();
  });

  test("refuses output with a log prefix, which is not the declared command's stream", () => {
    const prefixed = printed("8.1.2").split("\n").map((line) => (line === "" ? line : `[Parsed_metadata_1 @ 0x1] ${line}`)).join("\n");
    expect(parseScdet(prefixed, 60)).toBeNull();
  });
});
