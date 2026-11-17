import { describe, expect, test } from "bun:test";
import { MEDIA_RANGE_CAP, parseMediaRange } from "../server/media-range.ts";

describe("media byte ranges", () => {
  test("parses one bounded, open-ended or suffix range and clamps at the object", () => {
    expect(parseMediaRange(undefined, 10)).toBeNull();
    expect(parseMediaRange("bytes=2-5", 10)).toEqual({ start: 2, end: 5 });
    expect(parseMediaRange("bytes=8-", 10)).toEqual({ start: 8, end: 9 });
    expect(parseMediaRange("bytes=-3", 10)).toEqual({ start: 7, end: 9 });
    expect(parseMediaRange("bytes=7-200", 10)).toEqual({ start: 7, end: 9 });
    expect(parseMediaRange("bytes=-100", 10)).toEqual({ start: 0, end: 9 });
    expect(parseMediaRange("bytes=0-0", 1)).toEqual({ start: 0, end: 0 });
    expect(parseMediaRange(`bytes=0-${"9".repeat(400)}`, 10)).toEqual({ start: 0, end: 9 });
    expect(parseMediaRange(`bytes=-${"9".repeat(400)}`, 10)).toEqual({ start: 0, end: 9 });
  });

  test("caps every range at four MiB, including a suffix at the end", () => {
    const size = 8 * 1024 * 1024;
    expect(parseMediaRange("bytes=0-", size)).toEqual({ start: 0, end: MEDIA_RANGE_CAP - 1 });
    expect(parseMediaRange(`bytes=5-${size}`, size)).toEqual({ start: 5, end: MEDIA_RANGE_CAP + 4 });
    expect(parseMediaRange(`bytes=-${size}`, size)).toEqual({ start: size - MEDIA_RANGE_CAP, end: size - 1 });
  });

  test("rejects malformed, unsatisfiable, reversed, multiple and unsafe ranges", () => {
    for (const value of ["", "bytes=-", "bytes=5-2", "bytes=0-1,4-5", "bytes=10-", "bytes=11-12",
      "bytes=-0", "bytes=a-1", "bytes=1-b", "bytes=+1-2", "bytes=1--2", "items=0-1", "bytes =0-1",
      "bytes=0-1 ", "bytes=9007199254740992-"]) {
      expect(parseMediaRange(value, 10)).toBe("invalid");
    }
    for (const size of [0, -1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(parseMediaRange("bytes=0-", size)).toBe("invalid");
    }
  });
});
