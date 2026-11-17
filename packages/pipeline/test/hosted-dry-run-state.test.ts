import { describe, expect, test } from "bun:test";
import { DryRunStateDatabase } from "../src/hosted/dry-run-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { type StateDatabase, type StateTransaction } from "../src/hosted/production-state.ts";
import { publishJsonValue, loadJsonValue } from "../src/hosted/state-values.ts";

class BaseProbe implements StateDatabase {
 writes = 0;
 constructor(readonly inner: MemoryStateDatabase) {}
 get<T>(path: string) { return this.inner.get<T>(path); }
 listActions(accountKey: string, productionId?: string) { return this.inner.listActions(accountKey, productionId); }
 transaction<T>(body: (tx: StateTransaction) => Promise<T>) {
  return this.inner.transaction((tx) => body({
   get: tx.get.bind(tx),
   create: (path, value) => { this.writes++; tx.create(path, value); },
   set: (path, value) => { this.writes++; tx.set(path, value); },
   delete: (path) => { this.writes++; tx.delete(path); },
  }));
 }
}

describe("dry run state", () => {
 test("pins first reads including absence and returns copies", async () => {
  const base = new MemoryStateDatabase();
  await base.transaction(async (tx) => tx.create("a/b", { nested: { value: 1 } }));
  const dry = new DryRunStateDatabase(base);
  const first = await dry.get<{ nested: { value: number } }>("a/b");
  first!.nested.value = 99;
  expect(await dry.get("missing/value")).toBeNull();
  await base.transaction(async (tx) => { tx.set("a/b", { nested: { value: 2 } }); tx.create("missing/value", { value: 3 }); });
  expect(await dry.get("a/b")).toEqual({ nested: { value: 1 } });
  expect(await dry.get("missing/value")).toBeNull();
 });

 test("publishes and commits only into the overlay", async () => {
  const base = new BaseProbe(new MemoryStateDatabase());
  const dry = new DryRunStateDatabase(base);
  const scope = { kind: "production", accountId: "owner", productionId: "film" } as const;
  const ref = await publishJsonValue(dry, scope, "studio-document", { nested: [[1, 2]] });
  expect(await loadJsonValue(dry, scope, ref)).toEqual({ nested: [[1, 2]] });
  expect(base.writes).toBe(0);
  await dry.transaction(async (tx) => { tx.create("a/b", { value: 1 }); });
  expect(await dry.get("a/b")).toEqual({ value: 1 });
  expect(await base.get("a/b")).toBeNull();
  expect(base.writes).toBe(0);
 });

 test("deletes and recreates only overlay records, and rolls a deletion back on refusal", async () => {
  const inner = new MemoryStateDatabase();
  await inner.transaction(async (tx) => tx.create("a/b", { value: 1 }));
  const base = new BaseProbe(inner);
  const dry = new DryRunStateDatabase(base);
  await dry.transaction(async (tx) => tx.delete("a/b"));
  expect(await dry.get("a/b")).toBeNull();
  expect(await base.get("a/b")).toEqual({ value: 1 });
  await dry.transaction(async (tx) => tx.create("a/b", { value: 2 }));
  await expect(dry.transaction(async (tx) => { tx.delete("a/b"); throw new Error("abort"); })).rejects.toThrow("abort");
  expect(await dry.get("a/b")).toEqual({ value: 2 });
  await expect(dry.transaction(async (tx) => { tx.delete("a/b"); await tx.get("a/b"); })).rejects.toThrow("all reads before writes");
  expect(await dry.get("a/b")).toEqual({ value: 2 });
  expect(await base.get("a/b")).toEqual({ value: 1 });
  expect(base.writes).toBe(0);
 });

 test("refuses unread existing creates, read-after-write, codec errors and rolls back", async () => {
  const base = new MemoryStateDatabase();
  await base.transaction(async (tx) => tx.create("existing/doc", { value: 1 }));
  const dry = new DryRunStateDatabase(base);
  await expect(dry.transaction(async (tx) => { tx.create("existing/doc", { value: 2 }); })).rejects.toThrow("document already exists");
  await expect(dry.transaction(async (tx) => { tx.set("a/b", { value: 1 }); await tx.get("a/b"); })).rejects.toThrow("all reads before writes");
  await expect(dry.transaction(async (tx) => { tx.set("a/b", { value: 1 }); throw new Error("abort"); })).rejects.toThrow("abort");
  expect(await dry.get("a/b")).toBeNull();
  await expect(dry.transaction(async (tx) => { tx.set("a/b", { value: Number.NaN }); })).rejects.toThrow("Firestore codec");
 });

 test("preserves nested-transaction guard and refuses listing staged actions", async () => {
  const dry = new DryRunStateDatabase(new MemoryStateDatabase());
  await expect(dry.transaction(async () => dry.transaction(async () => null))).rejects.toThrow("Hosted state preparation");
  await expect(dry.transaction(async () => dry.get("a/b"))).rejects.toThrow("Hosted state preparation");
  await dry.transaction(async (tx) => tx.create("hostedAccounts/acct/actions/action", { id: "action" }));
  await expect(dry.listActions("acct")).rejects.toThrow("cannot merge staged actions");
 });
});
