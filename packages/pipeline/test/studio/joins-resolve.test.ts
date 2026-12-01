import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PASSAGE_CLIP, stillLuma } from "../../../bridge/test/fixtures/passage-clip.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { passageStillSource } from "../../src/hosted/studio/joins/passage-stills.ts";
import { BRIDGE_ID, driveJoinsToPassage, joinsUnitStatuses, joinsWorld } from "./fixtures/joins-world.ts";
import type { World } from "./fixtures/l-prod-world.ts";
import { ADDRESS } from "./fixtures/produce-flow.ts";

/**
 * A stitched passage through the real driver (W5-PASSAGES): SH04's still is the last frame of SH03's accepted take, cut by the worker's
 * declared command and never generated; the passage unit passes once both segments have an accepted take, and the generated bridge between
 * SH02 and SH03 never does, however far the production goes.
 */
describe("a stitched passage resolves and a bridge never does", () => {
  test("the driver cuts SH04's still only after SH03's take is accepted, the passage is passed and the bridge is not", async () => {
    const w = await driveWorld();
    const { made } = w;
    expect(made).toContain("take:SH03");
    expect(made).toContain("passage-still:SH04");
    expect(made.indexOf("passage-still:SH04")).toBeGreaterThan(made.indexOf("take:SH03"));
    const statuses = await joinsUnitStatuses(w.world);
    expect(statuses["passage/P1"]).toBe("passed");
    expect(statuses[`bridge/${BRIDGE_ID}`]).not.toBe("passed");
    expect(made.some((entry) => entry.includes("bridge"))).toBe(false);
    expect(w.world.runtime.routed.takes.sent.every((request) => request.endFrame === undefined)).toBe(true);
  });

  test("SH04's still is cut, not generated: no still request names SH04, and it is the studio's own revision from SH03's accepted take", async () => {
    const { world, made } = await driveWorld();
    expect(made).not.toContain("shot-still:SH04");
    const { state } = await readStudioProductionView(world.db, ADDRESS, world.release);
    const source = passageStillSource(state, "SH04");
    if (source === null || "unavailable" in source) throw new Error("SH04 has no previous take");
    const still = await readStudioArtifact(world.db, { ...ADDRESS, artifactId: "shot-still/SH04/1" });
    expect(still?.revision).toMatchObject({ type: "shot-still", origin: "transform", author: { kind: "system", component: "studio.passage-still" } });
    expect(still?.revision.inputs).toEqual([{ artifactId: source.take.artifactId, revision: 1, digest: source.take.digest }]);
    const sent: readonly unknown[] = [...world.runtime.routed.stills.fal.requests, ...world.runtime.routed.stills.atlas.requests];
    expect(sent.length).toBeGreaterThan(0);
    expect(sent.some((request) => JSON.stringify(request).includes("SH04"))).toBe(false);
    // The still is the clip's last frame, read back off the stored bytes: grey 12 * 19, in the clip's limited range.
    const directory = mkdtempSync(join(tmpdir(), "joins-still-"));
    try {
      writeFileSync(join(directory, "still.png"), world.runtime.artifacts.bytesOf(still!.pointer.digest).bytes);
      const expected = Math.round((PASSAGE_CLIP.step * (PASSAGE_CLIP.frames - 1) - 16) * 255 / 219);
      expect(Math.abs(stillLuma(join(directory, "still.png")) - expected)).toBeLessThanOrEqual(4);
    } finally { rmSync(directory, { recursive: true, force: true }); }
  });

  test("a stitched follower does not hold back the round of the stills that can be made", async () => {
    const { made } = await driveWorld();
    // Before the fix the round of stills waited for SH04's, whose still waits for the round: the passage could never start.
    expect(made.slice(0, 3)).toEqual(["shot-still:SH01", "shot-still:SH02", "shot-still:SH03"]);
  });
});

/** What the production came to: the world and what the driver made, in order. */
interface Driven { readonly world: World; readonly made: readonly string[] }

/** Driven once: the tests only read what the production came to. */
let driven: Promise<Driven> | undefined;
const driveWorld = (): Promise<Driven> => (driven ??= drive());
async function drive(): Promise<Driven> {
  const world = await joinsWorld();
  const made = await driveJoinsToPassage(world);
  return { world, made };
}
