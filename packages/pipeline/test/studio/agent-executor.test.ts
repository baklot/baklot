import { describe, expect, test } from "bun:test";
import { AgentAccessLost, assertAgentAccessCurrent, revokeToken, verifyAccessToken } from "../../../../apps/studio/server/oauth.ts";
import { oauthRoutes } from "../../../../apps/studio/server/routes/oauth.ts";
import { connectAgent, registeredClient, signIn, verifierOf, withServer } from "../../../../apps/studio/test/agent-support.ts";
import { testDeps } from "../../../../apps/studio/test/support.ts";
import taskFixture from "../../../../contracts/studio/agent-task/valid-pages.json";
import workFixture from "../../../../contracts/studio/agent-work/valid-queued.json";
import { studioAgentTaskSchema } from "../../../core/src/studio/agent-task.ts";
import { studioAgentWorkRecordSchema, type StudioAgentWorkRecord } from "../../../core/src/studio/agent-work.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import type { StudioPerson } from "../../src/hosted/studio/contract.ts";
import { listAgentWorkForExecutor, readAgentExecutor, reholdUnconfirmedEditorialWork, setAgentExecutor } from "../../src/hosted/studio/agent-executor.ts";
import { fencedAgentResultDatabase } from "../../src/hosted/studio/agent-candidates.ts";
import { initialStudioOwnerRoster, nextStudioOwnerRoster, parseStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../src/hosted/studio/person-admission-state.ts";
import { agentExecutorPath, agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, closeProductionAgentWork, emptyAgentWorkIndex, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "../../src/hosted/studio/agent-records.ts";
import { claimAgentRunner, claimAgentWork, finishAgentWork, holdAgentWork, releaseAgentWorkClaim, supersedeAgentWork, type AgentRunnerLease } from "../../src/hosted/studio/agent-work.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../src/hosted/studio/resume-hold.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath, type StudioIndexEntry } from "../../src/hosted/studio/production-index.ts";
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
  // A production is listed only once its account index entry is committed (production-listing.ts), as the commission commits it.
  await db.transaction(async (tx) => {
    const indexPath = studioIndexPath(ADDRESS.accountId);
    const current = await tx.get<{ readonly productions: readonly StudioIndexEntry[] }>(indexPath);
    const added = Array.from({ length: productions }, (_, index) => ({ productionId: `production-${index}`, createdAt: new Date(CLOCK_MS).toISOString() }));
    tx.set(indexPath, { format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [...(current?.productions ?? []), ...added] });
  });
  return works;
}

function conflictingSnapshots(db: StateDatabase, winner: "claim" | "switch") {
  let generation = 0;
  const attempts = { claim: 0, switch: 0 };
  const seen: { name: "claim" | "switch"; value: unknown }[] = [];
  const bothRead = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<void>();
  const wrap = (name: "claim" | "switch"): StateDatabase => ({
    get: <T>(path: string) => {
      if (path === agentExecutorPath(ADDRESS.accountId)) throw new Error("executor choice must be read inside the transaction");
      return db.get<T>(path);
    },
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      for (; ;) {
        const attempt = ++attempts[name]; const start = generation;
        const writes: { path: string; value: unknown; create: boolean }[] = [];
        const reads = new Map<string, unknown>();
        const tx: StateTransaction & { delete(path: string): void } = {
          async get<V>(path: string): Promise<V | null> {
            if (!reads.has(path)) reads.set(path, await db.get(path));
            const value = reads.get(path) as V | null;
            if (attempt === 1 && path === agentExecutorPath(ADDRESS.accountId)) {
              seen.push({ name, value });
              if (seen.length === 2) bothRead.resolve();
              await bothRead.promise;
              if (name !== winner) await committed.promise;
            }
            return value;
          },
          create: (path, value) => { writes.push({ path, value, create: true }); },
          set: (path, value) => { writes.push({ path, value, create: false }); },
          delete: () => { throw new Error("unexpected delete"); },
        };
        const result = await body(tx);
        if (attempt === 1 && name !== winner) await committed.promise;
        const applied = await db.transaction(async (real) => {
          if (generation !== start) return false;
          for (const write of writes) {
            if (write.create) real.create(write.path, write.value);
            else real.set(write.path, write.value);
          }
          if (writes.length) generation++;
          return true;
        });
        if (attempt === 1 && name === winner) committed.resolve();
        if (applied) return result;
      }
    },
  });
  return { claimDb: wrap("claim"), switchDb: wrap("switch"), attempts, seen };
}

describe("account executor choice", () => {
  test("removing owner standing prevents an authenticated agent's work claim and result write", async () => {
    const db = await startedProduction();
    const works = await seed(db, 2, 1);
    const address = { accountId: ADDRESS.accountId, productionId: works[0]!.productionId };
    const deps = testDeps({ db, databaseUid: "11111111-1111-4111-8111-111111111111", clock: { now: () => CLOCK_MS } });
    const session = await signIn(deps, ADDRESS.accountId);
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([`${ADDRESS.accountId}@example.test`])); });
    await withServer(deps, [oauthRoutes], async (port) => {
      const clientId = await registeredClient(port);
      const issued = await connectAgent(port, deps, session, clientId, verifierOf());
      const agent = await verifyAccessToken(deps, issued.access);
      if (agent === null) throw new Error("agent was not admitted");
      const authority = (tx: StateTransaction) => assertAgentAccessCurrent(tx, agent, CLOCK_MS);
      const rt = runtimeOver(db, null);
      const claimed = await claimAgentWork(rt, address, { workId: works[0]!.workId, owner: `assistant:${clientId}`, taskFor, authority });
      expect(claimed?.state).toBe("running");
      const resultDb = fencedAgentResultDatabase(db, address, null, authority);
      await resultDb.transaction(async (tx) => { tx.set("proof/result", { value: "allowed" }); });
      await db.transaction(async (tx) => {
        const roster = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
        tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, []));
      });
      const before = db.exportDocuments();
      await expect(claimAgentWork(rt, address, { workId: works[1]!.workId, owner: `assistant:${clientId}`, taskFor, authority })).rejects.toBeInstanceOf(AgentAccessLost);
      await expect(resultDb.transaction(async (tx) => { tx.set("proof/result", { value: "denied" }); })).rejects.toBeInstanceOf(AgentAccessLost);
      expect(db.exportDocuments()).toEqual(before);
    });
  });

  test("a revoked connected agent cannot claim work in its committing transaction", async () => {
    const db = await startedProduction();
    const works = await seed(db, 2, 1);
    const address = { accountId: ADDRESS.accountId, productionId: works[0]!.productionId };
    const deps = testDeps({ db, clock: { now: () => CLOCK_MS } });
    const session = await signIn(deps, ADDRESS.accountId);
    await withServer(deps, [oauthRoutes], async (port) => {
      const clientId = await registeredClient(port);
      const issued = await connectAgent(port, deps, session, clientId, verifierOf());
      const agent = await verifyAccessToken(deps, issued.access);
      if (agent === null) throw new Error("agent was not admitted");
      const authority = (tx: StateTransaction) => assertAgentAccessCurrent(tx, agent, CLOCK_MS);
      const rt = runtimeOver(db, null);
      const claimed = await claimAgentWork(rt, address, { workId: works[0]!.workId, owner: `assistant:${clientId}`, taskFor, authority });
      expect(claimed?.state).toBe("running");
      if (!claimed?.lease) throw new Error("work was not claimed");
      const resultDb = fencedAgentResultDatabase(db, address, null, authority);
      await resultDb.transaction(async (tx) => { tx.set("proof/result", { value: "allowed" }); });
      await revokeToken(deps, new URLSearchParams({ token: issued.access, client_id: clientId }));
      const before = db.exportDocuments();
      await expect(claimAgentWork(rt, address, { workId: works[1]!.workId, owner: `assistant:${clientId}`, taskFor, authority })).rejects.toBeInstanceOf(AgentAccessLost);
      const transition = { workId: claimed.workId, lease: claimed.lease, authority };
      await expect(holdAgentWork(rt, address, { ...transition, reason: "binding_unavailable", detail: "held" })).rejects.toBeInstanceOf(AgentAccessLost);
      await expect(supersedeAgentWork(rt, address, transition)).rejects.toBeInstanceOf(AgentAccessLost);
      await expect(releaseAgentWorkClaim(rt, address, transition)).rejects.toBeInstanceOf(AgentAccessLost);
      await expect(resultDb.transaction(async (tx) => { tx.set("proof/result", { value: "denied" }); })).rejects.toBeInstanceOf(AgentAccessLost);
      expect(db.exportDocuments()).toEqual(before);
    });
  });

  test("a paused production is omitted from work lists and executor-switch launches", async () => {
    const db = await startedProduction();
    const works = await seed(db, 2, 2);
    const paused = { accountId: ADDRESS.accountId, productionId: works[0]!.productionId };
    await db.transaction(async (tx) => {
      tx.set(studioResumeHoldPath(paused), {
        format: STUDIO_RESUME_HOLD_FORMAT, holdId: "12345678-1234-4123-8123-123456789abc",
        archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held",
      });
    });
    const observed = countingWrites(db);
    const rt = runtimeOver(observed.db, null);
    const before = await readAgentWork(db, paused, works[0]!.workId);
    expect((await listAgentWorkForExecutor(rt, ADDRESS.accountId, "assistant")).map((work) => work.workId)).toEqual([works[1]!.workId]);
    expect(observed.writes()).toBe(0);
    const choice = await setAgentExecutor(rt, paused, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(choice.candidates).toEqual([{ productionId: works[1]!.productionId, epoch: null }]);
    expect(observed.writes()).toBe(1);
    expect(await readAgentWork(db, paused, works[0]!.workId)).toEqual(before);
  });
  test("archived work is hidden and cannot be claimed, but restored and pre-index work remains claimable", async () => {
    const db = await startedProduction();
    const works = await seed(db, 3, 3);
    const archived = { accountId: ADDRESS.accountId, productionId: works[0]!.productionId };
    const preindex = { accountId: ADDRESS.accountId, productionId: works[2]!.productionId };
    await db.transaction(async (tx) => {
      tx.set(studioIndexPath(ADDRESS.accountId), {
        format: STUDIO_PRODUCTION_INDEX_FORMAT,
        productions: works.slice(0, 2).map((work) => ({ productionId: work.productionId, createdAt: new Date(CLOCK_MS).toISOString() })),
      });
      tx.set(studioArchivedPath(ADDRESS.accountId), {
        format: STUDIO_ARCHIVED_FORMAT, productions: [{
          productionId: archived.productionId, archivedAt: new Date(CLOCK_MS).toISOString(), archivedBy: OWNER,
        }]
      });
    });
    const rt = runtimeOver(db, null);
    const before = await readAgentWork(db, archived, works[0]!.workId);
    expect((await listAgentWorkForExecutor(rt, ADDRESS.accountId, "assistant")).map((work) => work.workId)).toEqual([works[1]!.workId]);
    expect(await claimAgentWork(rt, archived, { workId: works[0]!.workId, owner: "assistant:client", taskFor })).toBeNull();
    expect(await claimAgentRunner(rt, archived)).toBeNull();
    expect(await readAgentWork(db, archived, works[0]!.workId)).toEqual(before);
    expect((await claimAgentWork(rt, preindex, { workId: works[2]!.workId, owner: "assistant:client", taskFor }))?.state).toBe("running");
    const switched = await setAgentExecutor(rt, archived, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(switched.candidates).toEqual([{ productionId: works[1]!.productionId, epoch: null }]);
    await db.transaction(async (tx) => {
      tx.set(studioArchivedPath(ADDRESS.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: [] });
    });
    const runner = await claimAgentRunner(rt, archived);
    expect(runner).not.toBeNull();
    expect((await claimAgentWork(rt, archived, { workId: works[0]!.workId, owner: "studio-work", runner: runner!, taskFor }))?.state).toBe("running");
  });
  test("switching 200 unclaimed works across 30 productions writes only the setting", async () => {
    const db = await startedProduction(); const works = await seed(db, 200, 30);
    const observed = countingWrites(db); const rt = runtimeOver(observed.db, null);
    expect(await readAgentExecutor(db, ADDRESS.accountId)).toEqual({ choice: "assistant", revision: 0 });
    const changed = await setAgentExecutor(rt, ADDRESS, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(observed.writes()).toBe(1); expect(changed.candidates).toHaveLength(30);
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
  test("claim and switch read the same snapshot and the losing transaction retries", async () => {
    for (const winner of ["claim", "switch"] as const) {
      const db = await startedProduction(); const [work] = await seed(db, 1, 1);
      const address = { accountId: ADDRESS.accountId, productionId: work!.productionId };
      const race = conflictingSnapshots(db, winner);
      const claim = claimAgentWork(runtimeOver(race.claimDb, null), address, { workId: work!.workId, owner: "assistant:client", taskFor });
      const change = setAgentExecutor(runtimeOver(race.switchDb, null), address, { person: OWNER, executor: "studio", expectedRevision: 0 });
      const [claimed] = await Promise.all([claim, change]);
      expect(race.seen).toHaveLength(2);
      expect(race.seen.map((item) => item.value)).toEqual([null, null]);
      expect(race.attempts[winner]).toBe(1);
      expect(race.attempts[winner === "claim" ? "switch" : "claim"]).toBe(2);
      expect(claimed?.executor ?? null).toBe(winner === "claim" ? "assistant" : null);
      expect((await readAgentWork(db, address, work!.workId))?.executor).toBe(winner === "claim" ? "assistant" : null);
      expect((await readAgentExecutor(db, ADDRESS.accountId)).choice).toBe("studio");
    }
  });
  test("a switch opens no re-hold transaction for a production with no editorial make in flight", async () => {
    const db = await startedProduction(); const [work] = await seed(db, 1, 1);
    const address = { accountId: ADDRESS.accountId, productionId: work!.productionId };
    let transactions = 0;
    const counted: StateDatabase = {
      get: (path) => db.get(path), listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
      transaction: (body) => { transactions++; return db.transaction(body); },
    };
    await reholdUnconfirmedEditorialWork(runtimeOver(counted, null), address);
    expect(transactions).toBe(0);
    await setAgentExecutor(runtimeOver(counted, null), address, { person: OWNER, executor: "studio", expectedRevision: 0 });
    expect(transactions).toBe(1);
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
