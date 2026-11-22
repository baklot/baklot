import { describe, expect, test } from "bun:test";
import type { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import type { StateDatabase, StateTransaction } from "../../src/hosted/production-state.ts";
import { studioChangeSendPath, type StudioChangeSendMarker } from "../../src/hosted/studio/contract.ts";
import { studioProduction } from "../../src/hosted/studio/controller-core.ts";
import { PAGES_STATION } from "../../src/hosted/studio/interpretation-availability.ts";
import type { StudioTextPort } from "../../src/hosted/studio/interpretation.ts";
import { STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_INTERPRET_ACTION_KIND } from "../../src/hosted/studio/kind.ts";
import { readStudioOpenWork } from "../../src/hosted/studio/work-index.ts";
import { markStudioOpenWork } from "../../src/hosted/studio/open-work-index.ts";
import { ADDRESS, MODELS, NOW_MS, PERSON, ROUTING_TARGET, budgetsOf, changeContext, changeRequest, fakesWith, interpreterFor, requestCounts, seed, storedActions, storedOperations } from "./fixtures/interpretation-harness.ts";

const pinned = { keys: ["openai"] as const, routing: { mode: "pinned" as const, pin: MODELS.openaiCheap } };
const input = (requestId: string) => ({ address: ADDRESS, stationId: PAGES_STATION, person: PERSON, request: changeRequest(requestId), context: changeContext() });

/** Crash at the action create after recording which writes shared its transaction. */
function crashAtEnqueue(db: MemoryStateDatabase, point: "before-commit" | "after-commit") {
  const observed: { actionId: string; markerWritten: boolean }[] = [];
  let armed = true;
  const wrapped: StateDatabase = {
    get: <T>(path: string) => db.get<T>(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: async <T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> => {
      let markerWritten = false;
      let actionCreated = false;
      const result = await db.transaction(async (tx) => body({
        get: <V>(path: string) => tx.get<V>(path),
        create: <V>(path: string, value: V) => {
          if (path === "studioOpenWork/index") markerWritten = true;
          tx.create(path, value);
          if (armed && typeof value === "object" && value !== null && "kind" in value && value.kind === STUDIO_INTERPRET_ACTION_KIND && "id" in value && typeof value.id === "string") {
            actionCreated = true;
            observed.push({ actionId: value.id, markerWritten });
            if (point === "before-commit") {
              armed = false;
              throw new Error("simulated crash before enqueue commit");
            }
          }
        },
        set: <V>(path: string, value: V) => {
          if (path === "studioOpenWork/index") markerWritten = true;
          tx.set(path, value);
        },
        delete: (path) => tx.delete(path),
      }));
      if (armed && actionCreated && point === "after-commit") {
        armed = false;
        throw new Error("simulated crash after enqueue commit");
      }
      return result;
    },
  };
  return { db: wrapped, observed };
}

function pauseAfterCount(port: StudioTextPort, counted: () => void, resume: Promise<void>): StudioTextPort {
  return {
    ...port,
    async count(call, options) {
      const result = await port.count(call, options);
      counted();
      await resume;
      return result;
    },
  };
}

async function saveClaim(db: MemoryStateDatabase, requestId: string, claimId: string): Promise<void> {
  const marker: StudioChangeSendMarker = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId, expiresAtMs: NOW_MS + 60_000 };
  await db.transaction(async (tx) => tx.create(studioChangeSendPath(ADDRESS.accountId, ADDRESS.productionId, requestId), marker));
}

describe("interpretation open-work indexing", () => {
  test("a committed enqueue is discoverable even if the process dies before claiming it", async () => {
    const db = await seed(pinned);
    const requestId = "req-index-commit";
    await saveClaim(db, requestId, "current-claim");
    const artifact = await readStudioArtifact(db, { ...ADDRESS, artifactId: ROUTING_TARGET });
    if (artifact === null) throw new Error("quoted target missing");
    const request = changeRequest(requestId, undefined, ROUTING_TARGET);
    const quoted = { ...input(requestId), request: { ...request, target: { artifactId: ROUTING_TARGET, baseRevision: artifact.pointer.revision, baseDigest: artifact.pointer.digest } } };
    const initial = await studioProduction(db, ADDRESS);
    const probe = crashAtEnqueue(db, "after-commit");
    const fakes = fakesWith();

    expect(await readStudioOpenWork(db)).toEqual([]);
    await expect(interpreterFor(probe.db, fakes).interpret({ ...quoted, sendClaimId: "current-claim" })).rejects.toThrow("simulated crash after enqueue commit");
    expect(probe.observed).toHaveLength(1);
    expect(probe.observed[0]?.markerWritten).toBe(true);
    expect(await readStudioOpenWork(db)).toEqual([{ ...ADDRESS, sinceMs: NOW_MS, revision: 1 }]);
    expect(await storedActions(db)).toMatchObject([{ id: probe.observed[0]?.actionId, kind: STUDIO_INTERPRET_ACTION_KIND, status: "pending" }]);
    expect((await studioProduction(db, ADDRESS)).revision).toBe(initial.revision + 1);
    expect(storedOperations(db)).toEqual([]);
    expect(requestCounts(fakes).paid).toBe(0);
  });

  test("an aborted enqueue rolls back the staged marker, production and action together", async () => {
    const db = await seed(pinned);
    const initial = await studioProduction(db, ADDRESS);
    const probe = crashAtEnqueue(db, "before-commit");
    const fakes = fakesWith();

    await expect(interpreterFor(probe.db, fakes).interpret(input("req-index-abort"))).rejects.toThrow("simulated crash before enqueue commit");
    expect(probe.observed).toHaveLength(1);
    expect(probe.observed[0]?.markerWritten).toBe(true);
    expect(await readStudioOpenWork(db)).toEqual([]);
    expect(await storedActions(db)).toEqual([]);
    expect(await studioProduction(db, ADDRESS)).toEqual(initial);
    expect(storedOperations(db)).toEqual([]);
    const budgets = await budgetsOf(db);
    for (const budget of [budgets.production, budgets.station]) expect(budget?.reservedMicros).toBe(0);
    expect(requestCounts(fakes).paid).toBe(0);
  });

  test("a replaced send claim refuses enqueue without writing a marker", async () => {
    const db = await seed(pinned);
    const requestId = "req-index-stale-claim";
    await saveClaim(db, requestId, "replacement-claim");
    const fakes = fakesWith();

    await expect(interpreterFor(db, fakes).interpret({ ...input(requestId), sendClaimId: "stale-claim" })).rejects.toThrow("the change send claim moved");
    expect(await readStudioOpenWork(db)).toEqual([]);
    expect(await storedActions(db)).toEqual([]);
    expect(storedOperations(db)).toEqual([]);
    expect(requestCounts(fakes).paid).toBe(0);
  });

  test("quoting and a price over the approved ceiling do not mark work", async () => {
    const db = await seed(pinned);
    const fakes = fakesWith();
    const interpreter = interpreterFor(db, fakes);
    const request = input("req-index-quote");

    expect((await interpreter.quote(request)).kind).toBe("quoted");
    expect((await interpreter.interpret({ ...request, ceilingMicros: 0 })).kind).toBe("over_quote");
    expect(await readStudioOpenWork(db)).toEqual([]);
    expect(await storedActions(db)).toEqual([]);
    expect(storedOperations(db)).toEqual([]);
    expect(requestCounts(fakes).paid).toBe(0);
  });

  test("replaying the same enqueue does not overwrite a newer open-work revision", async () => {
    const db = await seed(pinned);
    const probe = crashAtEnqueue(db, "after-commit");
    const fakes = fakesWith();
    const secondEnqueue = Promise.withResolvers<void>();
    let secondCountFinished = false;
    let blocked = false;
    const secondDb: StateDatabase = {
      get: (path) => db.get(path),
      listActions: (accountId, productionId) => db.listActions(accountId, productionId),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        if (secondCountFinished && !blocked) {
          blocked = true;
          secondEnqueue.resolve();
          await resumeSecond.promise;
        }
        return db.transaction(body);
      },
    };
    const firstCounted = Promise.withResolvers<void>();
    const secondCounted = Promise.withResolvers<void>();
    const resumeFirst = Promise.withResolvers<void>();
    const resumeSecond = Promise.withResolvers<void>();
    const first = interpreterFor(probe.db, fakes, { wrap: (port) => pauseAfterCount(port, () => firstCounted.resolve(), resumeFirst.promise) });
    const second = interpreterFor(secondDb, fakes, {
      wrap: (port) => ({
        ...port,
        async count(call, options) {
          const result = await port.count(call, options);
          secondCountFinished = true;
          secondCounted.resolve();
          return result;
        },
      }),
    });
    const request = input("req-index-replay");

    const firstCall = first.interpret(request).then(() => null, (error: unknown) => error);
    const secondCall = second.interpret(request);
    await Promise.all([firstCounted.promise, secondCounted.promise]);
    await secondEnqueue.promise;
    resumeFirst.resolve();
    const crash = await firstCall;
    expect(crash).toBeInstanceOf(Error);
    expect((crash as Error).message).toBe("simulated crash after enqueue commit");
    expect(await readStudioOpenWork(db)).toEqual([{ ...ADDRESS, sinceMs: NOW_MS, revision: 1 }]);
    expect(requestCounts(fakes).paid).toBe(0);

    await db.transaction((tx) => markStudioOpenWork(tx, ADDRESS, NOW_MS + 1));
    expect(await readStudioOpenWork(db)).toEqual([{ ...ADDRESS, sinceMs: NOW_MS, revision: 2 }]);
    resumeSecond.resolve();
    expect((await secondCall).kind).toBe("proposal");
    expect(await readStudioOpenWork(db)).toEqual([{ ...ADDRESS, sinceMs: NOW_MS, revision: 2 }]);
    expect(await storedActions(db)).toHaveLength(1);
    expect(requestCounts(fakes).paid).toBe(1);
  });
});
