import { describe, expect, test } from "bun:test";
import { selectedShot } from "../web/l-prod/aside.ts";

const SHOT = (shotId: string) => ({ shotId, still: null, contract: [], checks: [], read: null, stamp: "pending", word: "Not started", line: "Waits for its take.", tries: "0 of 2 tries used" }) as const;
const SHOTS = [SHOT("SH01"), SHOT("SH02")];

describe("Shot review's aside", () => {
  test("a selected clip names its shot by the clip's item id on the takes reel", () => {
    expect(selectedShot({ kind: "timeline", track: "V1", item: "SH02", itemLabel: "SH02" }, SHOTS)?.shotId).toBe("SH02");
  });

  test("no selection, a selection of no clip, and a clip of a shot the block does not carry show the empty aside", () => {
    expect(selectedShot(null, SHOTS)).toBeNull();
    expect(selectedShot({ kind: "timeline", track: "V1", item: null }, SHOTS)).toBeNull();
    expect(selectedShot({ kind: "timeline", track: "A1", item: "line-1" }, SHOTS)).toBeNull();
    expect(selectedShot({ kind: "region", item: "SH01" }, SHOTS)).toBeNull();
    expect(selectedShot("SH01", SHOTS)).toBeNull();
  });
});
