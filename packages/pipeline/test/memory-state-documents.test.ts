import { describe, expect, test } from "bun:test";
import { hostedAccountKey, hostedProductionPath } from "../src/hosted/production-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";

const PATH = `${hostedProductionPath("account-one", "production-one")}/sample/head`;

describe("memory state document export", () => {
  test("exports every document as a deep copy and rebuilds an equal database from them", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.create(PATH, { list: [1, { nested: "a" }] }); tx.create(`${PATH}/records/one`, { value: 1 }); });
    const exported = db.exportDocuments();
    expect([...exported.keys()].sort()).toEqual([PATH, `${PATH}/records/one`]);
    const entry = exported.get(PATH);
    if (typeof entry !== "object" || entry === null || !("list" in entry) || !Array.isArray(entry.list)) throw new Error("the exported document lost its list");
    entry.list.push("changed after export");
    expect(await db.get(PATH)).toEqual({ list: [1, { nested: "a" }] });
    const copy = MemoryStateDatabase.fromDocuments(db.exportDocuments());
    expect(copy.exportDocuments()).toEqual(db.exportDocuments());
    await copy.transaction(async (tx) => tx.set(PATH, { replaced: true }));
    expect(await db.get(PATH)).toEqual({ list: [1, { nested: "a" }] });
    expect(await copy.get(PATH)).toEqual({ replaced: true });
  });
  test("an input map's values are copied, and a path that is not a document path is refused", () => {
    const value = { held: [1] };
    const copy = MemoryStateDatabase.fromDocuments(new Map([[PATH, value]]));
    value.held.push(2);
    expect(copy.exportDocuments().get(PATH)).toEqual({ held: [1] });
    expect(() => MemoryStateDatabase.fromDocuments(new Map([[`hostedAccounts/${hostedAccountKey("account-one")}/extra`, {}]]))).toThrow();
  });
});
