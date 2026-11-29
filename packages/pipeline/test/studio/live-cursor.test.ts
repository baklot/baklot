import { describe, expect, test } from "bun:test";
import { STUDIO_LIVE_CURSOR } from "../../../core/src/studio/live.ts";
import { liveCursorKey, openLiveCursor, sealLiveCursor } from "../../src/hosted/studio/live-cursor.ts";

const master = Buffer.from("0123456789abcdef0123456789abcdef");
const key = liveCursorKey(master, "acct-owner", "prod-one", "acct-approver");

describe("a person's cursor in a production's log", () => {
  test("is 48 characters of base64url, the same for the same position, and opens to the position it sealed", () => {
    for (const position of [0, 1, 2, 99, 100, 4_294_967_296, Number.MAX_SAFE_INTEGER]) {
      const cursor = sealLiveCursor(key, position);
      expect(cursor).toMatch(STUDIO_LIVE_CURSOR);
      expect(sealLiveCursor(key, position)).toBe(cursor);
      expect(openLiveCursor(key, cursor)).toBe(position);
    }
  });

  test("shows nothing about the position: no two positions share one, and neighbours share no ordering or prefix", () => {
    const cursors = Array.from({ length: 300 }, (_, position) => sealLiveCursor(key, position));
    expect(new Set(cursors).size).toBe(300);
    // Consecutive positions are not in order, and do not start alike: a page cannot count the entries between two cursors.
    const ordered = cursors.filter((cursor, index) => index > 0 && cursor > cursors[index - 1]!).length;
    expect(ordered).toBeGreaterThan(90);
    expect(ordered).toBeLessThan(210);
    const prefixes = new Set(cursors.map((cursor) => cursor.slice(0, 4)));
    expect(prefixes.size).toBeGreaterThan(250);
  });

  test("is good for one person in one production: another person's, another production's and another owner's are refused", () => {
    const cursor = sealLiveCursor(key, 7);
    expect(openLiveCursor(liveCursorKey(master, "acct-owner", "prod-one", "acct-screener"), cursor)).toBeNull();
    expect(openLiveCursor(liveCursorKey(master, "acct-owner", "prod-two", "acct-approver"), cursor)).toBeNull();
    expect(openLiveCursor(liveCursorKey(master, "acct-other", "prod-one", "acct-approver"), cursor)).toBeNull();
    expect(openLiveCursor(liveCursorKey(Buffer.from("fedcba9876543210fedcba9876543210"), "acct-owner", "prod-one", "acct-approver"), cursor)).toBeNull();
    // The same position seals differently for each person, so two people cannot compare what they were told.
    expect(sealLiveCursor(liveCursorKey(master, "acct-owner", "prod-one", "acct-screener"), 7)).not.toBe(cursor);
    // Fields that would run together are told apart.
    expect(sealLiveCursor(liveCursorKey(master, "a", "bc", "d"), 1)).not.toBe(sealLiveCursor(liveCursorKey(master, "ab", "c", "d"), 1));
  });

  test("refuses a cursor that was altered, cut, extended, or never sealed", () => {
    const cursor = sealLiveCursor(key, 12);
    const bytes = Buffer.from(cursor, "base64url");
    for (let index = 0; index < bytes.length; index++) {
      const flipped = Buffer.from(bytes);
      flipped[index] = flipped[index]! ^ 1;
      expect(openLiveCursor(key, flipped.toString("base64url"))).toBeNull();
    }
    for (const bad of ["", "12", cursor.slice(1), `${cursor}A`, cursor.replace(/^./, "+"), "A".repeat(48), "_".repeat(48), `${cursor.slice(0, 47)}=`]) {
      expect(openLiveCursor(key, bad)).toBeNull();
    }
  });

  test("seals only a non-negative safe integer, and needs a secret of some length", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1]) expect(() => sealLiveCursor(key, bad)).toThrow(RangeError);
    expect(() => liveCursorKey(Buffer.from("short"), "a", "b", "c")).toThrow(RangeError);
  });
});
