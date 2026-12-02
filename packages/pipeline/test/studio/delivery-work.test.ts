import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedProductionPath, type StateTransaction } from "../../src/hosted/production-state.ts";
import { STUDIO_ADMISSION, STUDIO_STATE_FORMAT } from "../../src/hosted/studio/kind.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioDeliveryLease } from "../../src/hosted/studio/delivery/work.ts";
import type { MastersOutputs } from "../../../core/src/studio/delivery-work.ts";
import { advanceStudioDeliveryWork as advanceWork, runStudioDeliveryWork as runWork, readLatestStudioDeliveryWork, readStudioMasterWork, StudioDeliveryClaimLost, StudioDeliveryFailure, StudioDeliverySuperseded } from "../../src/hosted/studio/delivery/work.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath, type StudioResumeHold } from "../../src/hosted/studio/resume-hold.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { STUDIO_OPEN_WORK_INDEX_PATH } from "../../src/hosted/studio/open-work-index.ts";

const address = { accountId: "account", productionId: "production" };
const digest = `sha256:${"1".repeat(64)}`;
let start = true;
let inputDigest = digest;
let run: (lease: StudioDeliveryLease) => Promise<MastersOutputs> = async () => ({ kind: "masters", masters: [] });
const starts = { masters: async () => start ? { inputDigest } : null, package: async () => null };
const execute = {
  masters: async (_rt: StudioRuntime, _address: typeof address, _record: unknown, lease: StudioDeliveryLease) => run(lease),
  package: async (): Promise<never> => { throw new Error("unexpected package"); },
};
const advanceStudioDeliveryWork = (rt: StudioRuntime, target: typeof address, act: Parameters<typeof advanceWork>[2]) =>
  advanceWork(rt, target, act, { starts });
const runStudioDeliveryWork = (rt: StudioRuntime, target: typeof address, id: string, options: { readonly runner: string }) =>
  runWork(rt, target, id, { ...options, execute });

async function setup(launch: boolean | null = true) {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedProductionPath(address.accountId, address.productionId), {
    id: address.productionId, revision: 1, status: "active", updatedAtMs: 0,
    state: { hostedAdmission: STUDIO_ADMISSION, stateFormat: STUDIO_STATE_FORMAT, policyVersion: 1, engine: null },
  }));
  let now = Date.UTC(2026, 0, 1);
  const calls: string[] = [];
  const rt = { db, clock: () => now, delivery: launch === null ? undefined : { jobs: { start: async ({ workId }: { workId: string }) => { calls.push(workId); return launch; } }, signer: null, tool: null } } as unknown as StudioRuntime;
  start = true; inputDigest = digest; run = async () => ({ kind: "masters", masters: [] });
  return { db, rt, calls, advance: (ms: number) => { now += ms; } };
}
const act = { kind: "state", cause: "test" } as const;
const holdId = "03f16684-cb07-4897-82d8-0dbba29f369c";
const person = { kind: "person" as const, accountId: address.accountId };
const held: StudioResumeHold = {
  format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: "2026-01-01T00:00:00.000Z", archivedBy: person,
  source: { kind: "pause_act", id: "pause" }, state: "held",
};
const released: StudioResumeHold = {
  ...held, state: "released", release: { previewDigest: digest, at: "2026-01-01T00:00:00.000Z", by: person }, wake: "done",
};
async function setHold(db: MemoryStateDatabase, hold: StudioResumeHold) {
  await db.transaction(async (tx) => tx.set(studioResumeHoldPath(address), hold));
}
describe("delivery work", () => {
  test.each(["finished", "failed"] as const)("settling %s work commits its journal act and discovery together", async (state) => {
    const { rt, db } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    if (state === "failed") run = async () => { throw new StudioDeliveryFailure("store_failed", "failure"); };
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).state).toBe(state);
    const journal = await readStudioActJournal(db, address);
    expect(Object.values(journal?.entries ?? {})).toEqual([expect.objectContaining({ act: { kind: "work_finished", workId: id }, authorizedEpoch: null })]);
    expect(await db.get(STUDIO_OPEN_WORK_INDEX_PATH)).not.toBeNull();
  });
  test("work queued under a released hold journals its settlement under that epoch, with no release membership", async () => {
    const { rt, db } = await setup();
    await setHold(db, released);
    const [id] = await advanceWork(rt, address, act, { expectedEpoch: holdId, starts });
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).state).toBe("finished");
    const entries = Object.values((await readStudioActJournal(db, address))?.entries ?? {});
    expect(entries).toEqual([expect.objectContaining({ act: { kind: "work_finished", workId: id }, authorizedEpoch: holdId })]);
    expect(entries[0]).not.toHaveProperty("releaseHoldId");
  });
  test("superseded work settles without a journal act", async () => {
    const { rt, db } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliverySuperseded(); };
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).state).toBe("superseded");
    expect(await readStudioActJournal(db, address)).toBeNull();
  });
  test("replayed acts queue once and restart old queued work", async () => {
    const { rt, calls, advance } = await setup();
    const first = await advanceStudioDeliveryWork(rt, address, act);
    expect(first).toHaveLength(1);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([]);
    expect(calls).toEqual([...first]);
    advance(60_001);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual(first);
    const actionId = first[0]; if (!actionId) throw new Error("Expected a queued action");
    expect(calls).toEqual([actionId, actionId]);
    const finished = await runStudioDeliveryWork(rt, address, actionId, { runner: "runner" });
    expect(finished.state).toBe("finished");
  });
  test("a queued job cannot claim the epoch after pause and resume", async () => {
    const { rt, db } = await setup(true);
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    const before = await readLatestStudioDeliveryWork(db, address, "masters");
    expect(before?.epoch).toBeNull();
    await setHold(db, held);
    await expect(runStudioDeliveryWork(rt, address, id!, { runner: "stale" })).rejects.toThrow("production_paused");
    await setHold(db, released);
    let executed = false;
    run = async () => { executed = true; return { kind: "masters", masters: [] }; };
    const stale = await runStudioDeliveryWork(rt, address, id!, { runner: "stale" });
    expect(stale).toEqual({ ...before!, state: "superseded" });
    expect(executed).toBe(false);
    const [fresh] = await advanceStudioDeliveryWork(rt, address, act);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(id);
    expect((await readLatestStudioDeliveryWork(db, address, "masters"))?.epoch).toBe(holdId);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([]);
    expect((await runStudioDeliveryWork(rt, address, fresh!, { runner: "fresh" })).state).toBe("finished");
  });
  test("advance after resume supersedes an old queued record and queues the next attempt", async () => {
    const { rt, db, calls, advance } = await setup(true);
    const [old] = await advanceStudioDeliveryWork(rt, address, act);
    await setHold(db, held);
    await setHold(db, released);
    advance(60_001);
    const [fresh] = await advanceStudioDeliveryWork(rt, address, act);
    expect(fresh).toBeDefined();
    expect(fresh).not.toBe(old);
    expect(await db.get(`${hostedProductionPath(address.accountId, address.productionId)}/deliveryWork/head/records/${old}`)).toMatchObject({ state: "superseded" });
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ state: "queued", attempt: 2, epoch: holdId });
    expect(calls).toEqual([old!, fresh!]);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([]);
  });
  test("pause during dispatch refuses the launch acknowledgment", async () => {
    const { rt, db } = await setup(true);
    const duringDispatch = {
      ...rt,
      delivery: { ...rt.delivery!, jobs: { start: async () => { await setHold(db, held); return true; } } },
    } as StudioRuntime;
    await expect(advanceStudioDeliveryWork(duringDispatch, address, act)).rejects.toThrow("production_paused");
    const record = await readLatestStudioDeliveryWork(db, address, "masters");
    expect(record?.state).toBe("queued");
    expect(record?.epoch).toBeNull();
    expect(record?.launchAccepted).toBeUndefined();
  });
  test("queued and running work becomes stale and offers Make again", async () => {
    const { rt, db, advance } = await setup(true);
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    expect((await readStudioMasterWork(db, address, "UTC", rt.clock!())).state).toBe("queued");
    advance(60_001);
    expect(await readStudioMasterWork(db, address, "UTC", rt.clock!())).toMatchObject({
      state: "stale", again: true, workId: id,
      line: "The studio could not start making the master. Make again starts it.",
    });
    const unlaunched = await setup(false);
    await advanceStudioDeliveryWork(unlaunched.rt, address, act);
    expect((await readStudioMasterWork(unlaunched.db, address, "UTC", unlaunched.rt.clock!())).state).toBe("stale");
    const running = await setup(true);
    const [runningId] = await advanceStudioDeliveryWork(running.rt, address, act);
    run = async (lease) => { running.advance(15 * 60_000 + 1); await lease.assertHeld(); return { kind: "masters", masters: [] }; };
    await expect(runStudioDeliveryWork(running.rt, address, runningId!, { runner: "expired" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
    expect(await readStudioMasterWork(running.db, address, "UTC", running.rt.clock!())).toMatchObject({ state: "stale", again: true, workId: runningId });
  });
  test("finished date is displayed in the reader's time zone", async () => {
    const { rt, db } = await setup(true);
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    await runStudioDeliveryWork(rt, address, id!, { runner: "runner" });
    expect((await readStudioMasterWork(db, address, "America/Los_Angeles")).line).toContain("31 December");
    expect((await readStudioMasterWork(db, address, "UTC")).line).toContain("1 January");
  });
  test("superseded execution is recorded without output", async () => {
    const { rt } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliverySuperseded(); };
    const result = await runStudioDeliveryWork(rt, address, id!, { runner: "runner" });
    expect(result.state).toBe("superseded"); expect(result.outputs).toBeNull();
  });
  test("superseded work on the same digest is queued again by the next act", async () => {
    const { rt, db } = await setup();
    const [first] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliverySuperseded(); };
    expect((await runStudioDeliveryWork(rt, address, first!, { runner: "runner" })).state).toBe("superseded");
    const [second] = await advanceStudioDeliveryWork(rt, address, act);
    expect(second).toBeDefined();
    expect(second).not.toBe(first);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ inputDigest: digest, state: "queued", attempt: 2 });

    const other = await setup();
    const [old] = await advanceStudioDeliveryWork(other.rt, address, act);
    run = async () => { throw new StudioDeliverySuperseded(); };
    await runStudioDeliveryWork(other.rt, address, old!, { runner: "runner" });
    inputDigest = `sha256:${"2".repeat(64)}`;
    const [newId] = await advanceStudioDeliveryWork(other.rt, address, act);
    expect(newId).not.toBe(old);
    expect(await readLatestStudioDeliveryWork(other.db, address, "masters")).toMatchObject({ inputDigest, state: "queued", attempt: 1 });
  });
  test("failed work stays failed across Pause and Resume until Make again", async () => {
    const { rt, db } = await setup();
    const [first] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliveryFailure("store_failed", "write failed"); };
    expect((await runStudioDeliveryWork(rt, address, first!, { runner: "runner" })).state).toBe("failed");
    await setHold(db, held);
    await setHold(db, released);
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([]);
    expect(await advanceStudioDeliveryWork(rt, address, { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: digest, prior: first! }] })).toEqual([]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: first, state: "failed" });
    const again = { kind: "again", stageId: "master-spec", person } as const;
    const [second] = await advanceStudioDeliveryWork(rt, address, again);
    if (!second) throw new Error("missing retry work");
    expect(second).not.toBe(first);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: second, state: "queued", attempt: 2, epoch: holdId });
    expect(await advanceStudioDeliveryWork(rt, address, again)).toEqual([second]);
  });
  test("resume advances only named matching work once under the hold epoch", async () => {
    const { rt, db, calls, advance } = await setup();
    const [first] = await advanceStudioDeliveryWork(rt, address, act);
    await setHold(db, released);
    const mismatch = { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: `sha256:${"2".repeat(64)}`, prior: first! }] } as const;
    expect(await advanceStudioDeliveryWork(rt, address, mismatch)).toEqual([]);
    const resume = { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: digest, prior: first! }] } as const;
    const [next] = await advanceStudioDeliveryWork(rt, address, resume);
    expect(next).not.toBe(first);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ state: "queued", epoch: holdId, attempt: 2, startedBy: { kind: "resume", id: holdId, person } });
    advance(60_001);
    expect(await advanceStudioDeliveryWork(rt, address, resume)).toEqual([next!]);
    expect(calls).toEqual([first!, next!, next!]);
  });
  test("resume replays an unacknowledged queue under its original id", async () => {
    const { rt, db, calls } = await setup();
    await setHold(db, released);
    const resume = { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: digest, prior: null }] } as const;
    const crashed = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async () => { throw new Error("crash before dispatch"); } } } } as StudioRuntime;
    await expect(advanceStudioDeliveryWork(crashed, address, resume)).rejects.toThrow("crash before dispatch");
    const work = await readLatestStudioDeliveryWork(db, address, "masters");
    expect(work).toMatchObject({ state: "queued", epoch: holdId });
    expect(work?.launchAccepted).toBeUndefined();
    expect(await advanceStudioDeliveryWork(rt, address, resume)).toEqual([work!.workId]);
    expect(calls).toEqual([work!.workId]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: work!.workId, launchAccepted: true });
  });
  test("resume retries the same dispatch when its launch acknowledgment was lost, once the dispatch claim lapses", async () => {
    const { rt, db, calls, advance } = await setup();
    await setHold(db, released);
    const transaction = db.transaction.bind(db);
    let crash = true;
    db.transaction = <T>(body: (tx: StateTransaction) => Promise<T>) => transaction((tx) => body({
      ...tx,
      set: (path, value) => {
        if (crash && path.includes("/deliveryWork/head/records/") && value !== null && typeof value === "object" && "launchAccepted" in value && value.launchAccepted === true) {
          crash = false;
          throw new Error("lost acknowledgment");
        }
        tx.set(path, value);
      },
    }));
    const resume = { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: digest, prior: null }] } as const;
    await expect(advanceStudioDeliveryWork(rt, address, resume)).rejects.toThrow("lost acknowledgment");
    const work = await readLatestStudioDeliveryWork(db, address, "masters");
    expect(work?.launchAccepted).toBeUndefined();
    expect(calls).toEqual([work!.workId]);
    // The unacknowledged launch still holds its bounded claim: nothing launches a second time yet.
    expect(await advanceStudioDeliveryWork(rt, address, resume)).toEqual([]);
    expect(calls).toEqual([work!.workId]);
    advance(60_001);
    expect(await advanceStudioDeliveryWork(rt, address, resume)).toEqual([work!.workId]);
    expect(calls).toEqual([work!.workId, work!.workId]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: work!.workId, launchAccepted: true });
  });
  test("resume retries a refused launch on the same record", async () => {
    const { rt, db, calls } = await setup(false);
    await setHold(db, released);
    const resume = { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: digest, prior: null }] } as const;
    const [id] = await advanceStudioDeliveryWork(rt, address, resume);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, launchAccepted: false });
    const accepted = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async ({ workId }: { workId: string }) => { calls.push(workId); return true; } } } } as StudioRuntime;
    expect(await advanceStudioDeliveryWork(accepted, address, resume)).toEqual([id!]);
    expect(calls).toEqual([id!, id!]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, launchAccepted: true });
  });
  test("Make again refuses a candidate that differs from the authorized failed work", async () => {
    const { rt, db, calls } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliveryFailure("store_failed", "write failed"); };
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).state).toBe("failed");
    inputDigest = `sha256:${"2".repeat(64)}`;
    await expect(advanceWork(rt, address, { kind: "again", stageId: "master-spec", person }, { starts, expectedWorkId: id! })).rejects.toThrow("view_changed");
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, inputDigest: digest, state: "failed" });
    expect(calls).toEqual([id!]);
  });
  test("Make again refuses inputs that moved between its selection and its queue commit", async () => {
    const { rt, db, calls } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliveryFailure("store_failed", "write failed"); };
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).state).toBe("failed");
    // The selection reads the master specification through the database it is given and answers from it. A barrier right after that read accepts a
    // replacement specification, before the queue transaction commits; the failed work's own digest still matches the selection.
    const specification = `${hostedProductionPath(address.accountId, address.productionId)}/inputs/master-specification`;
    await db.transaction(async (tx) => tx.set(specification, { revision: 1 }));
    let selections = 0;
    const moved = { masters: async (selecting: StudioRuntime) => {
      await selecting.db.get(specification);
      selections++;
      await db.transaction(async (tx) => tx.set(specification, { revision: 2 }));
      return { inputDigest };
    }, package: async () => null };
    await expect(advanceWork(rt, address, { kind: "again", stageId: "master-spec", person }, { starts: moved, expectedWorkId: id! })).rejects.toThrow("view_changed");
    expect(selections).toBe(1);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, inputDigest: digest, state: "failed" });
    expect(calls).toEqual([id!]);
  });
  test("Make again's selection fails closed on the media port and on an action query, and still allows binding the query method", async () => {
    const { rt, db, calls } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async () => { throw new StudioDeliveryFailure("store_failed", "write failed"); };
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).state).toBe("failed");
    const again = { kind: "again", stageId: "master-spec", person } as const;
    // A selector that reaches for the media port (or any runtime port other than the database, clock and release) is refused, not left outside the fence.
    const throughMedia = { masters: async (selecting: StudioRuntime) => { void selecting.media; return { inputDigest }; }, package: async () => null };
    await expect(advanceWork(rt, address, again, { starts: throughMedia, expectedWorkId: id! })).rejects.toThrow("delivery selection cannot fence the runtime's media");
    // A selector that queries actions is refused (a query's membership cannot be fenced); binding the method, as the real selectors do, is allowed.
    const binding = { masters: async (selecting: StudioRuntime) => { const bound = selecting.db.listActions.bind(selecting.db); expect(typeof bound).toBe("function"); return { inputDigest }; }, package: async () => null };
    expect(await advanceWork(rt, address, again, { starts: binding, expectedWorkId: id! })).toHaveLength(1);
    const querying = { masters: async (selecting: StudioRuntime) => { await selecting.db.listActions(hostedAccountKey(address.accountId), address.productionId); return { inputDigest }; }, package: async () => null };
    await expect(advanceWork(rt, address, again, { starts: querying, expectedWorkId: id! })).rejects.toThrow("delivery selection cannot fence an action query");
  });
  test("a second advance while the first launch is unacknowledged starts nothing; the claim lapses and is released", async () => {
    const { rt, db, calls } = await setup();
    const held = Promise.withResolvers<void>();
    const launching = Promise.withResolvers<void>();
    let jobs = 0;
    const slow = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async ({ workId }: { workId: string }) => { jobs++; calls.push(workId); launching.resolve(); if (jobs === 1) await held.promise; return true; } } } } as StudioRuntime;
    const first = advanceStudioDeliveryWork(slow, address, act);
    await launching.promise;
    const queued = await readLatestStudioDeliveryWork(db, address, "masters");
    expect(queued).toMatchObject({ state: "queued", lease: { owner: "studio-delivery" } });
    expect(queued?.launchAccepted).toBeUndefined();
    // A second ordinary advance and a Resume-style replay find an unexpired claim and launch nothing.
    expect(await advanceStudioDeliveryWork(slow, address, act)).toEqual([]);
    expect(await advanceStudioDeliveryWork(slow, address, act)).toEqual([]);
    expect(jobs).toBe(1);
    held.resolve();
    const [id] = await first;
    expect(jobs).toBe(1);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, launchAccepted: true, lease: null });
    // A launch that never answers (the dispatcher died) keeps its claim only for a bounded time: after it lapses the next act launches again.
    const other = await setup();
    const stuckLaunch = Promise.withResolvers<void>();
    const stuck = { ...other.rt, delivery: { ...other.rt.delivery!, jobs: { start: async ({ workId }: { workId: string }) => { other.calls.push(workId); stuckLaunch.resolve(); return Promise.withResolvers<boolean>().promise; } } } } as StudioRuntime;
    void advanceStudioDeliveryWork(stuck, address, act);
    await stuckLaunch.promise;
    expect(other.calls).toHaveLength(1);
    expect(await advanceStudioDeliveryWork(other.rt, address, act)).toEqual([]);
    expect(other.calls).toHaveLength(1);
    other.advance(60_001);
    expect(await advanceStudioDeliveryWork(other.rt, address, act)).toEqual([other.calls[0]!]);
    expect(other.calls).toEqual([other.calls[0]!, other.calls[0]!]);
  });
  test("a slow first dispatch that succeeds after a second has started does not do the work twice: one worker runs it, the other exits, one set of outputs", async () => {
    const { rt, db, advance } = await setup();
    let executions = 0;
    run = async () => { executions++; return { kind: "masters", masters: [] }; };
    const settled: string[] = [];
    const slow = Promise.withResolvers<void>();
    const firstStarted = Promise.withResolvers<void>();
    let starts = 0;
    const dispatching = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async ({ workId }: { workId: string }) => {
      const mine = ++starts;
      if (mine === 1) { firstStarted.resolve(); await slow.promise; }
      const result = await runStudioDeliveryWork(dispatching, address, workId, { runner: `job-${mine}` });
      settled.push(`${mine}:${result.state}:${result.runner}`);
      return true;
    } } } } as StudioRuntime;
    const first = advanceStudioDeliveryWork(dispatching, address, act);
    await firstStarted.promise;
    // The first dispatch is still waiting when its claim lapses: a later advance starts the same work id, and that job runs it to the end.
    advance(60_001);
    const [id] = await advanceStudioDeliveryWork(dispatching, address, act);
    expect(starts).toBe(2);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, state: "finished", runner: "job-2" });
    // The slow first dispatch now gets through: it finds the work settled and exits without running it, writing it or changing the record.
    const finished = await readLatestStudioDeliveryWork(db, address, "masters");
    slow.resolve();
    await first;
    expect(executions).toBe(1);
    expect(settled).toEqual(["2:finished:job-2", "1:finished:job-2"]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toEqual(finished);
  });
  test("running work whose worker lease expired is restarted under a dispatch claim, and the stale worker can no longer settle it", async () => {
    const { rt, db, calls, advance } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async (lease) => { advance(15 * 60_000 + 1); await lease.assertHeld(); return { kind: "masters", masters: [] }; };
    await expect(runStudioDeliveryWork(rt, address, id!, { runner: "expired" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
    expect((await readLatestStudioDeliveryWork(db, address, "masters"))?.state).toBe("running");
    expect(await advanceStudioDeliveryWork(rt, address, act)).toEqual([id!]);
    expect(calls).toEqual([id!, id!]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, state: "queued", runner: null, launchAccepted: true, lease: null });
  });
  test("a refused launch releases its claim; Make again and the next act recover it without a Resume wake", async () => {
    const { rt, db, calls } = await setup(false);
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    // The port refused: the claim is released and the work is plainly retryable, whatever became of any wake.
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, state: "queued", launchAccepted: false, lease: null });
    expect(await readStudioMasterWork(db, address, "UTC", rt.clock!())).toMatchObject({ state: "stale", again: true, workId: id });
    const accepting = { ...rt, delivery: { ...rt.delivery!, jobs: { start: async ({ workId }: { workId: string }) => { calls.push(workId); return true; } } } } as StudioRuntime;
    expect(await advanceWork(accepting, address, { kind: "again", stageId: "master-spec", person }, { starts, expectedWorkId: id! })).toEqual([id!]);
    expect(calls).toEqual([id!, id!]);
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, launchAccepted: true, lease: null });
    expect((await runStudioDeliveryWork(accepting, address, id!, { runner: "runner" })).state).toBe("finished");
  });
  test("resume does not evaluate a delivery kind it did not name", async () => {
    const { rt, db } = await setup();
    await setHold(db, released);
    const resume = { kind: "resume", holdId, person, entries: [{ kind: "masters", inputDigest: digest, prior: null }] } as const;
    const [id] = await advanceWork(rt, address, resume, { expectedEpoch: holdId, starts: {
      masters: async () => ({ inputDigest: digest }),
      package: async () => { throw new Error("unreviewed package was evaluated"); },
    } });
    expect(id).toBeDefined();
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toMatchObject({ workId: id, epoch: holdId });
  });
  test("a resume act cannot queue work under a different hold epoch", async () => {
    const { rt, db } = await setup();
    await setHold(db, released);
    const resume = { kind: "resume", holdId: "5f04ebf8-5ad5-4fde-aafb-3dbc600eecbd", person, entries: [{ kind: "masters", inputDigest: digest, prior: null }] } as const;
    await expect(advanceStudioDeliveryWork(rt, address, resume)).rejects.toThrow("work_epoch_changed");
    expect(await readLatestStudioDeliveryWork(db, address, "masters")).toBeNull();
  });
  test("expired claim cannot publish or settle", async () => {
    const { rt, db, advance } = await setup();
    const [id] = await advanceStudioDeliveryWork(rt, address, act);
    run = async (lease) => { advance(15 * 60 * 1000 + 1); await lease.assertHeld(); return { kind: "masters", masters: [] }; };
    await expect(runStudioDeliveryWork(rt, address, id!, { runner: "runner" })).rejects.toBeInstanceOf(StudioDeliveryClaimLost);
    expect((await readLatestStudioDeliveryWork(db, address, "masters"))?.state).toBe("running");
    expect(await readStudioActJournal(db, address)).toBeNull();
    run = async () => ({ kind: "masters", masters: [] });
    expect((await runStudioDeliveryWork(rt, address, id!, { runner: "replacement" })).state).toBe("finished");
  });
  test("a request queues an export through the same engine, and a second request while it is queued is refused", async () => {
    const { rt, db, calls } = await setup();
    start = false;
    const [id] = await advanceStudioDeliveryWork(rt, address, { kind: "request", exportOf: "archive", requestId: "r1" });
    expect(calls).toEqual([id!]);
    expect(await readLatestStudioDeliveryWork(db, address, "export")).toMatchObject({ kind: "export", state: "queued", startedBy: { kind: "request", id: "r1" } });
    await expect(advanceStudioDeliveryWork(rt, address, { kind: "request", exportOf: "archive", requestId: "r2" })).rejects.toThrow("export_running");
  });
});
