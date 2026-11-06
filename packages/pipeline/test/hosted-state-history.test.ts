import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { assertStateHeadBudget, loadHistory, prepareHistoryAppend, readHistoryPage, type HistoryHead } from "../src/hosted/state-history.ts";
import { stateScopePath } from "../src/hosted/state-values.ts";

const scope = { kind: "production" as const, accountId: "account", productionId: "film" };
const root = stateScopePath(scope), headPath = `${root}/controller/current`;
async function setup() {
 const db = new MemoryStateDatabase();
 await db.transaction(async tx => { tx.create(headPath, { sequence: 0, tailDigest: null, label: "controller" }); });
 return db;
}
async function append(db: MemoryStateDatabase, eventId: string, payload: { value: number }) {
 for (; ;) {
  const head = (await db.get<HistoryHead>(headPath))!;
  try {
   return await db.transaction(async tx => {
    const pending = await prepareHistoryAppend(tx, { scope, headPath, expectedHead: head, eventId, kind: "unit", payload });
    pending.commit();
    return pending.entry;
   });
  } catch (error) {
   if (!(error instanceof Error) || !error.message.includes("stale history head")) throw error;
  }
 }
}

describe("append-only hosted history", () => {
 test("serializes concurrent appends, preserving both and replaying exact event ids", async () => {
  const db = await setup();
  const [a, b] = await Promise.all([append(db, "a", { value: 1 }), append(db, "b", { value: 2 })]);
  expect(a.sequence).not.toBe(b.sequence);
  const head = (await db.get<HistoryHead>(headPath))!;
  const entries = await loadHistory(db, scope, head);
  expect(entries.map(entry => entry.eventId).sort()).toEqual(["a", "b"]);
  expect((await append(db, "a", { value: 1 })).entryDigest).toBe(a.entryDigest);
  await expect(append(db, "a", { value: 3 })).rejects.toThrow("event id conflict");
  expect((await db.get<HistoryHead>(headPath))?.sequence).toBe(2);
 });
 test("rejects corrupted, missing and reordered entries", async () => {
  const db = await setup(); await append(db, "a", { value: 1 }); await append(db, "b", { value: 2 });
  const head = (await db.get<HistoryHead>(headPath))!;
  const one = `${root}/history/${String(1).padStart(20, "0")}`;
  const two = `${root}/history/${String(2).padStart(20, "0")}`;
  const first = await db.get(one), second = await db.get(two);
  await db.transaction(async tx => { await tx.get(one); await tx.get(two); tx.set(one, second); tx.set(two, first); });
  await expect(loadHistory(db, scope, head)).rejects.toThrow("history");
  const other = await setup(); const correct = await append(other, "a", { value: 1 });
  await other.transaction(async tx => { const entry = await tx.get<Record<string, unknown>>(one); tx.set(one, { ...entry, payload: { value: 9 } }); });
  await expect(loadHistory(other, scope, { sequence: 1, tailDigest: correct.entryDigest })).rejects.toThrow("digest");
 });
 test("refuses oversize entries, oversize heads and head patch sequence override", async () => {
  const db = await setup(); const head = (await db.get<HistoryHead>(headPath))!;
  await expect(db.transaction(tx => prepareHistoryAppend(tx, { scope, headPath, expectedHead: head, eventId: "big", kind: "unit", payload: { text: "x".repeat(70_000) } }))).rejects.toThrow("64 KiB");
  expect(() => assertStateHeadBudget({ sequence: 0, tailDigest: null, text: "x".repeat(17_000) })).toThrow("16 KiB");
  await expect(db.transaction(async tx => { const pending = await prepareHistoryAppend(tx, { scope, headPath, expectedHead: head, eventId: "x", kind: "unit", payload: null }); pending.commit({ sequence: 9 }); })).rejects.toThrow("override");
 });
 test("creates an explicit initial head with its first entry and replays atomically", async () => {
  const db = new MemoryStateDatabase();
  const input = { scope, headPath, expectedHead: { sequence: 0, tailDigest: null }, initialHead: { sequence: 0, tailDigest: null, label: "new" }, eventId: "create", kind: "review-created", payload: { value: 1 } };
  await expect(db.transaction(async tx => { await prepareHistoryAppend(tx, { scope, headPath, expectedHead: input.expectedHead, eventId: input.eventId, kind: input.kind, payload: input.payload }); })).rejects.toThrow("explicit initial head");
  const first = await db.transaction(async tx => { const pending = await prepareHistoryAppend(tx, input); pending.commit(); return pending.entry; });
  expect((await db.get<HistoryHead>(headPath))?.tailDigest).toBe(first.entryDigest);
  const replay = await db.transaction(async tx => { const pending = await prepareHistoryAppend(tx, input); pending.commit(); return pending.replayed; });
  expect(replay).toBe(true);
  await expect(db.transaction(async tx => { await prepareHistoryAppend(tx, { ...input, initialHead: { ...input.initialHead, label: "changed" } }); })).rejects.toThrow("event id conflict");
  await expect(db.transaction(async tx => { const pending = await prepareHistoryAppend(tx, input); pending.commit({ label: "changed" }); })).rejects.toThrow("head patch conflict");
  await expect(db.transaction(async tx => { await prepareHistoryAppend(tx, { ...input, eventId: "other" }); })).rejects.toThrow("already exists");
 });
 test("bootstrap failure history does not collide with controller history", async () => {
  const db = new MemoryStateDatabase();
  const bootstrap = { kind: "bootstrap" as const, accountId: scope.accountId, productionId: scope.productionId };
  const bootstrapHead = stateScopePath(bootstrap);
  const zero = { sequence: 0, tailDigest: null };
  await db.transaction(async tx => { const pending = await prepareHistoryAppend(tx, { scope: bootstrap, headPath: bootstrapHead, expectedHead: zero, initialHead: zero, eventId: "hold", kind: "bootstrap.held", payload: null }); pending.commit(); });
  await db.transaction(async tx => { const pending = await prepareHistoryAppend(tx, { scope, headPath, expectedHead: zero, initialHead: zero, eventId: "start", kind: "controller.bootstrap", payload: null }); pending.commit(); });
  expect((await loadHistory(db, bootstrap, (await db.get<HistoryHead>(bootstrapHead))!))[0]?.eventId).toBe("hold");
  expect((await loadHistory(db, scope, (await db.get<HistoryHead>(headPath))!))[0]?.eventId).toBe("start");
 });
 test("paginates a pinned chain backwards and refuses forged or cross-scope cursors", async () => {
  const db = await setup();
  for (let i = 1; i <= 5; i++) await append(db, `event-${i}`, { value: i });
  const head = (await db.get<HistoryHead>(headPath))!, key = new Uint8Array(32).fill(7);
  const first = await readHistoryPage(db, scope, head, { limit: 2 }, key);
  expect(first.entries.map(entry => entry.eventId)).toEqual(["event-5", "event-4"]);
  expect(first.nextCursor).not.toBeNull();
  await append(db, "event-6", { value: 6 });
  const current = (await db.get<HistoryHead>(headPath))!;
  const second = await readHistoryPage(db, scope, current, { limit: 2, cursor: first.nextCursor! }, key);
  expect(second.entries.map(entry => entry.eventId)).toEqual(["event-3", "event-2"]);
  const third = await readHistoryPage(db, scope, head, { limit: 2, cursor: second.nextCursor! }, key);
  expect(third.entries.map(entry => entry.eventId)).toEqual(["event-1"]);
  expect(third.nextCursor).toBeNull();
  await expect(readHistoryPage(db, scope, head, { limit: 2, cursor: `${first.nextCursor}x` }, key)).rejects.toThrow("cursor");
  await expect(readHistoryPage(db, { ...scope, accountId: "other" }, head, { limit: 2, cursor: first.nextCursor! }, key)).rejects.toThrow("cursor");
  await expect(readHistoryPage(db, scope, { sequence: head.sequence, tailDigest: `sha256:${"0".repeat(64)}` }, { limit: 2, cursor: first.nextCursor! }, key)).rejects.toThrow("cursor");
 });
});
