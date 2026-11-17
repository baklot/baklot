import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateConflict } from "../../src/hosted/production-state.ts";
import { StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { StudioRendererWaiting } from "../../src/hosted/studio/generation.ts";
import { deferStudioRendererWait, dropStudioRendererWait, readStudioRendererWait, readStudioRendererWaitDocument, studioRendererWaitPath, withStudioRendererWait, writeStudioRendererWait, type StudioRendererWaitEntry } from "../../src/hosted/studio/renderer-wait.ts";

const address = { accountId: "renderer-account", productionId: "renderer-production" };
const entry: StudioRendererWaitEntry = { logicalStepId: "shot/SH01/still/1", unitId: "shot/SH01", shotId: "SH01", artifact: "shot-still", attempt: 1, inputDigest: `sha256:${"a".repeat(64)}`, actionId: "action-1", heldAtMs: 10, nextAtMs: 0 };

describe("renderer wait records", () => {
 test("typed renderer wait carries its logical step and aborts a transaction without writes", async () => {
  const db = new MemoryStateDatabase();
  const waiting = new StudioRendererWaiting(entry.logicalStepId);
  expect(waiting).toBeInstanceOf(StudioControllerRefused);
  expect(waiting).toMatchObject({ kind: "renderer_wait", logicalStepId: entry.logicalStepId, reasons: ["renderer_wait", entry.logicalStepId] });
  await expect(db.transaction(async (tx) => { tx.create("renderer/test", { value: 1 }); throw waiting; })).rejects.toBe(waiting);
  expect(await db.get("renderer/test")).toBeNull();
 });

 test("sorts steps and fences defer and drop to the exact observed entry", async () => {
  const db = new MemoryStateDatabase();
  const second = { ...entry, logicalStepId: "shot/SH02/still/1", unitId: "shot/SH02", shotId: "SH02", actionId: "action-2", heldAtMs: 5 };
  await db.transaction(async (tx) => {
   const before = await readStudioRendererWaitDocument(tx, address);
   writeStudioRendererWait(tx, address, before, withStudioRendererWait(withStudioRendererWait(before, entry), second));
  });
  expect((await readStudioRendererWait(db, address)).map((item) => item.actionId)).toEqual(["action-2", "action-1"]);
  expect(await deferStudioRendererWait(db, address, entry, 500)).toBe(true);
  expect(await dropStudioRendererWait(db, address, entry)).toBe(false);
  expect(await deferStudioRendererWait(db, address, entry, 600)).toBe(false);
  expect(await dropStudioRendererWait(db, address, { ...entry, nextAtMs: 500 })).toBe(true);
  expect(await readStudioRendererWait(db, address)).toEqual([second]);
  expect(await dropStudioRendererWait(db, address, second)).toBe(true);
  expect(await readStudioRendererWait(db, address)).toEqual([]);
  expect(studioRendererWaitPath(address).split("/").length % 2).toBe(0);
 });

 test("rejects malformed entries, mismatched keys, extra fields and invalid deadlines", async () => {
  const db = new MemoryStateDatabase();
  expect(() => withStudioRendererWait(null, { ...entry, attempt: 0 })).toThrow(StateConflict);
  await expect(deferStudioRendererWait(db, address, entry, -1)).rejects.toThrow(StateConflict);
  await db.transaction(async (tx) => tx.create(studioRendererWaitPath(address), { format: "studio-renderer-wait-v1", steps: { wrong: entry } }));
  await expect(readStudioRendererWait(db, address)).rejects.toThrow(StateConflict);
  await db.transaction(async (tx) => tx.set(studioRendererWaitPath(address), { format: "studio-renderer-wait-v1", steps: { [entry.logicalStepId]: { ...entry, extra: true } } }));
  await expect(readStudioRendererWait(db, address)).rejects.toThrow(StateConflict);
 });
});
