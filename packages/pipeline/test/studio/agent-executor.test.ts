import { describe, expect, test } from "bun:test";
import taskFixture from "../../../../contracts/studio/agent-task/valid-pages.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentTaskSchema } from "../../../core/src/studio/agent-task.ts";
import { studioAgentWorkRecordSchema, type StudioAgentWorkRecord } from "../../../core/src/studio/agent-work.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import { listAgentWorkForExecutor, readAgentExecutor, setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, closeProductionAgentWork, emptyAgentWorkIndex, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { claimAgentRunner, claimAgentWork, finishAgentWork, type AgentRunnerLease } from "../../src/hosted/studio/agent-work.ts";
import { ADDRESS, CLOCK_MS, OWNER, countingWrites, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";

const task = studioAgentTaskSchema.parse(taskFixture);
const taskFor = (stage: string) => stage === "pages" ? task : null;

async function seed(db: MemoryStateDatabase, count: number, productions: number): Promise<StudioAgentWorkRecord[]> {
  const original = (await db.get<Production>(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)))!;
  const works = Array.from({ length: count }, (_, index) => studioAgentWorkRecordSchema.parse({
    ...workFixture, workId: `work_${(index + 1).toString(16).padStart(64, "0")}`,
    productionId: `production-${index % productions}`, kind: "revise",
    startedBy: { ...workFixture.startedBy, person: OWNER },
  }));
  for (let index = 0; index < productions; index++) {
    const productionId = `production-${index}`;
    const address = { accountId: ADDRESS.accountId, productionId };
    const subset = works.filter((work) => work.productionId === productionId);
    await db.transaction(async (tx) => {
      tx.set(hostedProductionPath(address.accountId, productionId), { ...original, id: productionId });
      tx.set(agentWorkIndexPath(address), emptyAgentWorkIndex());
    });
    for (let start = 0; start < subset.length; start += 50) {
      const batch = subset.slice(start, start + 50);
      await db.transaction(async (tx) => {
        const currentIndex = await readAgentWorkIndex(tx, address);
        const currentOpen = await readAgentWorkOpen(tx, address.accountId);
        for (const work of batch) tx.set(agentWorkPath(address, work.workId), work);
        tx.set(agentWorkIndexPath(address), { ...currentIndex, open: [...currentIndex.open, ...batch.map(({ workId, stageId, kind, executor, state }) => ({ workId, stageId, kind, executor, state }))] });
        tx.set(agentWorkOpenPath(address.accountId), { ...currentOpen, items: [...currentOpen.items, ...batch.map(({ productionId, workId }) => ({ productionId, workId }))] });
      });
    }
  }
  return works;
}

function pauseTransaction(db: StateDatabase): { readonly db: StateDatabase; readonly entered: Promise<void>; readonly release: () => void } {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    release: () => release.resolve(),
    db: {
      get: <T>(path: string) => db.get<T>(path),
      listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction(async (tx) => {
        entered.resolve(); await release.promise; return body(tx);
      }),
    },
  };
}

describe("account executor choice", () => {
  test("switching 200 unclaimed works across 30 productions writes only the setting", async () => {
    const db = await startedProduction(); const works = await seed(db, 200, 30);
    const observed = countingWrites(db); const rt = runtimeOver(observed.db, null);
    expect(await readAgentExecutor(db, ADDRESS.accountId)).toEqual({ choice: "assistant", revision: 0 });
    const changed = await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(observed.writes()).toBe(1); expect(changed.queuedProductionIds).toHaveLength(30);
    expect(await listAgentWorkForExecutor(rt, ADDRESS.accountId, "assistant")).toHaveLength(0);
    expect(await listAgentWorkForExecutor(rt, ADDRESS.accountId, "studio")).toHaveLength(200);
    const runners = new Map<string, AgentRunnerLease>();
    for (const work of works) {
      const address = { accountId: ADDRESS.accountId, productionId: work.productionId };
      expect(await claimAgentWork(rt, address, { workId: work.workId, owner: "assistant:client", taskFor })).toBeNull();
      let runner = runners.get(work.productionId);
      if (!runner) { runner = (await claimAgentRunner(rt, address))!; runners.set(work.productionId, runner); }
      const claim = await claimAgentWork(rt, address, { workId: work.workId, owner: "studio-work", runner, taskFor });
      expect(claim?.executor).toBe("studio");
    }
    await expect(setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "assistant", expectedRevision: 0 })).rejects.toThrow("executor_changed");
    await expect(setAgentExecutor(rt, ADDRESS, { person: { kind: "agent", clientId: "client", onBehalfOf: ADDRESS.accountId } as unknown as StudioPerson, executor: "assistant", expectedRevision: 1 })).rejects.toThrow("not found");
  });
  test("a live claim stays with its claimant across a switch and can finish", async () => {
    const db = await startedProduction(); const [work] = await seed(db, 2, 1); const rt = runtimeOver(db, null);
    const address = { accountId: ADDRESS.accountId, productionId: work!.productionId };
    const claim = await claimAgentWork(rt, address, { workId: work!.workId, owner: "assistant:client", taskFor });
    await setAgentExecutor(rt, address, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect((await readAgentWork(db, address, work!.workId))?.executor).toBe("assistant");
    expect((await listAgentWorkForExecutor(rt, ADDRESS.accountId, "assistant")).map((item) => item.workId)).toEqual([work!.workId]);
    expect((await finishAgentWork(rt, address, { workId: work!.workId, lease: claim!.lease!, resultId: "candidate" })).state).toBe("done");
    await setAgentExecutor(rt, address, { person: OWNER, executor: "assistant", expectedRevision: 1 });
    expect(await listAgentWorkForExecutor(rt, ADDRESS.accountId, "assistant")).toHaveLength(1);
  });
  test("a switch and claim interleave in either transaction order", async () => {
    for (const claimFirst of [true, false]) {
      const db = await startedProduction(); const [work] = await seed(db, 1, 1);
      const address = { accountId: ADDRESS.accountId, productionId: work!.productionId };
      const gate = pauseTransaction(db); const gated = runtimeOver(gate.db, null); const rt = runtimeOver(db, null);
      if (claimFirst) {
        const claimPromise = claimAgentWork(gated, address, { workId: work!.workId, owner: "assistant:client", taskFor });
        await gate.entered;
        const switchPromise = setAgentExecutor(rt, address, { person: OWNER, executor: "studio", expectedRevision: 0 });
        gate.release();
        expect((await claimPromise)?.executor).toBe("assistant");
        await switchPromise;
        expect((await readAgentWork(db, address, work!.workId))?.executor).toBe("assistant");
      } else {
        const switchPromise = setAgentExecutor(gated, address, { person: OWNER, executor: "studio", expectedRevision: 0 });
        await gate.entered;
        const claimPromise = claimAgentWork(rt, address, { workId: work!.workId, owner: "assistant:client", taskFor });
        gate.release();
        await switchPromise;
        expect(await claimPromise).toBeNull();
        const runner = await claimAgentRunner(rt, address);
        expect((await claimAgentWork(rt, address, { workId: work!.workId, owner: "studio-work", runner: runner!, taskFor }))?.executor).toBe("studio");
      }
    }
  });
  test("terminal work is filtered by a read-only list and closed by a claim", async () => {
    const db = await startedProduction(); const works = await seed(db, 2, 2); const rt = runtimeOver(db, null);
    const terminal = { accountId: ADDRESS.accountId, productionId: works[0]!.productionId };
    const productionPath = hostedProductionPath(terminal.accountId, terminal.productionId);
    const production = (await db.get<Production>(productionPath))!;
    await db.transaction(async (tx) => { tx.set(productionPath, { ...production, status: "cancelled" }); });
    const paths = [agentWorkOpenPath(ADDRESS.accountId), ...works.flatMap((work) => {
      const address = { accountId: ADDRESS.accountId, productionId: work.productionId };
      return [agentWorkIndexPath(address), agentWorkPath(address, work.workId)];
    })];
    const before = await Promise.all(paths.map((path) => db.get(path)));
    const observed = countingWrites(db);
    expect((await listAgentWorkForExecutor(runtimeOver(observed.db, null), ADDRESS.accountId, "assistant")).map((work) => work.workId)).toEqual([works[1]!.workId]);
    expect(observed.writes()).toBe(0);
    expect(await Promise.all(paths.map((path) => db.get(path)))).toEqual(before);
    expect(await claimAgentWork(rt, terminal, { workId: works[0]!.workId, owner: "assistant:client", taskFor })).toBeNull();
    expect((await readAgentWork(db, terminal, works[0]!.workId))?.state).toBe("superseded");
    expect((await readAgentWorkIndex(db, terminal)).open).toEqual([]);
    expect((await readAgentWorkOpen(db, ADDRESS.accountId)).items).toEqual([{ productionId: works[1]!.productionId, workId: works[1]!.workId }]);
  });
  test("terminal cleanup is bounded, resumable and idempotent", async () => {
    const snapshots: unknown[] = [];
    for (const interrupted of [false, true]) {
      const db = await startedProduction(); const works = await seed(db, 66, 1); const rt = runtimeOver(db, null);
      const address = { accountId: ADDRESS.accountId, productionId: works[0]!.productionId };
      const path = hostedProductionPath(address.accountId, address.productionId);
      const production = (await db.get<Production>(path))!;
      await db.transaction(async (tx) => { tx.set(path, { ...production, status: "completed" }); });
      if (interrupted) {
        const partial = await closeProductionAgentWork(rt, address, { maxBatches: 1 });
        expect(partial.closed).toBeLessThanOrEqual(62); expect(partial.remaining).toBeGreaterThan(0);
      }
      const result = await closeProductionAgentWork(rt, address);
      expect(result.remaining).toBe(0); expect(result.active).toBe(false);
      expect(await closeProductionAgentWork(rt, address)).toEqual({ closed: 0, remaining: 0, active: false });
      snapshots.push({ index: await readAgentWorkIndex(db, address), open: await readAgentWorkOpen(db, address.accountId), works: await Promise.all(works.map((work) => readAgentWork(db, address, work.workId))) });
    }
    expect(snapshots[0]).toEqual(snapshots[1]);
  });
  test("a lapsed claim follows the current choice rather than its former claimant", async () => {
    const db = await startedProduction(); const [work] = await seed(db, 1, 1); let now = CLOCK_MS; const rt = runtimeOver(db, null, () => now);
    const address = { accountId: ADDRESS.accountId, productionId: work!.productionId };
    await claimAgentWork(rt, address, { workId: work!.workId, owner: "assistant:client", taskFor });
    await setAgentExecutor(rt, address, { person: OWNER, executor: "studio", expectedRevision: 0 });
    now += 1_801_001;
    expect(await claimAgentWork(rt, address, { workId: work!.workId, owner: "assistant:client", taskFor })).toBeNull();
    const runner = await claimAgentRunner(rt, address);
    const next = await claimAgentWork(rt, address, { workId: work!.workId, owner: "studio-work", runner: runner!, taskFor });
    expect(next?.executor).toBe("studio"); expect(next?.lease?.epoch).toBe(2);
  });
});
