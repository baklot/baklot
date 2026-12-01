import { expect, spyOn, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_AFTER_ACT_STEPS } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import type { StudioAct } from "../../../packages/pipeline/src/hosted/studio/act.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork, runStudioDeliveryWork, StudioDeliveryFailure, StudioDeliverySuperseded } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../../packages/pipeline/src/hosted/studio/kind.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, type StudioResumeHold } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { localDeliveryJobs, type LocalDeliveryTestHooks } from "../server/delivery-jobs.ts";
import { studioRuntimeOf } from "../server/app.ts";
import { startStudioLocalStack } from "../server/local-stack.ts";
import { testBundleDirectory } from "./bundle.ts";

const address = { accountId: "account", productionId: "production" };
const digest = `sha256:${"1".repeat(64)}`;
const holdId = "03f16684-cb07-4897-82d8-0dbba29f369c";
const owner = { kind: "person" as const, accountId: address.accountId };
const now = Date.UTC(2026, 0, 1);
const held: StudioResumeHold = {
  format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(now).toISOString(), archivedBy: owner,
  source: { kind: "pause_act", id: "pause" }, state: "held",
};
const released: StudioResumeHold = {
  format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(now).toISOString(), archivedBy: owner,
  source: { kind: "pause_act", id: "pause" }, state: "released",
  release: { previewDigest: digest, at: new Date(now).toISOString(), by: owner }, wake: "done",
};
const starts = { masters: async () => ({ inputDigest: digest }), package: async () => null };
const success = { masters: async () => ({ kind: "masters" as const, masters: [] }), package: async (): Promise<never> => { throw new Error("unexpected package"); } };

async function setHold(db: MemoryStateDatabase, hold: StudioResumeHold) {
  await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), hold));
}

async function world(hooks: LocalDeliveryTestHooks = {}) {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  const done = Promise.withResolvers<void>();
  const errors: unknown[] = [];
  const acts: { name: string; act: StudioAct; epoch: string | null }[] = [];
  const spies = STUDIO_AFTER_ACT_STEPS.map((step) => spyOn(step, "run").mockImplementation(async (_rt, _address, act, epoch) => {
    acts.push({ name: step.name, act, epoch });
  }));
  let rt: StudioRuntime;
  const jobs = localDeliveryJobs(() => rt, {
    execute: success,
    ...hooks,
    onRunError: (_target, error) => { errors.push(error); },
    onRunEnd: () => done.resolve(),
  });
  rt = { db, clock: () => now, media: { store: {} }, delivery: { jobs, tool: null, signer: null } } as unknown as StudioRuntime;
  return {
    db, rt, done: done.promise, errors, acts,
    queue: () => advanceStudioDeliveryWork(rt, address, { kind: "state", cause: "test" }, { starts }),
    restore: () => spies.forEach((spy) => spy.mockRestore()),
  };
}

test("delayed launch after Pause and Resume emits no completion", async () => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const w = await world({ beforeClaim: async () => { entered.resolve(); await resume.promise; } });
  try {
    const [id] = await w.queue();
    await entered.promise;
    await setHold(w.db, held);
    await setHold(w.db, released);
    resume.resolve();
    await w.done;
    expect(w.errors).toEqual([]);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: id, epoch: null, state: "superseded" });
    expect(w.acts).toEqual([]);
  } finally { resume.resolve(); w.restore(); }
});

test("the local stack drops a launch delayed across Pause and Resume", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>(), ended = Promise.withResolvers<void>();
  const errors: unknown[] = [], acts: StudioAct[] = [];
  const stack = await startStudioLocalStack({
    db, bundleDir: await testBundleDirectory(), clock: { now: () => now },
    testOnlyDelivery: {
      beforeClaim: async () => { entered.resolve(); await resume.promise; },
      onRunError: (_target, error) => { errors.push(error); },
      onRunEnd: () => ended.resolve(),
    },
  });
  const spies = STUDIO_AFTER_ACT_STEPS.map((step) => spyOn(step, "run").mockImplementation(async (_rt, _address, act) => { acts.push(act); }));
  let launched = false;
  try {
    const rt = studioRuntimeOf(stack.deps);
    const [id] = await advanceStudioDeliveryWork(rt, address, { kind: "state", cause: "test" }, { starts });
    launched = true;
    await Promise.race([entered.promise, ended.promise.then(() => { throw new Error(`delivery launch ended before claim: ${String(errors[0])}`); })]);
    await setHold(db, held);
    await setHold(db, released);
    resume.resolve();
    await ended.promise;
    expect(errors).toEqual([]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, epoch: null, state: "superseded" });
    expect(acts).toEqual([]);
  } finally {
    resume.resolve();
    if (launched) await ended.promise;
    spies.forEach((spy) => spy.mockRestore());
    await stack.close();
  }
}, 30_000);

test("a launch which did not claim already-running work emits no completion", async () => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const ownerStarted = Promise.withResolvers<void>(), ownerFinish = Promise.withResolvers<void>();
  const w = await world({ beforeClaim: async () => { entered.resolve(); await resume.promise; } });
  try {
    const [id] = await w.queue();
    await entered.promise;
    const first = runStudioDeliveryWork(w.rt, address, id!, { runner: "other-runner", execute: {
      ...success, masters: async () => { ownerStarted.resolve(); await ownerFinish.promise; return { kind: "masters", masters: [] }; },
    } });
    await ownerStarted.promise;
    resume.resolve();
    await w.done;
    expect(w.errors).toEqual([]);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: id, state: "running", runner: "other-runner" });
    expect(w.acts).toEqual([]);
    ownerFinish.resolve();
    expect((await first).state).toBe("finished");
  } finally { resume.resolve(); ownerFinish.resolve(); w.restore(); }
});

test("a claimed run superseded by changed inputs emits no completion", async () => {
  const w = await world({ execute: { ...success, masters: async (): Promise<never> => { throw new StudioDeliverySuperseded(); } } });
  try {
    const [id] = await w.queue();
    await w.done;
    expect(w.errors).toEqual([]);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: id, state: "superseded", runner: expect.stringMatching(/^local-/) });
    expect(w.acts).toEqual([]);
  } finally { w.restore(); }
});

test.each(["finished", "failed"] as const)("only the claiming launch emits %s completion", async (state) => {
  const execute = state === "finished" ? success : { ...success, masters: async (): Promise<never> => { throw new StudioDeliveryFailure("store_failed", "failure"); } };
  const w = await world({ execute });
  try {
    await setHold(w.db, released);
    const [id] = await w.queue();
    await w.done;
    expect(w.errors).toEqual([]);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: id, epoch: holdId, state });
    expect(w.acts).toHaveLength(STUDIO_AFTER_ACT_STEPS.length);
    expect(w.acts.every(({ act, epoch }) => act.kind === "work_finished" && act.workId === id && epoch === holdId)).toBe(true);
  } finally { w.restore(); }
});

test.each(["finished", "failed"] as const)("an already %s record cannot emit completion twice", async (state) => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>();
  const execute = state === "finished" ? success : { ...success, masters: async (): Promise<never> => { throw new StudioDeliveryFailure("store_failed", "failure"); } };
  const w = await world({ beforeClaim: async () => { entered.resolve(); await resume.promise; } });
  try {
    const [id] = await w.queue();
    await entered.promise;
    expect((await runStudioDeliveryWork(w.rt, address, id!, { runner: "other-runner", execute })).state).toBe(state);
    resume.resolve();
    await w.done;
    expect(w.errors).toEqual([]);
    expect(w.acts).toEqual([]);
  } finally { resume.resolve(); w.restore(); }
});

test("a Pause and Resume after settlement fences the completion to its original epoch", async () => {
  let db: MemoryStateDatabase;
  const w = await world({ afterRun: async () => {
    await setHold(db, held);
    await setHold(db, released);
  } });
  db = w.db;
  try {
    const [id] = await w.queue();
    await w.done;
    expect(w.errors).toEqual([]);
    expect(await readLatestStudioDeliveryWork(w.db, address, "masters")).toMatchObject({ workId: id, epoch: null, state: "finished" });
    expect(w.acts).toEqual([]);
  } finally { w.restore(); }
});
