import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { publishJsonValue } from "../src/hosted/state-values.ts";
import { prepareJsonValues, verifyPreparedJsonValues } from "../src/hosted/state-prepared-values.ts";

const scope = { kind: "production" as const, accountId: "owner", productionId: "film" };
describe("prepared immutable values", () => {
 test("prepares verified immutable values and fences the exact reference set", async () => {
  const db = new MemoryStateDatabase();
  const plan = await publishJsonValue(db, scope, "plan", { shots: [[1, 2]] });
  const graph = await publishJsonValue(db, scope, "graph", { gates: ["plan"] });
  const prepared = await prepareJsonValues(db, scope, { plan, graph });
  expect(prepared.values.plan).toEqual({ shots: [[1, 2]] });
  expect(Object.isFrozen(prepared.values.plan)).toBe(true);
  await db.transaction(tx => verifyPreparedJsonValues(tx, scope, prepared, { graph, plan }));
  const changed = await publishJsonValue(db, scope, "graph", { gates: ["other"] });
  await expect(db.transaction(tx => verifyPreparedJsonValues(tx, scope, prepared, { plan, graph: changed }))).rejects.toThrow("stale");
  await expect(db.transaction(tx => verifyPreparedJsonValues(tx, { ...scope, accountId: "other" }, prepared, { plan, graph }))).rejects.toThrow("stale");
  await expect(db.transaction(tx => verifyPreparedJsonValues(tx, scope, { ...prepared }, { plan, graph }))).rejects.toThrow("stale");
 });
 test("rejects preparation during a transaction and excessive current references", async () => {
  const db = new MemoryStateDatabase();
  const plan = await publishJsonValue(db, scope, "plan", null);
  await expect(db.transaction(async () => { await prepareJsonValues(db, scope, { plan }); })).rejects.toThrow("forbidden inside a transaction");
  const many = Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`ref${i}`, plan]));
  await expect(prepareJsonValues(db, scope, many)).rejects.toThrow("reference budget");
 });
});
