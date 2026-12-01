import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ReadOnlyStateWrite, readOnlyStateDatabase } from "../../src/hosted/read-only-state.ts";

describe("read-only studio state", () => {
  test("passes through direct and transactional reads", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.create("records/one", { value: 1 }); });
    const reader = readOnlyStateDatabase(db);
    expect(await reader.get("records/one")).toEqual({ value: 1 });
    expect(await reader.transaction((tx) => tx.get("records/one"))).toEqual({ value: 1 });
    expect(await reader.listActions("account")).toEqual([]);
  });

  for (const operation of ["create", "set", "delete"] as const) {
    test(`refuses ${operation} before it reaches the underlying store`, async () => {
      const db = new MemoryStateDatabase();
      await db.transaction(async (tx) => { tx.create("records/one", { value: 1 }); });
      const reader = readOnlyStateDatabase(db);
      await expect(reader.transaction(async (tx) => {
        if (operation === "create") tx.create("records/two", { value: 2 });
        else if (operation === "set") tx.set("records/one", { value: 2 });
        else tx.delete("records/one");
      })).rejects.toBeInstanceOf(ReadOnlyStateWrite);
      expect(await db.get("records/one")).toEqual({ value: 1 });
      expect(await db.get("records/two")).toBeNull();
    });
  }
});
