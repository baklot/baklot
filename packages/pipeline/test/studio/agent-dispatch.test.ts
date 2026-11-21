import { describe, expect, test } from "bun:test";
import { agentDispatchBlocksArchive, requestAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { claimAgentRunner, releaseAgentRunner } from "../../src/hosted/studio/agent-work.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import type { StudioAgentLaunchPermit } from "../../src/hosted/studio/agent-ports.ts";
import { ADDRESS, CLOCK_MS, OWNER, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

describe("agent work launch bookkeeping", () => {
  test("archive blocks a new launch and a late launcher cannot update metadata", async () => {
    const db = await startedProduction();
    const archive = async (active: boolean) => db.transaction(async (tx) => {
      tx.set(studioArchivedPath(ADDRESS.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: active ? [{
        productionId: ADDRESS.productionId, archivedAt: "2026-11-18T00:00:00.000Z",
        archivedBy: { kind: "person", accountId: ADDRESS.accountId },
      }] : [] });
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
    await entered.promise;
    const starting = await readAgentWorkIndex(db, ADDRESS);
    await archive(true);
    release.resolve();
    await pending;
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(starting);
  });
  test("records a failed request and clears it on a later accepted request or real claim", async () => {
    const db = await startedProduction();
    let fail = true;
    let now = CLOCK_MS;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { if (fail) throw new Error("unavailable"); } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("failed");
    now += 32_000;
    fail = false;
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("requested");
    const launch = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const lease = await claimAgentRunner(rt, ADDRESS, { attemptId: launch.attemptId, epoch: launch.epoch ?? null });
    expect(lease).not.toBeNull();
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(true);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toBeUndefined();
    await releaseAgentRunner(rt, ADDRESS, lease!);
  });

  test("a stale failure cannot overwrite a later launch or a runner claim", async () => {
    const db = await startedProduction();
    const first = Promise.withResolvers<void>();
    let calls = 0;
    let now = CLOCK_MS;
    const rt = { ...runtimeOver(db, null, () => now), workDispatcher: { async dispatch() { if (++calls === 1) await first.promise; } } };
    const older = requestAgentWorkDispatch(rt, ADDRESS);
    while (calls === 0) await Promise.resolve();
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(calls).toBe(1);
    now += 32_000;
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    first.reject(new Error("older failure"));
    expect((await older).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("requested");
    now += 32_000;
    const pending = Promise.withResolvers<void>();
    const rt2 = { ...rt, workDispatcher: { async dispatch() { await pending.promise; } } };
    const request = requestAgentWorkDispatch(rt2, ADDRESS);
    while ((await readAgentWorkIndex(db, ADDRESS)).launch?.state !== "starting") await Promise.resolve();
    const launch = (await readAgentWorkIndex(db, ADDRESS)).launch!;
    const lease = await claimAgentRunner(rt2, ADDRESS, { attemptId: launch.attemptId, epoch: launch.epoch ?? null });
    expect(lease).not.toBeNull();
    pending.reject(new Error("late failure"));
    expect((await request).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toBeUndefined();
    await releaseAgentRunner(rt2, ADDRESS, lease!);
  });

  test("a live permit blocks Archive and a delayed old-epoch launch cannot claim", async () => {
    const db = await startedProduction();
    const watched = countingWrites(db);
    let now = CLOCK_MS;
    let permit: StudioAgentLaunchPermit | undefined;
    const rt = { ...runtimeOver(watched.db, null, () => now), workDispatcher: { async dispatch(_address: typeof ADDRESS, next: StudioAgentLaunchPermit) { permit = next; await next.authorize(); } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    const old = permit!;
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(true);
    now = old.deadlineMs + rt.maxClockSkewMs + 1;
    expect(await agentDispatchBlocksArchive(db, ADDRESS, now, rt.maxClockSkewMs)).toBe(false);
    const holdId = "12345678-1234-4123-8123-123456789abc";
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(ADDRESS), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER,
        source: { kind: "legacy_archive_entry" }, state: "released",
        release: { previewDigest: `sha256:${"a".repeat(64)}`, at: new Date(now).toISOString(), by: OWNER }, wake: "done",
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
    const db = await startedProduction();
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

  test("a missing dispatcher leaves the work index untouched", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    const before = await readAgentWorkIndex(db, ADDRESS);
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
  });
});
