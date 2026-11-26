import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { studioStageStarts, studioStartLine } from "../../src/hosted/studio/starts.ts";
import { seedF3 } from "./fixtures/produce-production.ts";

const input = { call: "accept" as const, labels: ["Takes"], budgetMicros: 20_000_000, spentMicros: 0 };

describe("call start ceilings", () => {
 test("shows the maximum to the microdollar, never rounded up past the cap that is set", () => {
  expect(studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 1_234_551, withinLimits: true }] })).toEqual({
   line: "Accepting starts Takes: at most $1.234551 on the production owner's keys.", links: [],
  });
  // A $0.040001 cap printed as $0.0401 before: the printed price was above the cap admission enforces.
  expect(studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 40_001, withinLimits: true }] })?.line).toBe("Accepting starts Takes: at most $0.040001 on the production owner's keys.");
 });
 test("a call with work that cannot be bounded prints no number, whatever else it can price", () => {
  const withheld = ["a read of the plan, priced when it runs"];
  expect(studioStartLine({ ...input, withheld, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }] })?.line)
   .toBe("Accepting starts Takes. The most it can cost is not known in advance. Also starts a read of the plan, priced when it runs.");
  expect(studioStartLine({ ...input, withheld, ceilings: [] })?.line).toContain("not known in advance");
  expect(studioStartLine({ ...input, withheld: [], ceilings: [] })).toBeNull();
 });
 test("never shows more than the production's room, however many ceilings add up", () => {
  const line = studioStartLine({ ...input, spentMicros: 19_000_000, ceilings: [{ kind: "priced", maximumMicros: 800_000, withinLimits: true }, { kind: "priced", maximumMicros: 800_000, withinLimits: true }] });
  expect(line?.line).toBe("Accepting starts Takes: at most $1.00 on the production owner's keys.");
 });
 test("does not show a held or absent cap as free", () => {
  expect(studioStartLine({ ...input, budgetMicros: null, ceilings: [{ kind: "held", reason: "spend_refused" }] })).toEqual({
   line: "Accepting starts Takes. Nothing can be spent until you set a spending limit.", links: [{ text: "Spending limits", path: "/account/limits" }],
  });
  expect(studioStartLine({ ...input, ceilings: [{ kind: "held", reason: "credential_unavailable" }] })).toEqual({
   line: "Accepting starts Takes. It cannot start yet: A key this needs is missing or was changed.", links: [{ text: "Keys", path: "/account/providers" }],
  });
 });
 test("connected-only work is free and mixed priced and held work is not represented as entirely held", () => {
  expect(studioStartLine({ ...input, budgetMicros: null, ceilings: [{ kind: "connected" }] })?.line).toBe("Accepting starts Takes. Your connected assistant makes them, so the studio charges nothing.");
  const mixed = studioStartLine({ ...input, ceilings: [{ kind: "priced", maximumMicros: 100_000, withinLimits: true }, { kind: "held", reason: "route_unavailable" }] });
  expect(mixed?.line).toBe("Accepting starts Takes: at most $0.10 on the production owner's keys. Some work cannot start yet: No allowed model can do this with the keys saved.");
 });
 test("includes the existing shot-video cap and budget when pricing a real F3 production", async () => {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 12);
  const { address } = await seedF3(db, { clock });
  const rt = { db, clock } as unknown as StudioRuntime;
  const starts = await studioStageStarts(rt, address, {
   accept: { stages: ["takes"], operations: [{ stageId: "takes", operationClass: "shot-video", quantity: 1, attempts: 2 }], agentCeilings: [], withheld: [] },
   sendBack: { stages: [], operations: [], agentCeilings: [], withheld: [] },
  }, { budgetMicros: 20_000_000, spentMicros: 0 });
  expect(starts?.accept?.line).toBe("Accepting starts Takes: at most $16.00 on the production owner's keys.");
  expect(starts?.sendBack).toBeNull();
  const mixed = await studioStageStarts(rt, address, {
   accept: { stages: ["takes", "sources"], operations: [
    { stageId: "takes", operationClass: "shot-video", quantity: 1, attempts: 2 },
    { stageId: "sources", operationClass: "still-edit", quantity: 1, attempts: 1 },
   ], agentCeilings: [], withheld: [] },
   sendBack: { stages: [], operations: [], agentCeilings: [], withheld: [] },
  }, { budgetMicros: 20_000_000, spentMicros: 0 });
  expect(mixed?.accept?.line).toContain("at most $16.00 on the production owner's keys");
  expect(mixed?.accept?.line).toContain("Some work cannot start yet");
 });
});
