import { describe, expect, test } from "bun:test";
import { BRIDGE_ID, driveJoinsToPassage, joinsUnitStatuses, joinsWorld } from "./fixtures/joins-world.ts";

/**
 * A stitched passage through the real driver (W5-PASSAGES): SH04's still waits for SH03's accepted take, the passage unit passes once both
 * segments have an accepted take, and the generated bridge between SH02 and SH03 never does, however far the production goes.
 */
describe("a stitched passage resolves and a bridge never does", () => {
  test("the driver makes SH04's still only after SH03's take is accepted, the passage is passed and the bridge is not", async () => {
    const w = await joinsWorld();
    const made = await driveJoinsToPassage(w);
    expect(made).toContain("take:SH03");
    expect(made).toContain("shot-still:SH04");
    expect(made.indexOf("shot-still:SH04")).toBeGreaterThan(made.indexOf("take:SH03"));
    const statuses = await joinsUnitStatuses(w);
    expect(statuses["passage/P1"]).toBe("passed");
    expect(statuses[`bridge/${BRIDGE_ID}`]).not.toBe("passed");
    expect(made.some((entry) => entry.includes("bridge"))).toBe(false);
    expect(w.runtime.routed.takes.sent.every((request) => request.endFrame === undefined)).toBe(true);
  });

  test("a stitched follower does not hold back the round of the stills that can be made", async () => {
    const w = await joinsWorld();
    const made = await driveJoinsToPassage(w);
    // Before the fix the round of stills waited for SH04's, whose still waits for the round: the passage could never start.
    expect(made.slice(0, 3)).toEqual(["shot-still:SH01", "shot-still:SH02", "shot-still:SH03"]);
  });
});
