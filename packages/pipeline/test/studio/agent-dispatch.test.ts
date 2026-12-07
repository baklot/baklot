import { describe, expect, spyOn, test } from "bun:test";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentWorkRecordSchema } from "../../../core/src/studio/agent-work.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, emptyAgentWorkIndex, emptyAgentWorkOpen, readAgentWork } from "../../src/hosted/studio/agent-records.ts";
import { agentDispatchBlocksArchive, requestAgentWorkDispatch, requestSuccessorAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { claimAgentRunner, claimAgentWork, releaseAgentRunner, type AgentRunnerLease } from "../../src/hosted/studio/agent-work.ts";
import { loadStudioAgentTasks } from "../../src/hosted/studio/agent-instructions.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import type { StudioAgentLaunchPermit } from "../../src/hosted/studio/agent-ports.ts";
import { ADDRESS, CLOCK_MS, OWNER, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

async function startedWithWork() {
  const db = await startedProduction();
  const work = studioAgentWorkRecordSchema.parse({ ...workFixture, kind: "revise", productionId: ADDRESS.productionId, startedBy: { ...workFixture.startedBy, person: OWNER } });
  await db.transaction(async (tx) => {
    tx.set(agentWorkPath(ADDRESS, work.workId), work);
    tx.set(agentWorkIndexPath(ADDRESS), { ...emptyAgentWorkIndex(), open: [{ workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state }] });
    tx.set(agentWorkOpenPath(ADDRESS.accountId), { ...emptyAgentWorkOpen(), items: [{ productionId: ADDRESS.productionId, workId: work.workId }] });
  });
  await setAgentExecutor(runtimeOver(db, null), ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
  return db;
}

async function setFreshMakeAgain(db: Awaited<ReturnType<typeof startedProduction>>, atMs: number) {
  const work = await readAgentWork(db, ADDRESS, workFixture.workId);
  if (!work) throw new Error("queued work missing");
  const at = new Date(atMs).toISOString();
  const retry = studioAgentWorkRecordSchema.parse({
    ...work, authorizedEpoch: null, startedBy: { kind: "make_again", stageId: work.stageId, id: `again_${"c".repeat(32)}`, at, person: OWNER },
    createdAt: at, updatedAt: at,
  });
  await db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, retry.workId), retry));
  return retry;
}

describe("agent work launch bookkeeping", () => {
  test("archive blocks a new launch and a late launcher cannot update metadata", async () => {
    const db = await startedWithWork();
    const archive = async (active: boolean) => db.transaction(async (tx) => {
      tx.set(studioArchivedPath(ADDRESS.accountId), {
        format: STUDIO_ARCHIVED_FORMAT, productions: active ? [{
          productionId: ADDRESS.productionId, archivedAt: "2026-11-18T00:00:00.000Z",
          archivedBy: { kind: "person", accountId: ADDRESS.accountId },
        }] : []
      });
    });
    let calls = 0;
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const rt = { ...runtimeOver(db, null), workDispatcher: { async dispatch() { calls += 1; entered.resolve(); await release.promise; } } };
    await archive(true);
    const before = await readAgentWorkIndex(db, ADDRESS);
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(calls).toBe(0);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
    await archive(false);
    const pending = requestAgentWorkDispatch(rt, ADDRESS);
    await Promise.race([entered.promise, pending.then(() => { throw new Error("dispatch returned before the launcher entered"); })]);
    const starting = await readAgentWorkIndex(db, ADDRESS);
    await archive(true);
    release.resolve();
    await pending;
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(starting);
  });
  test("records a failed request and clears it on a later accepted request or real claim", async () => {
    const db = await startedWithWork();
    let fail = true;
    let now = CLOCK_MS;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { if (fail) throw new Error("unavailable"); } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("failed");
    now += 61_000;
    fail = false;
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("requested");
    const launch = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const lease = await claimAgentRunner(rt, ADDRESS, { attemptId: launch.attemptId, epoch: launch.epoch ?? null });
    expect(lease).not.toBeNull();
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(true);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toMatchObject({ consumed: true, attemptId: launch.attemptId, sendPermit: launch.sendPermit });
    await releaseAgentRunner(rt, ADDRESS, lease!);
  });

  test("a fresh no-hold Make again cannot replace a live send permit, then reuses its ticket once", async () => {
    const db = await startedWithWork();
    const watched = countingWrites(db);
    let now = CLOCK_MS;
    const permits: StudioAgentLaunchPermit[] = [];
    const rt = {
      ...runtimeOver(watched.db, null, () => now), workDispatcher: {
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) { await permit.authorize(); permits.push(permit); },
      }
    };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    now += 10_000;
    const retry = await setFreshMakeAgain(db, now);
    const mark = watched.writes();
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null, 1, { makeAgainWorkId: retry.workId })).toMatchObject({ ok: false, deferred: true });
    expect(watched.writes()).toBe(mark);
    expect(await readAgentWorkIndex(db, ADDRESS)).toMatchObject({ launch: first });
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(true);
    expect(permits).toHaveLength(1);
    now = first.sendPermit!.expiresAtMs + rt.maxClockSkewMs + 1;
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1, { makeAgainWorkId: retry.workId })).ok).toBe(true);
    const second = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.sendPermit?.nonce).not.toBe(first.sendPermit?.nonce);
    expect(permits).toHaveLength(2);
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null });
    expect(runner).not.toBeNull();
    await releaseAgentRunner(rt, ADDRESS, runner!);
    const beforeDuplicate = watched.writes();
    expect(await claimAgentRunner(rt, ADDRESS, { attemptId: second.attemptId, epoch: null })).toBeNull();
    expect(watched.writes()).toBe(beforeDuplicate);
  });

  test("a fresh owner retry cannot waive a live runner lease", async () => {
    const db = await startedWithWork();
    const watched = countingWrites(db);
    let now = CLOCK_MS, sends = 0;
    const rt = {
      ...runtimeOver(watched.db, null, () => now), workDispatcher: {
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) { await permit.authorize(); sends++; },
      }
    };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null });
    if (!runner) throw new Error("runner did not claim");
    now += 31_001;
    const retry = await setFreshMakeAgain(db, now);
    const mark = watched.writes();
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null, 1, { makeAgainWorkId: retry.workId })).toMatchObject({ ok: false, deferred: true });
    expect(watched.writes()).toBe(mark);
    expect(sends).toBe(1);
    await releaseAgentRunner(rt, ADDRESS, runner);
  });

  test("automatic launches keep their backoff, and an owner retry cannot waive it twice", async () => {
    const db = await startedWithWork();
    const watched = countingWrites(db);
    let now = CLOCK_MS, sends = 0;
    const rt = {
      ...runtimeOver(watched.db, null, () => now), workDispatcher: {
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) { await permit.authorize(); sends++; },
      }
    };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    now += 31_001;
    const retry = await setFreshMakeAgain(db, now);
    const mark = watched.writes();
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).toMatchObject({ ok: false, deferred: true });
    expect(watched.writes()).toBe(mark);
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1, { makeAgainWorkId: retry.workId })).ok).toBe(true);
    expect(sends).toBe(2);
    now += 31_001;
    const beforeReplay = watched.writes();
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null, 1, { makeAgainWorkId: retry.workId })).toMatchObject({ ok: false, deferred: true });
    expect(watched.writes()).toBe(beforeReplay);
    expect(sends).toBe(2);
  });

  test("only a fresh retry from this production's owner can waive launch backoff", async () => {
    for (const defect of ["unknown", "not_make_again", "other_owner", "old_retry"] as const) {
      const db = await startedWithWork();
      const watched = countingWrites(db);
      let now = CLOCK_MS, sends = 0;
      const rt = {
        ...runtimeOver(watched.db, null, () => now), workDispatcher: {
          async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) { await permit.authorize(); sends++; },
        }
      };
      expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
      now += 31_001;
      const retry = await setFreshMakeAgain(db, now);
      const bad = studioAgentWorkRecordSchema.parse({
        ...retry,
        ...(defect === "old_retry" ? { createdAt: new Date(CLOCK_MS).toISOString() } : {}),
        startedBy: {
          ...retry.startedBy,
          ...(defect === "not_make_again" ? { kind: "commission" } : {}),
          ...(defect === "other_owner" ? { person: { kind: "person", accountId: "another-owner" } } : {}),
        },
      });
      await db.transaction(async (tx) => tx.set(agentWorkPath(ADDRESS, retry.workId), bad));
      const mark = watched.writes();
      const id = defect === "unknown" ? `work_${"f".repeat(64)}` : retry.workId;
      expect(await requestAgentWorkDispatch(rt, ADDRESS, null, 1, { makeAgainWorkId: id })).toMatchObject({ ok: false, deferred: true });
      expect(watched.writes()).toBe(mark);
      expect(sends).toBe(1);
    }
  });

  test("a released epoch cannot use the no-hold owner retry waiver", async () => {
    const db = await startedWithWork();
    const watched = countingWrites(db);
    let now = CLOCK_MS, sends = 0;
    const rt = {
      ...runtimeOver(watched.db, null, () => now), workDispatcher: {
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) { await permit.authorize(); sends++; },
      }
    };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    now += 31_001;
    const retry = await setFreshMakeAgain(db, now);
    const holdId = "12345678-1234-4123-8123-123456789abc", previewDigest = `sha256:${"a".repeat(64)}`;
    const at = new Date(now).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: at, archivedBy: OWNER,
        source: { kind: "legacy_archive_entry" }, state: "released", release: { previewDigest, at, by: OWNER }, wake: "done"
      });
      tx.set(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: OWNER,
        approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [],
        agentWork: [{ workId: retry.workId, inputBindingDigest: retry.inputBindingDigest, executor: "studio" }]
      });
    });
    const mark = watched.writes();
    // @ts-expect-error A held or released epoch cannot request the no-hold waiver.
    expect(await requestAgentWorkDispatch(rt, ADDRESS, holdId, 1, { makeAgainWorkId: retry.workId })).toMatchObject({ ok: false, deferred: true });
    expect(watched.writes()).toBe(mark);
    expect(sends).toBe(1);
  });

  test("a missing dispatcher defers while a transport failure is reported without its payload", async () => {
    const db = await startedWithWork();
    const base = runtimeOver(db, null);
    expect(await requestAgentWorkDispatch(base, ADDRESS)).toMatchObject({ ok: false, deferred: true });
    const failure = new Error("sensitive transport detail");
    const log = spyOn(console, "error").mockImplementation(() => { });
    try {
      const result = await requestAgentWorkDispatch({ ...base, workDispatcher: { async dispatch() { throw failure; } } }, ADDRESS);
      expect(result).toEqual({ ok: false, error: failure });
      expect(log).toHaveBeenCalledWith("Agent work launch failed", "Error");
      expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("failed");
    } finally {
      log.mockRestore();
    }
  });

  test("a stale failure cannot overwrite a later launch or a runner claim", async () => {
    const db = await startedWithWork();
    const first = Promise.withResolvers<void>();
    const dispatched = Promise.withResolvers<void>();
    let calls = 0;
    let now = CLOCK_MS;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { if (++calls === 1) { dispatched.resolve(); await first.promise; } } } };
    const older = requestAgentWorkDispatch(rt, ADDRESS);
    await Promise.race([dispatched.promise, older.then(() => { throw new Error("dispatch returned before the first launch"); })]);
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(calls).toBe(1);
    now += 61_000;
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    first.reject(new Error("older failure"));
    expect((await older).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("requested");
    now += 61_000;
    const pending = Promise.withResolvers<void>();
    const dispatchedAgain = Promise.withResolvers<void>();
    const rt2 = { ...rt, workDispatcher: { async dispatch() { dispatchedAgain.resolve(); await pending.promise; } } };
    const request = requestAgentWorkDispatch(rt2, ADDRESS);
    await Promise.race([dispatchedAgain.promise, request.then(() => { throw new Error("dispatch returned before the next launch"); })]);
    const launch = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const lease = await claimAgentRunner(rt2, ADDRESS, { attemptId: launch.attemptId, epoch: launch.epoch ?? null });
    expect(lease).not.toBeNull();
    pending.reject(new Error("late failure"));
    expect((await request).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toMatchObject({ consumed: true, attemptId: launch.attemptId, sendPermit: launch.sendPermit });
    await releaseAgentRunner(rt2, ADDRESS, lease!);
  });

  test("a live permit blocks Archive and a delayed old-epoch launch cannot claim", async () => {
    const db = await startedWithWork();
    const watched = countingWrites(db);
    let now = CLOCK_MS;
    let permit: StudioAgentLaunchPermit | undefined;
    const rt = { ...runtimeOver(watched.db, null, () => now), workDispatcher: { async dispatch(_address: typeof ADDRESS, next: StudioAgentLaunchPermit) { permit = next; await next.authorize(); } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    const old = permit!;
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(true);
    now = old.deadlineMs + 61_000;
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(false);
    const holdId = "12345678-1234-4123-8123-123456789abc";
    const work = await readAgentWork(db, ADDRESS, workFixture.workId);
    if (work === null) throw new Error("queued work missing");
    const previewDigest = `sha256:${"a".repeat(64)}`;
    const at = new Date(now).toISOString();
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER,
        source: { kind: "legacy_archive_entry" }, state: "released",
        release: { previewDigest, at, by: OWNER }, wake: "done",
      });
      tx.set(studioResumeActPath(ADDRESS, holdId), {
        format: "studio-resume-act-v2", act: "resume", holdId, previewDigest, at, by: OWNER,
        approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [],
        agentWork: [{ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: "studio" }],
      });
    });
    const before = watched.writes();
    await expect(old.authorize()).rejects.toThrow();
    expect(await claimAgentRunner(rt, ADDRESS, { attemptId: old.attemptId, epoch: old.epoch })).toBeNull();
    expect(await claimAgentRunner(rt, ADDRESS)).toBeNull();
    expect(watched.writes()).toBe(before);
    expect((await requestAgentWorkDispatch(rt, ADDRESS, holdId)).ok).toBe(true);
    const current = permit!;
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: current.attemptId, epoch: current.epoch });
    expect(runner?.workEpoch).toBe(holdId);
    await releaseAgentRunner(rt, ADDRESS, runner!);
  });

  test("a held production refuses dispatch with no writes", async () => {
    const db = await startedWithWork();
    const holdId = "12345678-1234-4123-8123-123456789abc";
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER,
        source: { kind: "legacy_archive_entry" }, state: "held",
      });
    });
    const watched = countingWrites(db);
    let calls = 0;
    const rt = { ...runtimeOver(watched.db, null), workDispatcher: { async dispatch() { calls++; } } };
    const before = await readAgentWorkIndex(db, ADDRESS);
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(watched.writes()).toBe(0);
    expect(calls).toBe(0);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
  });

  test("a lost response retries the same ticket, and a late execution consumes it only once", async () => {
    const db = await startedWithWork();
    const watched = countingWrites(db);
    let now = CLOCK_MS;
    const permits: StudioAgentLaunchPermit[] = [];
    const rt = {
      ...runtimeOver(watched.db, null, () => now), workDispatcher: {
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) {
          permits.push(permit);
          await permit.authorize();
          if (permits.length === 1) throw new Error("accepted response lost");
        },
      }
    };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(false);
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const writes = watched.writes();
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(false);
    expect(watched.writes()).toBe(writes);
    expect(permits).toHaveLength(1);
    now += 61_000;
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    const second = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    expect(second.attemptId).toBe(first.attemptId);
    expect(second.sendPermit?.nonce).not.toBe(first.sendPermit?.nonce);
    expect(permits[1]!.deadlineMs).toBe(second.sendPermit!.expiresAtMs - rt.maxClockSkewMs);
    const beforeRefusedAuthorization = watched.writes();
    await expect(permits[0]!.authorize()).rejects.toThrow();
    expect(watched.writes()).toBe(beforeRefusedAuthorization);
    const late = await claimAgentRunner(rt, ADDRESS, { attemptId: permits[0]!.attemptId, epoch: permits[0]!.epoch });
    expect(late).not.toBeNull();
    const tasks = loadStudioAgentTasks();
    const claimed = await claimAgentWork(rt, ADDRESS, { workId: workFixture.workId, owner: "studio-work", runner: late!, taskFor: (stage) => tasks[stage] });
    let providerRequests = claimed ? 1 : 0;
    expect(claimed?.executor).toBe("studio");
    const beforeDuplicate = watched.writes();
    const duplicate = await claimAgentRunner(rt, ADDRESS, { attemptId: permits[1]!.attemptId, epoch: permits[1]!.epoch });
    if (duplicate) providerRequests++;
    expect(duplicate).toBeNull();
    expect(watched.writes()).toBe(beforeDuplicate);
    expect(providerRequests).toBe(1);
    const afterClaim = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    expect(afterClaim).toMatchObject({ consumed: true, sendPermit: second.sendPermit });
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(true);
    await releaseAgentRunner(rt, ADDRESS, late!);
    const beforeConsumed = watched.writes();
    expect(await claimAgentRunner(rt, ADDRESS, { attemptId: permits[1]!.attemptId, epoch: permits[1]!.epoch })).toBeNull();
    expect(watched.writes()).toBe(beforeConsumed);
  });

  test("an expired connected claim follows today's Studio executor, not its former owner", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    const original = (await readAgentWork(db, ADDRESS, workFixture.workId))!;
    const expiry = now + 5_000;
    const running = studioAgentWorkRecordSchema.parse({
      ...original, state: "running", executor: "assistant",
      lease: { owner: "assistant:old", claimId: "old-claim", epoch: 1, expiresAtMs: expiry, workEpoch: null }
    });
    await db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, ADDRESS);
      tx.set(agentWorkPath(ADDRESS, running.workId), running);
      tx.set(agentWorkIndexPath(ADDRESS), { ...index, open: index.open.map((entry) => ({ ...entry, state: "running", executor: "assistant" })) });
    });
    const watched = countingWrites(db);
    const permits: StudioAgentLaunchPermit[] = [];
    const rt = {
      ...runtimeOver(watched.db, null, () => now), workDispatcher: {
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) { await permit.authorize(); permits.push(permit); },
      }
    };
    now = expiry + rt.maxClockSkewMs - 1;
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(false);
    expect(watched.writes()).toBe(0);
    expect(permits).toHaveLength(0);
    now++;
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: permits[0]!.attemptId, epoch: null });
    const tasks = loadStudioAgentTasks();
    const claimed = await claimAgentWork(rt, ADDRESS, { workId: running.workId, owner: "studio-work", runner: runner!, taskFor: (stage) => tasks[stage] });
    expect(claimed?.executor).toBe("studio");
    expect(claimed?.lease?.claimId).not.toBe(running.lease?.claimId);
    expect(permits).toHaveLength(1);
  });

  test("a stale executor switch cannot send or write after a later settings revision", async () => {
    const db = await startedWithWork();
    const base = runtimeOver(db, null);
    await setAgentExecutor(base, ADDRESS, { person: OWNER, executor: "assistant", expectedRevision: 1 });
    await setAgentExecutor(base, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 2 });
    const watched = countingWrites(db);
    let requests = 0;
    const rt = { ...runtimeOver(watched.db, null), workDispatcher: { async dispatch() { requests++; } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(false);
    expect(watched.writes()).toBe(0);
    expect(requests).toBe(0);
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 3)).ok).toBe(true);
    expect(requests).toBe(1);
  });

  test("a runner in its clock-skew dead band defers another launch without a write", async () => {
    const db = await startedWithWork();
    const expiry = CLOCK_MS + 5_000;
    await db.transaction(async (tx) => {
      const index = await readAgentWorkIndex(tx, ADDRESS);
      tx.set(agentWorkIndexPath(ADDRESS), { ...index, runner: { executionNonce: "old-runner", expiresAtMs: expiry, workEpoch: null } });
    });
    let now = expiry + 999;
    const watched = countingWrites(db);
    let requests = 0;
    const rt = { ...runtimeOver(watched.db, null, () => now), workDispatcher: { async dispatch() { requests++; } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(false);
    expect(watched.writes()).toBe(0);
    expect(requests).toBe(0);
    now++;
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    expect(requests).toBe(1);
  });

  test("a missing account-index membership refuses launch without writes or requests", async () => {
    const db = await startedWithWork();
    await db.transaction(async (tx) => tx.set(agentWorkOpenPath(ADDRESS.accountId), emptyAgentWorkOpen()));
    const watched = countingWrites(db);
    let requests = 0;
    const rt = { ...runtimeOver(watched.db, null), workDispatcher: { async dispatch() { requests++; } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(false);
    expect(watched.writes()).toBe(0);
    expect(requests).toBe(0);
    await db.transaction(async (tx) => tx.set(agentWorkOpenPath(ADDRESS.accountId), {
      ...emptyAgentWorkOpen(), items: [{ productionId: ADDRESS.productionId, workId: workFixture.workId }],
    }));
    expect((await requestAgentWorkDispatch(rt, ADDRESS, null, 1)).ok).toBe(true);
    expect(requests).toBe(1);
  });

  test("a missing dispatcher leaves the work index untouched", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    const before = await readAgentWorkIndex(db, ADDRESS);
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
  });
});

describe("successor launch after a consumed launch", () => {
  test("a successor after a run that recorded progress launches at once, inside the permit and retry windows", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null });
    expect(runner).not.toBeNull();
    await releaseAgentRunner(rt, ADDRESS, runner!);
    now += 1_000;
    expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, { consumedAttemptId: first.attemptId })).toEqual({ ok: true });
    expect(dispatches).toBe(2);
    const successor = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    expect(successor.attemptId).not.toBe(first.attemptId);
    expect(successor.consumed).toBe(false);
  });
  // The retry window outlasts an unconsumed permit, so only make-again (which skips that delay) reaches the permit guard.
  test("an unconsumed launch's live permit defers a make-again launch that skips the retry delay", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    now += 1_000;
    const retry = await setFreshMakeAgain(db, now);
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null, undefined, { makeAgainWorkId: retry.workId })).toMatchObject({ ok: false, deferred: true });
    expect(dispatches).toBe(1);
  });
  test("an unconsumed launch's retry window still defers after its permit has expired", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    now += 31_000;
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null)).toMatchObject({ ok: false, deferred: true });
    expect(dispatches).toBe(1);
  });
  test("a consumed launch whose runner still holds the lease defers a second launch", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null });
    expect(runner).not.toBeNull();
    now += 1_000;
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null)).toMatchObject({ ok: false, deferred: true });
    expect(dispatches).toBe(1);
    await releaseAgentRunner(rt, ADDRESS, runner!);
  });
  test("while the first execution runs, neither a relaunch nor a second runner starts another", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null });
    expect(runner).not.toBeNull();
    now += 61_000;
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null)).toMatchObject({ ok: false, deferred: true });
    expect(await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null })).toBeNull();
    expect(dispatches).toBe(1);
    await releaseAgentRunner(rt, ADDRESS, runner!);
  });
  test("a launch whose request failed at its sender after it started the runner keeps its retry window, though its run recorded progress", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    let lose = true;
    let lease: AgentRunnerLease | null = null;
    const base = runtimeOver(db, null, () => now);
    const rt = {
      ...base, workDispatcher: {
        // The Cloud Run request starts the runner, and its response is lost: the sender sees a failure.
        async dispatch(_address: typeof ADDRESS, permit: StudioAgentLaunchPermit) {
          dispatches += 1;
          if (!lose) return;
          lease = await claimAgentRunner(base, ADDRESS, { attemptId: permit.attemptId, epoch: permit.epoch });
          throw new Error("response lost");
        },
      },
    };
    const log = spyOn(console, "error").mockImplementation(() => { });
    try {
      expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
      const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
      expect(first).toMatchObject({ consumed: true, state: "failed" });
      expect(lease).not.toBeNull();
      await releaseAgentRunner(base, ADDRESS, lease!);
      now += 1_000;
      // The run ended a claim with an outcome under the ticket it consumed, but that ticket failed at its sender.
      expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, { consumedAttemptId: first.attemptId })).toMatchObject({ ok: false, deferred: true });
      expect(dispatches).toBe(1);
      expect((await readAgentWorkIndex(db, ADDRESS)).launch).toEqual(first);
      lose = false;
      now += 60_000;
      expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, { consumedAttemptId: first.attemptId })).toEqual({ ok: true });
      expect(dispatches).toBe(2);
    } finally {
      log.mockRestore();
    }
  });
  test("a successor earns nothing against a ticket its run did not consume: another launch took the index while the run was releasing", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    // Run A consumes ticket A and releases its lease.
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    const ticketA = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const runnerA = await claimAgentRunner(rt, ADDRESS, { attemptId: ticketA.attemptId, epoch: null });
    await releaseAgentRunner(rt, ADDRESS, runnerA!);
    // Before A asks for its successor the backoff passes, and another launch consumes ticket B and releases with no progress.
    now += 61_000;
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    const ticketB = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    expect(ticketB.attemptId).not.toBe(ticketA.attemptId);
    const runnerB = await claimAgentRunner(rt, ADDRESS, { attemptId: ticketB.attemptId, epoch: null });
    await releaseAgentRunner(rt, ADDRESS, runnerB!);
    const consumedB = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    expect(consumedB).toMatchObject({ attemptId: ticketB.attemptId, consumed: true, state: "requested" });
    now += 1_000;
    // A's progress is under ticket A. Ticket B is consumed and has not failed, but it is not A's, and its backoff stands.
    expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, { consumedAttemptId: ticketA.attemptId })).toMatchObject({ ok: false, deferred: true });
    expect(dispatches).toBe(2);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toEqual(consumedB);
    // Progress under ticket B itself earns the skip.
    expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, { consumedAttemptId: ticketB.attemptId })).toEqual({ ok: true });
    expect(dispatches).toBe(3);
  });
});

describe("successor launch after a run without progress", () => {
  test("a successor after a release that recorded no progress waits out the launch backoff", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    let dispatches = 0;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { dispatches += 1; } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    const first = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: first.attemptId, epoch: null });
    expect(runner).not.toBeNull();
    await releaseAgentRunner(rt, ADDRESS, runner!);
    now += 1_000;
    expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, undefined)).toMatchObject({ ok: false, deferred: true });
    expect(dispatches).toBe(1);
    now += 30_000;
    expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, undefined)).toMatchObject({ ok: false, deferred: true });
    now += 30_000;
    expect(await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, undefined)).toEqual({ ok: true });
    expect(dispatches).toBe(2);
  });
  test("repeated releases without progress launch no faster than the backoff", async () => {
    const db = await startedWithWork();
    let now = CLOCK_MS;
    const launchedAt: number[] = [];
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { launchedAt.push(now); } } };
    expect(await requestAgentWorkDispatch(rt, ADDRESS)).toEqual({ ok: true });
    for (let release = 0; release < 10; release += 1) {
      const launch = (await readAgentWorkIndex(db, ADDRESS)).launch!;
      const runner = await claimAgentRunner(rt, ADDRESS, { attemptId: launch.attemptId, epoch: null });
      expect(runner).not.toBeNull();
      await releaseAgentRunner(rt, ADDRESS, runner!);
      let launched = false;
      // The sweep-style request is held until the backoff passes; a bounded number of one-second ticks reaches it.
      for (let tick = 0; tick < 120 && !launched; tick += 1) {
        now += 1_000;
        launched = (await requestSuccessorAgentWorkDispatch(rt, ADDRESS, null, undefined)).ok;
      }
      expect(launched).toBe(true);
    }
    expect(launchedAt).toHaveLength(11);
    for (let i = 1; i < launchedAt.length; i += 1) expect(launchedAt[i]! - launchedAt[i - 1]!).toBeGreaterThanOrEqual(60_000);
  });
});
