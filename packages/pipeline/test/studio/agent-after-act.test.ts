import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { afterStudioAct, STUDIO_AFTER_ACT_STEPS } from "../../src/hosted/studio/after-act.ts";
import { requestAgentWorkDispatch } from "../../src/hosted/studio/agent-dispatch.ts";
import { setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { readAgentWork, readAgentWorkIndex } from "../../src/hosted/studio/agent-records.ts";
import { studioCommissionPath } from "../../src/hosted/studio/commission-store.ts";
import { STUDIO_COMMISSION_FORMAT } from "../../src/hosted/studio/kind.ts";
import { commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";
import { studioPinStageNote } from "../../src/hosted/studio/front-door.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { readStudioStageView } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { readStudioOpenWork } from "../../src/hosted/studio/work-index.ts";
import { ADDRESS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

async function commissioned() {
  const db = new MemoryStateDatabase();
  await commissionStudioProduction(db, { ...ADDRESS, budgetLimitMicros: 0, policy: studioStarterPolicy(ADDRESS.productionId, OWNER, new Date(clock()).toISOString()) }, { clock });
  await db.transaction(async (tx) => {
    tx.set(studioCommissionPath(ADDRESS), {
      format: STUDIO_COMMISSION_FORMAT, commission: {
        schemaVersion: 1, productionId: ADDRESS.productionId, title: "A short film", form: "film", medium: "picture",
        story: "scripted fiction", container: "standalone", ask: "Make a film", createdAt: new Date(clock()).toISOString(), createdBy: OWNER,
      }
    });
  });
  return db;
}

describe("installed after-act agent step", () => {
  test("installs the agent once after intent and queues one commission make", async () => {
    expect(STUDIO_AFTER_ACT_STEPS.map((step) => step.name)).toEqual(["intent", "study", "agent", "production", "editorial", "delivery"]);
    const db = await commissioned();
    const rt = runtimeOver(db, null);
    await afterStudioAct(rt, ADDRESS, { kind: "commission" });
    const first = (await readAgentWorkIndex(db, ADDRESS)).open;
    expect(first.filter((entry) => entry.stageId === "brief" && entry.kind === "make")).toHaveLength(1);
    await afterStudioAct(rt, ADDRESS, { kind: "commission" });
    expect((await readAgentWorkIndex(db, ADDRESS)).open).toEqual(first);
  });

  test("a stage GET and a pinned note leave agent work and dispatch untouched", async () => {
    const db = await startedProduction();
    await db.transaction(async (tx) => { tx.set(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "No queue on read" }); });
    let starts = 0;
    const rt = { ...runtimeOver(db, null), workDispatcher: { async dispatch() { starts++; } } };
    const options = { reads: { release: STUDIO_GATE_RELEASE(), agentGrants: [] }, hasPasskey: true, timeZone: "UTC" };
    const before = await readAgentWorkIndex(db, ADDRESS);
    const view = await readStudioStageView(rt, ADDRESS, OWNER, "pages", options);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
    await studioPinStageNote(rt, ADDRESS, { expectedEpoch: null, person: OWNER, stageId: "pages", viewDigest: view.viewDigest, body: "Clarify this line." }, options);
    expect(await readAgentWorkIndex(db, ADDRESS)).toEqual(before);
    expect(starts).toBe(0);
  });

  test("a missing or failed eager launch leaves durable work for recovery", async () => {
    const db = await commissioned();
    const base = runtimeOver(db, null);
    await setAgentExecutor(base, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(await afterStudioAct(base, ADDRESS, { kind: "commission" })).toBe("delivered");
    expect(await requestAgentWorkDispatch(base, ADDRESS, null)).toMatchObject({ ok: false, deferred: true });
    const workId = (await readAgentWorkIndex(db, ADDRESS)).open.find((entry) => entry.stageId === "brief")?.workId;
    if (!workId) throw new Error("commission work missing");
    expect((await readAgentWork(db, ADDRESS, workId))?.state).toBe("queued");
    expect((await readStudioOpenWork(db)).some((entry) => entry.productionId === ADDRESS.productionId)).toBe(true);
    let calls = 0;
    let now = clock();
    const rt = {
      ...base, clock: () => now, workDispatcher: {
        async dispatch(_address, permit) {
          await permit.authorize();
          if (++calls === 1) throw new Error("refused");
        },
      },
    } satisfies typeof base;
    const refused = await requestAgentWorkDispatch(rt, ADDRESS, null);
    expect(refused.ok).toBe(false);
    if (refused.ok) throw new Error("failed launch was accepted");
    expect(refused.error).toBeInstanceOf(Error);
    expect((refused.error as Error).message).toBe("refused");
    expect((await readAgentWork(db, ADDRESS, workId))?.state).toBe("queued");
    const failed = (await readAgentWorkIndex(db, ADDRESS)).launch;
    expect(failed?.state).toBe("failed");
    if (!failed?.sendPermit) throw new Error("failed launch permit missing");
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null)).toMatchObject({ ok: false, deferred: true });
    expect(calls).toBe(1);
    now = Math.max(failed.nextAttemptAtMs ?? Date.parse(failed.at) + 60_000, failed.sendPermit.expiresAtMs + rt.maxClockSkewMs + 1);
    expect(await requestAgentWorkDispatch(rt, ADDRESS, null)).toEqual({ ok: true });
    const retried = (await readAgentWorkIndex(db, ADDRESS)).launch;
    expect(retried).toMatchObject({ state: "requested", attemptId: failed.attemptId });
    expect((await readAgentWorkIndex(db, ADDRESS)).open.filter((entry) => entry.workId === workId)).toHaveLength(1);
    expect(calls).toBe(2);
  });
});
