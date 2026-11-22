import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioProductionRead } from "../../src/hosted/studio/production-read.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

describe("production read", () => {
 test("reads one plan in shot order and never invents approved stills or accepted takes", async () => {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 12);
  const seeded = await seedF3(db, { clock });
  const rt = { db, clock } as unknown as StudioRuntime;
  const read = await readStudioProductionRead(rt, seeded.address, { release: seeded.release, agentGrants: [] });
  expect(read.plan?.schemaVersion).toBe(3);
  expect(read.shots.map((item) => item.shot.id)).toEqual(["SH01", "SH02", "SH03", "SH04"]);
  expect(read.shots.map((item) => item.shot.stillSource)).toEqual(["composite", "generated", "generated", "generated"]);
  expect(read.shots.every((item) => item.still.ok === false && item.take.ok === false)).toBe(true);
  expect(read.shots.every((item) => item.approvedStill === null || "unavailable" in item.approvedStill)).toBe(true);
  expect(read.shots.every((item) => item.acceptedTake === null || "unavailable" in item.acceptedTake)).toBe(true);
  expect(read.voiceLines.map((line) => line.id)).toEqual(["l1"]);
  expect(read.soundBeds).toEqual([]);
 });
});
