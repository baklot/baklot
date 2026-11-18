import { describe, expect, test } from "bun:test";
import { requestAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { claimAgentRunner, releaseAgentRunner } from "../../src/hosted/studio/agent-work.ts";
import { ADDRESS, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

describe("agent work launch bookkeeping", () => {
  test("records a failed request and clears it on a later accepted request or real claim", async () => {
    const db = await startedProduction();
    let fail = true;
    const rt = { ...runtimeOver(db, null), workDispatcher: { async dispatch() { if (fail) throw new Error("unavailable"); } } };
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("failed");
    fail = false;
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("requested");
    const lease = await claimAgentRunner(rt, ADDRESS);
    expect(lease).not.toBeNull();
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toBeUndefined();
    await releaseAgentRunner(rt, ADDRESS, lease!);
  });

  test("a stale failure cannot overwrite a later launch or a runner claim", async () => {
    const db = await startedProduction();
    const first = Promise.withResolvers<void>();
    let calls = 0;
    const rt = { ...runtimeOver(db, null), workDispatcher: { async dispatch() { if (++calls === 1) await first.promise; } } };
    const older = requestAgentWorkDispatch(rt, ADDRESS);
    while (calls === 0) await Promise.resolve();
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(true);
    first.reject(new Error("older failure"));
    expect((await older).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch?.state).toBe("requested");
    const pending = Promise.withResolvers<void>();
    const rt2 = { ...rt, workDispatcher: { async dispatch() { await pending.promise; } } };
    const request = requestAgentWorkDispatch(rt2, ADDRESS);
    while ((await readAgentWorkIndex(db, ADDRESS)).launch?.state !== "starting") await Promise.resolve();
    const lease = await claimAgentRunner(rt2, ADDRESS);
    expect(lease).not.toBeNull();
    pending.reject(new Error("late failure"));
    expect((await request).ok).toBe(false);
    expect((await readAgentWorkIndex(db, ADDRESS)).launch).toBeUndefined();
    await releaseAgentRunner(rt2, ADDRESS, lease!);
  });

  test("a missing dispatcher leaves the work index untouched", async () => {
    const db = await startedProduction();
    const rt = runtimeOver(db, null);
    const before = await readAgentWorkIndex(db, ADDRESS);
    expect((await requestAgentWorkDispatch(rt, ADDRESS)).ok).toBe(false);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
  });
});
