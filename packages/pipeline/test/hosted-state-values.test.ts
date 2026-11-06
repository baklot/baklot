import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { JSON_VALUE_PAGE_BYTES, assertStateMutationBudget, canonicalStateJson, loadJsonValue, publishJsonValue, stateScopePath, verifyPublishedJsonValue, type JsonValueRef } from "../src/hosted/state-values.ts";
import type { StateDatabase } from "../src/hosted/production-state.ts";

const scope = { kind: "production" as const, accountId: "owner@example.com", productionId: "film" };
function path(ref: JsonValueRef, ordinal: number) { return `${stateScopePath(scope)}/stateValues/${ref.kind}-${ref.digest.slice(7)}/pages/${String(ordinal).padStart(12, "0")}`; }

describe("immutable hosted JSON values", () => {
 test("independent publishers preserve canonical digest and large nested values", async () => {
  const db = new MemoryStateDatabase();
  const value = { z: [[1, 2], ["é", [true]]], text: "x".repeat(JSON_VALUE_PAGE_BYTES * 10 + 3) };
  const [a, b] = await Promise.all([publishJsonValue(db, scope, "plan", value), publishJsonValue(db, scope, "plan", value)]);
  expect(a).toEqual(b);
  expect(a.pageCount).toBeGreaterThan(10);
  expect(await loadJsonValue(db, scope, a)).toEqual(value);
  await db.transaction(tx => verifyPublishedJsonValue(tx, scope, a));
  expect(canonicalStateJson({ z: 1, a: 2 })).toBe('{"a":2,"z":1}');
 });
 test("series snapshots remain scoped to exact account and series", async () => {
  const db = new MemoryStateDatabase();
  const series = { kind: "series" as const, accountId: "owner@example.com", seriesId: "series-one" };
  const value = { episodes: [["one", "two"]] };
  const ref = await publishJsonValue(db, series, "series-snapshot", value);
  expect(await loadJsonValue(db, series, ref)).toEqual(value);
  await expect(loadJsonValue(db, { ...series, accountId: "other@example.com" }, ref)).rejects.toThrow("manifest");
  await expect(loadJsonValue(db, { ...series, seriesId: "series-two" }, ref)).rejects.toThrow("manifest");
 });
 test("rejects corrupted, missing, reordered, foreign-scope and conflicting pages", async () => {
  const db = new MemoryStateDatabase();
  const value = { text: "a".repeat(JSON_VALUE_PAGE_BYTES * 2 + 1) };
  const ref = await publishJsonValue(db, scope, "plan", value);
  const first = await db.get<Record<string, unknown>>(path(ref, 0));
  const second = await db.get<Record<string, unknown>>(path(ref, 1));
  await db.transaction(async tx => { await tx.get(path(ref, 0)); await tx.get(path(ref, 1)); tx.set(path(ref, 0), second); tx.set(path(ref, 1), first); });
  await expect(loadJsonValue(db, scope, ref)).rejects.toThrow("page");
  await expect(publishJsonValue(db, scope, "plan", value)).rejects.toThrow("page");
  await expect(loadJsonValue(db, { ...scope, accountId: "other@example.com" }, ref)).rejects.toThrow("manifest");
  const clean = new MemoryStateDatabase(); const cleanRef = await publishJsonValue(clean, scope, "plan", value);
  const missing: StateDatabase = { transaction: body => clean.transaction(body), get: async <T>(key: string) => key === path(cleanRef, 1) ? null : clean.get<T>(key), listActions: (account, production) => clean.listActions(account, production) };
  await expect(loadJsonValue(missing, scope, cleanRef)).rejects.toThrow("page");
 });
 test("never publishes a manifest if page creation fails", async () => {
  const db = new MemoryStateDatabase(); let transactions = 0;
  const failing: StateDatabase = { transaction: async body => { transactions++; if (transactions === 2) throw new Error("write failed"); return db.transaction(body); }, get: key => db.get(key), listActions: (account, production) => db.listActions(account, production) };
  await expect(publishJsonValue(failing, scope, "plan", { text: "x".repeat(JSON_VALUE_PAGE_BYTES * 33) })).rejects.toThrow("write failed");
 });
 test("stops publication after the owner observes lease loss", async () => {
  const db = new MemoryStateDatabase(); let lost = false, transactions = 0;
  const wrapped: StateDatabase = {
   transaction: async body => { transactions++; const result = await db.transaction(body); lost = true; return result; },
   get: key => db.get(key), listActions: (account, production) => db.listActions(account, production),
  };
  await expect(publishJsonValue(wrapped, scope, "plan", { text: "x".repeat(JSON_VALUE_PAGE_BYTES * 33) }, { assertActive: () => { if (lost) throw new Error("lease lost"); } })).rejects.toThrow("lease lost");
  expect(transactions).toBe(1);
 });
 test("memory adapter rejects Firestore read-after-write transactions", async () => {
  const db = new MemoryStateDatabase();
  await expect(db.transaction(async tx => { tx.create("a/b", {}); await tx.get("a/b"); })).rejects.toThrow("reads before writes");
  expect(await db.get("a/b")).toBeNull();
 });
 test("rejects staging or loading values from inside a transaction", async () => {
  const db = new MemoryStateDatabase();
  const ref = await publishJsonValue(db, scope, "plan", { x: 1 });
  await expect(db.transaction(async () => { await publishJsonValue(db, scope, "plan", { x: 2 }); })).rejects.toThrow("forbidden inside a transaction");
  await expect(db.transaction(async () => { await loadJsonValue(db, scope, ref); })).rejects.toThrow("forbidden inside a transaction");
 });
 test("refuses oversized transaction document count and aggregate bytes", () => {
  expect(() => assertStateMutationBudget(Array.from({ length: 65 }, () => ({})))).toThrow("64 document");
  expect(() => assertStateMutationBudget(Array.from({ length: 64 }, () => ({ text: "x".repeat(70_000) })))).toThrow("4 MiB");
 });
 test("refuses non-JSON and sparse arrays", () => {
  expect(() => canonicalStateJson({ a: Infinity })).toThrow("canonical JSON");
  expect(() => canonicalStateJson(Array(1))).toThrow("canonical JSON");
  const cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
  expect(() => canonicalStateJson(cyclic)).toThrow("canonical JSON");
 });
});

if (process.env.FIRESTORE_EMULATOR_HOST && /^(?:localhost|127\.0\.0\.1):[1-9][0-9]*$/.test(process.env.FIRESTORE_EMULATOR_HOST) && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
 test("Firestore emulator preserves immutable pages across clients", async () => {
  const projectId = `backlot-${crypto.randomUUID().slice(0, 8)}`;
  const first = new Firestore({ projectId });
  const value = { nested: [[1, 2], [3, [4]]], text: "é".repeat(JSON_VALUE_PAGE_BYTES) };
  const ref = await publishJsonValue(new FirestoreStateDatabase(first), scope, "plan", value);
  await first.terminate();
  const second = new Firestore({ projectId });
  try { expect(await loadJsonValue(new FirestoreStateDatabase(second), scope, ref)).toEqual(value); }
  finally { await second.terminate(); }
 });
}
