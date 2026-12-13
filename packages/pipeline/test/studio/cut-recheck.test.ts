import { expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, type Action } from "../../src/hosted/production-state.ts";
import { enqueueStudioGateAction, readStudioProductionView } from "../../src/hosted/studio/controller.ts";
import { CUT_UNIT, studioDigest } from "../../src/hosted/studio/contract.ts";
import { rederiveStudioEditDecision } from "../../src/hosted/studio/edit-decision.ts";
import { outstandingStudioActions } from "../../src/hosted/studio/controller-core.ts";
import { readStudioCutRecheck, recheckStudioCut, StudioCutRecheckRefused } from "../../src/hosted/studio/editorial/cut-recheck.ts";
import { STUDIO_STAGE_MODULES } from "../../src/hosted/studio/stages/index.ts";
import { studioRuntime } from "./fixtures/l-prod-world.ts";
import { seedRecheckableCut } from "./fixtures/cut-recheck.ts";
import { pauseProduction, resumedHold } from "./fixtures/hold.ts";
import { clock, editDocument, OPTIONS } from "./fixtures/produce-flow.ts";

test("a resumed unchanged cut offers a check after only its tool pin moves", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const current = await readStudioCutRecheck(studioRuntime(db, fixture.releaseA), fixture.address);
  expect(current).toEqual({ state: "none", reason: "current" });
  const offer = await readStudioCutRecheck(studioRuntime(db, fixture.releaseB), fixture.address);
  expect(offer.state).toBe("offered");
  expect(await readStudioCutRecheck(studioRuntime(db, fixture.releaseB), fixture.address)).toEqual(offer);
  const instrument = fixture.releaseB.instruments["fixture-cut-lock"];
  if (!instrument) throw new Error("fixture cut instrument is missing");
  const controls = Object.fromEntries(Object.keys(instrument.controls).map((key) => [key, studioDigest("changed control")]));
  expect(Object.keys(controls).length).toBeGreaterThan(0);
  const changed = { ...fixture.releaseB, instruments: { ...fixture.releaseB.instruments, "fixture-cut-lock": { ...instrument, controls } } };
  expect(await readStudioCutRecheck(studioRuntime(db, changed), fixture.address)).toEqual({ state: "none", reason: "changed" });
  await editDocument(db, fixture.releaseB, "sound-edit", (sound) => ({ ...sound, duckRampFrames: 4 }));
  await rederiveStudioEditDecision(db, fixture.address, { clock });
  const edited = db.exportDocuments();
  expect(await readStudioCutRecheck(studioRuntime(db, fixture.releaseB), fixture.address)).toEqual({ state: "none", reason: "not_ready" });
  if (offer.state !== "offered") throw new Error("no original offer");
  await expect(recheckStudioCut(studioRuntime(db, fixture.releaseB), fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "not_offered", reason: "not_ready" });
  expect(db.exportDocuments()).toEqual(edited);
}, 15000);

test("the owner-specific seed contains a usable program and a focused check runs once", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { ownerAccountId: "test-cut-owner", hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  expect(await STUDIO_STAGE_MODULES["cut-review"].reviewSource!(rt, fixture.address, 1, "cut-review")).not.toBeNull();
  const offer = await readStudioCutRecheck(rt, fixture.address);
  expect(offer.state).toBe("offered");
  if (offer.state !== "offered") throw new Error("no offer");
  const before = db.exportDocuments();
  const count = (await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length;
  const result = await recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true });
  expect(result.actionId).toBe(offer.actionId);
  expect(result.result).toBe("env_blocked");
  const action = await db.get<Action>(hostedActionPath(fixture.address.accountId, result.actionId));
  expect(action).toMatchObject({
    status: "succeeded", paid: false, payload: { gate: "cut_lock", authority: "instrument", cost: "free" },
    result: { detail: "unimplemented: fixture-cut-lock has no registry entry", instrumentAvailable: false, result: "env_blocked" }
  });
  expect((await readStudioProductionView(db, fixture.address, fixture.releaseB)).run!.evidence.length).toBe(count + 1);
  expect(await outstandingStudioActions(db, fixture.address)).toEqual([]);
  const after = db.exportDocuments();
  const changed = [...new Set([...before.keys(), ...after.keys()])].filter((key) => JSON.stringify(before.get(key)) !== JSON.stringify(after.get(key)));
  expect(changed.filter((key) => /operations|budgets|reservations|agentWork|renders|stageCalls|policy|resumeHold/i.test(key))).toEqual([]);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "current" });
}, 15000);

test("an owner authority refusal does not create an action", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("no offer");
  const before = db.exportDocuments();
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => false })).rejects.toMatchObject({ code: "not_found" } satisfies Partial<StudioCutRecheckRefused>);
  expect(db.exportDocuments()).toEqual(before);
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: "stale", ownerFence: async () => true })).rejects.toMatchObject({ code: "view_changed" });
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: "00000000-0000-4000-8000-000000000000", recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ message: "work_epoch_changed" });
  expect(db.exportDocuments()).toEqual(before);
  let authorityReads = 0;
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => ++authorityReads === 1 })).rejects.toMatchObject({ code: "not_found" });
  expect(await db.get(hostedActionPath(fixture.address.accountId, offer.actionId))).toBeNull();
  expect(await outstandingStudioActions(db, fixture.address)).toEqual([]);
}, 15000);

test("never-resumed, paused and unchecked cuts do not offer or perform a check", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "none", prior: false });
  const rt = studioRuntime(db, fixture.releaseB);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "not_resumed" });
  const snapshot = db.exportDocuments();
  await pauseProduction(db, fixture.address);
  expect(await readStudioCutRecheck(rt, fixture.address)).toEqual({ state: "none", reason: "not_active" });
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: "00000000-0000-4000-8000-000000000000", recheckDigest: "old", ownerFence: async () => true })).rejects.toMatchObject({ message: "production_paused" });
  const resumed = MemoryStateDatabase.fromDocuments(snapshot);
  await resumedHold(resumed, fixture.address);
  expect(await readStudioCutRecheck(studioRuntime(resumed, fixture.releaseB), fixture.address)).toEqual({ state: "none", reason: "no_prior_check" });
}, 15000);

test("a busy production refuses without writing and concurrent owners run at most once", async () => {
  const db = new MemoryStateDatabase();
  const fixture = await seedRecheckableCut(db, { hold: "resumed", prior: true });
  const rt = studioRuntime(db, fixture.releaseB);
  const offer = await readStudioCutRecheck(rt, fixture.address);
  if (offer.state !== "offered") throw new Error("no offer");
  const initial = db.exportDocuments();
  const otherId = "busy-cut-recheck-fixture";
  await db.transaction(async (tx) => tx.create(hostedActionPath(fixture.address.accountId, otherId), {
    id: otherId, productionId: fixture.address.productionId, kind: "fixture.other", paid: false, payload: {}, fingerprint: otherId,
    status: "pending", epoch: 0, owner: null, claimId: null, expiresAtMs: null, createdAtMs: 1, updatedAtMs: 1, result: null,
  }));
  expect((await readStudioCutRecheck(rt, fixture.address)).state).toBe("busy");
  const blocked = db.exportDocuments();
  await expect(recheckStudioCut(rt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true })).rejects.toMatchObject({ code: "busy" });
  expect(db.exportDocuments()).toEqual(blocked);
  const queued = MemoryStateDatabase.fromDocuments(initial);
  const pending = await enqueueStudioGateAction(queued, fixture.address, { unit: CUT_UNIT, gate: "cut_lock", authority: "instrument", cost: "free" }, { ...OPTIONS, release: fixture.releaseB, expectedEpoch: offer.epoch });
  const queuedRt = studioRuntime(queued, fixture.releaseB);
  const queuedOffer = await readStudioCutRecheck(queuedRt, fixture.address);
  expect(queuedOffer).toMatchObject({ state: "offered", pendingActionId: pending.action.id });
  const pendingState = queued.exportDocuments();
  const leased = MemoryStateDatabase.fromDocuments(pendingState);
  await leased.transaction(async (tx) => tx.set(hostedActionPath(fixture.address.accountId, pending.action.id), { ...pending.action, status: "running", owner: "foreign", claimId: "foreign", expiresAtMs: clock() + 60000 }));
  expect((await readStudioCutRecheck(studioRuntime(leased, fixture.releaseB), fixture.address)).state).toBe("busy");
  const held = MemoryStateDatabase.fromDocuments(pendingState);
  await held.transaction(async (tx) => tx.set(hostedActionPath(fixture.address.accountId, pending.action.id), { ...pending.action, authorizedEpoch: null }));
  expect((await readStudioCutRecheck(studioRuntime(held, fixture.releaseB), fixture.address)).state).toBe("busy");
  const agentWaiting = MemoryStateDatabase.fromDocuments(initial);
  await agentWaiting.transaction(async (tx) => tx.create(hostedActionPath(fixture.address.accountId, "pending-agent"), {
    ...pending.action, id: "pending-agent", payload: { ...pending.action.payload as Record<string, unknown>, authority: "agent" },
  }));
  expect((await readStudioCutRecheck(studioRuntime(agentWaiting, fixture.releaseB), fixture.address)).state).toBe("offered");
  const reused = await recheckStudioCut(queuedRt, fixture.address, { stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true });
  expect(reused.actionId).toBe(pending.action.id);
  expect(await outstandingStudioActions(queued, fixture.address)).toEqual([]);
  const concurrent = MemoryStateDatabase.fromDocuments(initial);
  const shared = studioRuntime(concurrent, fixture.releaseB);
  const results = await Promise.allSettled([1, 2].map(() => recheckStudioCut(shared, fixture.address, {
    stageId: "cut-review", expectedEpoch: offer.epoch, recheckDigest: offer.digest, ownerFence: async () => true,
  })));
  expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
  const rejected = results.find((entry) => entry.status === "rejected");
  expect(rejected?.status === "rejected" && ["busy", "not_offered"].includes(rejected.reason.code)).toBe(true);
  expect(await readStudioCutRecheck(shared, fixture.address)).toEqual({ state: "none", reason: "current" });
}, 15000);
