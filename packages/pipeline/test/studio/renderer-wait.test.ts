import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { StateConflict, type StateDatabase } from "../../src/hosted/production-state.ts";
import { StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { resumeStudioRendererWait } from "../../src/hosted/studio/generation.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { deferStudioRendererWait, dropStudioRendererWait, readStudioRendererWait, readStudioRendererWaitDocument, StudioRendererWaiting, studioRendererWaitPath, withStudioRendererWait, writeStudioRendererWait, type StudioRendererWaitEntry } from "../../src/hosted/studio/renderer-wait.ts";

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
  expect(await deferStudioRendererWait(db, address, entry, 500, null)).toBe(true);
  expect(await dropStudioRendererWait(db, address, entry, null)).toBe(false);
  expect(await deferStudioRendererWait(db, address, entry, 600, null)).toBe(false);
  expect(await dropStudioRendererWait(db, address, { ...entry, nextAtMs: 500 }, null)).toBe(true);
  expect(await readStudioRendererWait(db, address)).toEqual([second]);
  expect(await dropStudioRendererWait(db, address, second, null)).toBe(true);
  expect(await readStudioRendererWait(db, address)).toEqual([]);
  expect(studioRendererWaitPath(address).split("/").length % 2).toBe(0);
 });

 test("rejects malformed entries, mismatched keys, extra fields and invalid deadlines", async () => {
  const db = new MemoryStateDatabase();
  expect(() => withStudioRendererWait(null, { ...entry, attempt: 0 })).toThrow(StateConflict);
  await expect(deferStudioRendererWait(db, address, entry, -1, null)).rejects.toThrow(StateConflict);
  await db.transaction(async (tx) => tx.create(studioRendererWaitPath(address), { format: "studio-renderer-wait-v1", steps: { wrong: entry } }));
  await expect(readStudioRendererWait(db, address)).rejects.toThrow(StateConflict);
  await db.transaction(async (tx) => tx.set(studioRendererWaitPath(address), { format: "studio-renderer-wait-v1", steps: { [entry.logicalStepId]: { ...entry, extra: true } } }));
  await expect(readStudioRendererWait(db, address)).rejects.toThrow(StateConflict);
 });

 test("a pause after preflight reports stopped and fences stale drop and defer across the new epoch", async () => {
  const db = new MemoryStateDatabase(), holdId = randomUUID();
  const at = new Date(10).toISOString(), person = { kind: "person" as const, accountId: address.accountId };
  const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person, source: { kind: "archive_act" as const, id: "archive-1" }, state: "held" as const };
  await db.transaction(async (tx) => tx.set(studioRendererWaitPath(address), { format: "studio-renderer-wait-v1", steps: { [entry.logicalStepId]: entry } }));
  let intercepted = false, writes = 0;
  const racing: StateDatabase = {
   async get<T>(path: string) {
    const value = await db.get<T>(path);
    if (!intercepted && path === studioRendererWaitPath(address)) {
     intercepted = true;
     await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), hold));
    }
    return value;
   },
   listActions: (key, productionId) => db.listActions(key, productionId),
   transaction: (body) => db.transaction((tx) => body({
    get: tx.get,
    create<T>(path: string, value: T) { writes++; tx.create(path, value); },
    set<T>(path: string, value: T) { writes++; tx.set(path, value); },
    delete(path: string) { writes++; tx.delete(path); },
   })),
  };
  expect(await resumeStudioRendererWait(racing, address, entry, { release: STUDIO_GATE_RELEASE, expectedEpoch: null })).toBe("stopped");
  expect(intercepted).toBe(true);
  expect(await dropStudioRendererWait(racing, address, entry, null)).toBe(false);
  expect(await deferStudioRendererWait(racing, address, entry, 100, null)).toBe(false);
  expect(writes).toBe(0);
  expect(await readStudioRendererWait(db, address)).toEqual([entry]);
  await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), {
   ...hold, state: "released", wake: "pending", release: { previewDigest: entry.inputDigest, at, by: person },
  }));
  expect(await resumeStudioRendererWait(racing, address, entry, { release: STUDIO_GATE_RELEASE, expectedEpoch: null })).toBe("stopped");
  expect(await dropStudioRendererWait(racing, address, entry, null)).toBe(false);
  expect(await deferStudioRendererWait(racing, address, entry, 100, null)).toBe(false);
  expect(writes).toBe(0);
  expect(await deferStudioRendererWait(racing, address, entry, 100, holdId)).toBe(true);
  expect(await dropStudioRendererWait(racing, address, entry, holdId)).toBe(false);
  expect(await dropStudioRendererWait(racing, address, { ...entry, nextAtMs: 100 }, holdId)).toBe(true);
 });
});
