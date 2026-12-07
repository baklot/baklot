import { randomUUID } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, StateConflict, type Action, type StateDatabase } from "../../src/hosted/production-state.ts";
import { StudioControllerRefused } from "../../src/hosted/studio/controller-core.ts";
import { resumeStudioRendererWait } from "../../src/hosted/studio/generation.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { deferStudioRendererWait, dropStudioRendererWait, readStudioRendererWait, readStudioRendererWaitDocument, StudioRendererWaiting, studioRendererWaitPath, withStudioRendererWait, writeStudioRendererWait, type StudioRendererWaitEntry } from "../../src/hosted/studio/renderer-wait.ts";
import { isReviewedRendererAction } from "../../src/hosted/studio/work-index.ts";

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
  await db.transaction(async (tx) => {
   tx.set(studioRendererWaitPath(address), { format: "studio-renderer-wait-v1", steps: { [entry.logicalStepId]: entry } });
   tx.set(hostedActionPath(address.accountId, entry.actionId), { id: entry.actionId, productionId: address.productionId, kind: "studio.generate", paid: false, payload: {}, fingerprint: "original", status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null } satisfies Action);
  });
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
  expect(await resumeStudioRendererWait(racing, address, entry, { release: STUDIO_GATE_RELEASE(), expectedEpoch: null })).toBe("stopped");
  expect(intercepted).toBe(true);
  expect(await dropStudioRendererWait(racing, address, entry, null)).toBe(false);
  expect(await deferStudioRendererWait(racing, address, entry, 100, null)).toBe(false);
  expect(writes).toBe(0);
  expect(await readStudioRendererWait(db, address)).toEqual([entry]);
  await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), {
   ...hold, state: "released", wake: "pending", release: { previewDigest: entry.inputDigest, at, by: person },
  }));
  expect(await resumeStudioRendererWait(racing, address, entry, { release: STUDIO_GATE_RELEASE(), expectedEpoch: null })).toBe("stopped");
  expect(await dropStudioRendererWait(racing, address, entry, null)).toBe(false);
  expect(await deferStudioRendererWait(racing, address, entry, 100, null)).toBe(false);
  expect(writes).toBe(0);
  expect(await deferStudioRendererWait(racing, address, entry, 100, holdId)).toBe(true);
  expect(await dropStudioRendererWait(racing, address, entry, holdId)).toBe(false);
  expect(await dropStudioRendererWait(racing, address, { ...entry, nextAtMs: 100 }, holdId)).toBe(true);
 });

 test("a renderer retry inherits only the exact reviewed source action and input", async () => {
  const db = new MemoryStateDatabase(), holdId = randomUUID();
  const at = new Date(10).toISOString(), person = { kind: "person" as const, accountId: address.accountId };
  const original: Action = {
   id: entry.actionId, productionId: address.productionId, kind: "studio.generate", paid: false,
   payload: { mode: "transform", logicalStepId: entry.logicalStepId, inputDigest: entry.inputDigest }, fingerprint: "original",
   status: "succeeded", epoch: 1, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1,
   result: { outcome: "held", reason: "renderer_unavailable" }
  };
  const retry: Action = {
   ...original, id: "action-retry", status: "pending", result: null, authorizedEpoch: holdId,
   releaseHoldId: holdId, studioRendererSource: { logicalStepId: entry.logicalStepId, actionId: entry.actionId, inputDigest: entry.inputDigest }
  };
  await db.transaction(async (tx) => {
   tx.set(hostedActionPath(address.accountId, original.id), original);
   tx.set(studioResumeHoldPath(address), {
    format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: person,
    source: { kind: "archive_act", id: "archive-1" }, state: "released", wake: "done", release: { previewDigest: entry.inputDigest, at, by: person }
   });
   tx.set(studioResumeActPath(address, holdId), {
    format: "studio-resume-act-v2", act: "resume", holdId,
    previewDigest: entry.inputDigest, at, by: person, approvedHeadroomMicros: 0, journal: [], afterWork: [], instrumentGates: [],
    rendererWaits: [{ logicalStepId: entry.logicalStepId, actionId: entry.actionId, inputDigest: entry.inputDigest }], agentWork: []
   });
  });
  expect(await isReviewedRendererAction(db, address, retry, holdId)).toBe(true);
  expect(await isReviewedRendererAction(db, address, { ...retry, studioRendererSource: { ...retry.studioRendererSource!, actionId: "another-action" } }, holdId)).toBe(false);
  expect(await isReviewedRendererAction(db, address, { ...retry, studioRendererSource: { ...retry.studioRendererSource!, inputDigest: `sha256:${"b".repeat(64)}` } }, holdId)).toBe(false);
  expect(await isReviewedRendererAction(db, address, { ...retry, releaseHoldId: randomUUID() }, holdId)).toBe(false);
 });
});
