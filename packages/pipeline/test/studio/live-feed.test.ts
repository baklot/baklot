import { describe, expect, test } from "bun:test";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import { STUDIO_LIVE_RING, validateStudioLiveHead } from "../../../core/src/studio/live.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { readStudioActJournal } from "../../src/hosted/studio/act-journal-store.ts";
import { ensureStudioTitle } from "../../src/hosted/studio/commission.ts";
import { hasStudioHoldWriterCutover } from "../../src/hosted/studio/hold-writer-cutover.ts";
import {
  bumpStudioLive, cutStudioLiveEvent, readStudioLiveChanges, readStudioLiveHead, readStudioPresence, studioLiveHeadPath, studioLiveInner,
  studioLiveLastVisible, studioLiveRead, studioLiveTouchOf, studioPresencePath, withStudioLiveFeed, writeStudioPresence, type StudioLiveVisible,
} from "../../src/hosted/studio/live-feed.ts";
import { STUDIO_GATE_RELEASE } from "../../src/hosted/studio/release-data.ts";
import { recordStageCall, type StageId } from "../../src/hosted/studio/stage-calls.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { fixedAgentReadiness } from "./fixtures/readiness-port.ts";

const address = { accountId: "acct-owner", productionId: "prod-one" };
const production = hostedProductionPath(address.accountId, address.productionId);
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
/** Stages in the registry's order, which is the order an entry names them in. */
const inRegistryOrder = (...stages: StageId[]): StageId[] => {
  const order = loadStudioStageRegistry().inPhaseOrder.map((stage) => stage.id);
  return [...stages].sort((a, b) => order.indexOf(a) - order.indexOf(b));
};
const clock = (): number => Date.UTC(2026, 10, 20, 10, 0, 0);
const AT = "2026-11-20T10:00:00.000Z";
const seeing = (...stages: StageId[]): StudioLiveVisible => new Set(stages);

describe("which stages a write touches", () => {
  const primary = loadStudioStageRegistry().byId["storyboard"].artifacts.primary;

  test("an artifact touches the stages whose patterns claim it, and an unclaimed one touches every stage", () => {
    expect(typeof primary).toBe("string");
    const touched = studioLiveTouchOf(`${production}/artifacts/${b64(String(primary))}`);
    expect(touched?.kind).toBe("artifact");
    expect(touched?.production).toEqual(address);
    expect(touched?.stages).not.toBe("all");
    expect(touched?.stages).toContain("storyboard");
    expect(studioLiveTouchOf(`${production}/artifacts/${b64("nothing/claims-this/at-all")}`)).toEqual({ production: address, stages: "all", kind: "artifact" });
  });

  test("calls, notes and the records whose path names a stage touch that stage, and a stage nobody knows names every stage", () => {
    expect(studioLiveTouchOf(`${production}/stageCalls/storyboard`)).toEqual({ production: address, stages: ["storyboard"], kind: "call" });
    expect(studioLiveTouchOf(`${production}/stageNotes/storyboard`)).toEqual({ production: address, stages: ["storyboard"], kind: "note" });
    for (const family of ["studyRequests", "agentCandidateHeads", "agentReadHeads"]) {
      expect(studioLiveTouchOf(`${production}/${family}/sources`)).toEqual({ production: address, stages: ["sources"], kind: "work" });
      expect(studioLiveTouchOf(`${production}/${family}/not-a-stage`)).toEqual({ production: address, stages: "all", kind: "work" });
    }
    expect(studioLiveTouchOf(`${production}/stageCalls/not-a-stage`)).toEqual({ production: address, stages: "all", kind: "call" });
  });

  test("policy is the team, an import is an import, and any other record under the production is work", () => {
    expect(studioLiveTouchOf(`${production}/policy/00000000000000000002`)).toEqual({ production: address, stages: "all", kind: "team" });
    expect(studioLiveTouchOf(`${production}/imported/index`)).toEqual({ production: address, stages: "all", kind: "import" });
    expect(studioLiveTouchOf(`${production}/invitations/inv_one`)).toEqual({ production: address, stages: "all", kind: "work" });
    expect(studioLiveTouchOf(`${production}/controller/current`)).toEqual({ production: address, stages: "all", kind: "work" });
    expect(studioLiveTouchOf(production)).toEqual({ production: address, stages: "all", kind: "work" });
  });

  test("the production's internal bookkeeping touches nothing, but the pause that a page shows is work", () => {
    for (const record of ["acts", "afterWork", "rendererWait", "sendPermits", "agentRetirement"]) {
      expect(studioLiveTouchOf(`${production}/studioWork/${record}`)).toBeNull();
    }
    expect(studioLiveTouchOf(`${production}/studioWork/resumeHold`)).toEqual({ production: address, stages: "all", kind: "work" });
  });

  test("the feed's own record, an action and everything outside a production touch nothing", () => {
    for (const path of [studioLiveHeadPath(address), hostedActionPath(address.accountId, "action-1"), "studioMembers/acct-member", studioPresencePath(address),
      "hostedAccounts/not+base64/productions/also+not", `hostedAccounts/${b64("a")}/productions`]) {
      expect(studioLiveTouchOf(path)).toBeNull();
    }
  });
});

describe("the live feed around a database", () => {
  async function entries(db: StateDatabase) {
    return (await readStudioLiveHead(db, address)).events;
  }

  test("a transaction leaves an entry for each set of stages it wrote to, kinds that wrote the same stages together, and a read or a failed write leaves none", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, { note: 1 });
      tx.set(`${production}/stageCalls/storyboard`, { call: 1 });
      tx.set(`${production}/stageCalls/sources`, { call: 2 });
      tx.set(`${production}/policy/00000000000000000002`, { team: 1 });
    });
    await live.flushLive();
    // Kinds are in the contract's order, an entry's stages in the registry's; a kind that touched two stages is one entry for both.
    expect(await entries(db)).toEqual([
      { seq: 1, at: AT, stages: inRegistryOrder("sources", "storyboard"), kinds: ["call"] },
      { seq: 2, at: AT, stages: ["storyboard"], kinds: ["note"] },
      { seq: 3, at: AT, stages: "all", kinds: ["team"] },
    ]);
    await live.transaction(async (tx) => { await tx.get(`${production}/stageNotes/storyboard`); });
    await expect(live.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, { note: 2 }); throw new Error("refused"); })).rejects.toThrow("refused");
    await live.flushLive();
    expect((await entries(db)).length).toBe(3);
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, { note: 3 });
      tx.set(`${production}/stageCalls/storyboard`, { call: 3 });
    });
    await live.flushLive();
    const events = await entries(db);
    expect(events.map((event) => event.seq)).toEqual([1, 2, 3, 4]);
    expect(events[3]).toEqual({ seq: 4, at: AT, stages: ["storyboard"], kinds: ["call", "note"] });
  });

  test("a call on one stage with its journal entry is one entry for that stage, and a write to bookkeeping alone leaves none", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageCalls/brief`, { call: 1 });
      tx.set(`${production}/studioWork/acts`, { journal: 1 });
    });
    await live.transaction(async (tx) => { tx.set(`${production}/studioWork/afterWork`, { scheduled: 1 }); });
    await live.flushLive();
    expect(await entries(db)).toEqual([{ seq: 1, at: AT, stages: ["brief"], kinds: ["call"] }]);
  });

  test("kinds that changed different stages are different entries, so a person is never told a kind that only a stage they may not see changed", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/brief`, { note: 1 });
      tx.set(`${production}/stageCalls/storyboard`, { call: 1 });
    });
    await live.flushLive();
    const head = await readStudioLiveHead(db, address);
    expect(head.events).toEqual([
      { seq: 1, at: AT, stages: ["storyboard"], kinds: ["call"] },
      { seq: 2, at: AT, stages: ["brief"], kinds: ["note"] },
    ]);
    const approver = studioLiveRead(head, null, seeing("storyboard"));
    expect(approver).toEqual({ events: [], position: 1, reset: false });
    const told = studioLiveRead(head, 0, seeing("storyboard"));
    expect(told.events).toEqual([{ seq: 1, at: AT, stages: ["storyboard"], kinds: ["call"] }]);
    expect(JSON.stringify(told)).not.toContain("note");
    expect(JSON.stringify(told)).not.toContain("brief");
  });

  test("only the attempt that committed is kept when the store runs the body again", async () => {
    const db = new MemoryStateDatabase();
    const retrying: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: async (body) => {
        try { return await db.transaction(body); } catch { return db.transaction(body); }
      },
    };
    const live = withStudioLiveFeed(retrying, { clock });
    let attempt = 0;
    await live.transaction(async (tx) => {
      attempt++;
      if (attempt === 1) {
        tx.set(`${production}/stageNotes/storyboard`, { first: true });
        throw new Error("conflict");
      }
      tx.set(`${production}/stageCalls/sources`, { second: true });
    });
    await live.flushLive();
    expect(await entries(db)).toEqual([{ seq: 1, at: AT, stages: ["sources"], kinds: ["call"] }]);
  });

  test("a change to two productions leaves an entry in each, and the entries never record themselves", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const other = { accountId: "acct-owner", productionId: "prod-two" };
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, 1);
      tx.set(`${hostedProductionPath(other.accountId, other.productionId)}/stageNotes/sources`, 1);
    });
    await live.flushLive();
    expect((await entries(db)).map((event) => event.stages)).toEqual([["storyboard"]]);
    expect((await readStudioLiveHead(db, other)).events.map((event) => event.stages)).toEqual([["sources"]]);
  });

  test("the ring keeps the last hundred, and records the newest entry that left it for every stage and for all", async () => {
    const db = new MemoryStateDatabase();
    for (let index = 0; index < STUDIO_LIVE_RING + 5; index++) await bumpStudioLive(db, address, { stages: index % 2 === 0 ? ["storyboard"] : ["brief"], kinds: ["note"] }, { clock });
    await bumpStudioLive(db, address, { stages: "all", kinds: ["team"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(head.seq).toBe(STUDIO_LIVE_RING + 6);
    expect(head.events.length).toBe(STUDIO_LIVE_RING);
    expect(head.events[0]?.seq).toBe(7);
    expect(validateStudioLiveHead(head).valid).toBe(true);
    // Entries 1 to 6 left: the odd ones named storyboard (1, 3, 5), the even ones brief (2, 4, 6); none named all.
    expect(head.evicted).toEqual({ all: 0, stages: { storyboard: 5, brief: 6 } });
    await bumpStudioLive(db, address, { stages: "all", kinds: ["team"] }, { clock });
    await bumpStudioLive(db, address, { stages: "all", kinds: ["team"] }, { clock });
    // Entry 7 (storyboard) and 8 (brief) have left now; entry 106 was the team change, and nothing named all has left yet.
    expect((await readStudioLiveHead(db, address)).evicted).toEqual({ all: 0, stages: { storyboard: 7, brief: 8 } });
  });

  test("a head that is not valid is an error, never an empty ring", async () => {
    const db = new MemoryStateDatabase();
    const head = { schemaVersion: 1, format: "studio-live-head-v1", seq: 3, evicted: { all: 0, stages: {} }, events: [] };
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), { ...head, events: [{ seq: 3, at: AT, stages: "all", kinds: ["work"] }] }); });
    await expect(readStudioLiveHead(db, address)).resolves.toMatchObject({ seq: 3 });
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), { ...head, seq: 4, events: [{ seq: 3, at: AT, stages: "all", kinds: ["work"] }] }); });
    await expect(readStudioLiveHead(db, address)).rejects.toThrow("the live head is invalid");
    const { evicted: _evicted, ...old } = head;
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), old); });
    await expect(readStudioLiveHead(db, address)).rejects.toThrow("the live head is invalid");
  });

  test("a bump that fails three times is logged once without the production's name and never fails the write", async () => {
    const db = new MemoryStateDatabase();
    let calls = 0;
    const flaky: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: (body) => (++calls === 1 ? db.transaction(body) : Promise.reject(new Error("the store is down"))),
    };
    const live = withStudioLiveFeed(flaky, { clock });
    const lines: string[] = [];
    const original = console.log;
    console.log = (...parts: unknown[]) => { lines.push(parts.join(" ")); };
    try {
      await live.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, 1); });
      await live.flushLive();
    } finally {
      console.log = original;
    }
    expect(calls).toBe(4);
    expect(lines.length).toBe(1);
    const logged = JSON.parse(lines[0]!) as { event: string; production: string };
    expect(logged.event).toBe("live_bump_failed");
    expect(logged.production).toMatch(/^[0-9a-f]{12}$/);
    expect(lines[0]).not.toContain(address.productionId);
  });

  test("the body a caller passes keeps its name at the store, and a store wrapped twice is wrapped once", async () => {
    const db = new MemoryStateDatabase();
    const names: string[] = [];
    const watching: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: (body) => { names.push(body.name); return db.transaction(body); },
    };
    const live = withStudioLiveFeed(watching, { clock });
    await live.transaction(async function pinStageNoteMutation(tx) { tx.set(`${production}/stageNotes/storyboard`, 1); });
    await live.flushLive();
    expect(names[0]).toBe("pinStageNoteMutation");
    // The entry is itself a transaction at the store, under its own name, and records nothing.
    expect(names.length).toBe(2);
    expect(withStudioLiveFeed(live, { clock: () => 0 })).toBe(live);
    await withStudioLiveFeed(live, { clock }).transaction(async (tx) => { tx.set(`${production}/stageNotes/sources`, 1); });
    await live.flushLive();
    expect((await entries(db)).map((event) => event.seq)).toEqual([1, 2]);
  });

  test("what the feed wraps is still reachable, and a check on the kind of store sees through it", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    expect(studioLiveInner(live)).toBe(db);
    expect(studioLiveInner(db)).toBe(db);
    const simulated = async () => true;
    const runtime = (store: StateDatabase): StudioRuntime => ({ db: store, testOnlySimulatedHoldWriterCutover: simulated }) as unknown as StudioRuntime;
    expect(await live.transaction((tx) => hasStudioHoldWriterCutover(runtime(live), tx))).toBe(true);
    const notMemory: StateDatabase = { get: db.get.bind(db), listActions: db.listActions.bind(db), transaction: db.transaction.bind(db) };
    expect(await withStudioLiveFeed(notMemory, { clock }).transaction((tx) => hasStudioHoldWriterCutover(runtime(withStudioLiveFeed(notMemory, { clock })), tx))).toBe(false);
  });
});

describe("what a person is told of the log", () => {
  /** A production whose log has seen these entries, in order. `brief` is a stage the person under test may not see. */
  async function logged(changes: readonly { readonly stages: "all" | readonly StageId[]; readonly kinds: readonly ("artifact" | "call" | "note" | "team" | "work" | "import")[] }[]) {
    const db = new MemoryStateDatabase();
    for (const change of changes) await bumpStudioLive(db, address, change, { clock });
    return db;
  }
  const quiet: StudioLiveVisible = seeing("storyboard", "sources");

  test("a person who has been told nothing stands at the newest entry that concerns them and is sent none", async () => {
    const db = await logged([{ stages: ["brief"], kinds: ["note"] }, { stages: ["storyboard"], kinds: ["artifact"] }, { stages: ["brief"], kinds: ["call"] }]);
    expect(await readStudioLiveChanges(db, address, null, quiet)).toEqual({ events: [], position: 2, reset: false });
    expect(await readStudioLiveChanges(db, address, null, seeing("brief"))).toEqual({ events: [], position: 3, reset: false });
    expect(await readStudioLiveChanges(db, address, null, "all")).toEqual({ events: [], position: 3, reset: false });
    expect(await readStudioLiveChanges(db, address, null, seeing("sources"))).toEqual({ events: [], position: 0, reset: false });
  });

  test("a write the person may not see moves nothing they are sent: not their position, not an entry, not a reset", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }]);
    const before = await readStudioLiveChanges(db, address, 1, quiet);
    expect(before).toEqual({ events: [], position: 1, reset: false });
    const baseline = await readStudioLiveChanges(db, address, null, quiet);
    for (let index = 0; index < STUDIO_LIVE_RING * 3; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    // Three rings of writes they cannot see have gone by, the entry they were told long since left the ring, and nothing changed for them.
    expect((await readStudioLiveHead(db, address)).events.every((event) => event.stages !== "all" && event.stages[0] === "brief")).toBe(true);
    expect(await readStudioLiveChanges(db, address, 1, quiet)).toEqual(before);
    expect(await readStudioLiveChanges(db, address, null, quiet)).toEqual(baseline);
  });

  test("the next entry they may see arrives as an entry, not a reset, however many they may not see came between", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING * 2; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    await bumpStudioLive(db, address, { stages: ["sources"], kinds: ["call"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(head.events[0]!.seq).toBeGreaterThan(2);
    expect(studioLiveRead(head, 1, quiet)).toEqual({ events: [{ seq: head.seq, at: AT, stages: ["sources"], kinds: ["call"] }], position: head.seq, reset: false });
  });

  test("an entry they had not been told is a reset once it has left the ring, and only then", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }, { stages: ["sources"], kinds: ["call"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    // Entry 1 has left the ring, entry 2 (sources) has too: the person at 0 missed both, the person at 1 missed one, the person at 2 missed none.
    expect(head.events[0]!.seq).toBe(3);
    expect(head.evicted).toEqual({ all: 0, stages: { storyboard: 1, sources: 2 } });
    expect(studioLiveRead(head, 0, quiet)).toEqual({ events: [], position: 2, reset: true });
    expect(studioLiveRead(head, 1, quiet)).toEqual({ events: [], position: 2, reset: true });
    expect(studioLiveRead(head, 2, quiet)).toEqual({ events: [], position: 2, reset: false });
    // The one who sees only storyboard missed only entry 1: at 1 they are whole.
    expect(studioLiveRead(head, 1, seeing("storyboard"))).toEqual({ events: [], position: 1, reset: false });
    expect(studioLiveRead(head, 0, seeing("storyboard"))).toEqual({ events: [], position: 1, reset: true });
  });

  test("a cursor ahead of the log, such as one made up, is a reset", async () => {
    const db = await logged([{ stages: ["storyboard"], kinds: ["artifact"] }]);
    expect(await readStudioLiveChanges(db, address, 9, quiet)).toEqual({ events: [], position: 1, reset: true });
    expect(await readStudioLiveChanges(db, address, 2, "all")).toEqual({ events: [], position: 1, reset: true });
    expect(await readStudioLiveChanges(db, address, 1, "all")).toEqual({ events: [], position: 1, reset: false });
  });

  test("an entry that names every stage reaches every person, and one that names several is cut to the ones they may see", async () => {
    const db = await logged([{ stages: "all", kinds: ["team"] }, { stages: ["brief", "storyboard"], kinds: ["artifact"] }, { stages: ["brief"], kinds: ["note"] }]);
    const head = await readStudioLiveHead(db, address);
    expect(studioLiveRead(head, 0, quiet).events).toEqual([
      { seq: 1, at: AT, stages: "all", kinds: ["team"] },
      { seq: 2, at: AT, stages: ["storyboard"], kinds: ["artifact"] },
    ]);
    expect(studioLiveRead(head, 0, "all").events.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(studioLiveRead(head, 0, seeing("brief")).events.map((event) => event.stages)).toEqual(["all", ["brief"], ["brief"]]);
    expect(studioLiveLastVisible(head, seeing("sources"))).toBe(1);
    expect(cutStudioLiveEvent({ seq: 2, at: AT, stages: ["brief"], kinds: ["note"] }, quiet)).toBeNull();
    expect(cutStudioLiveEvent({ seq: 2, at: AT, stages: "all", kinds: ["team"] }, quiet)).toEqual({ seq: 2, at: AT, stages: "all", kinds: ["team"] });
  });

  test("the newest entry a person has been told stays known after it leaves the ring, through what left", async () => {
    const db = await logged([{ stages: ["sources"], kinds: ["call"] }]);
    for (let index = 0; index < STUDIO_LIVE_RING + 1; index++) await bumpStudioLive(db, address, { stages: ["brief"], kinds: ["note"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(head.events.some((event) => event.stages !== "all" && event.stages.includes("sources"))).toBe(false);
    expect(studioLiveLastVisible(head, seeing("sources"))).toBe(1);
    expect(studioLiveLastVisible(head, "all")).toBe(head.seq);
    expect(studioLiveRead(head, 1, seeing("sources"))).toEqual({ events: [], position: 1, reset: false });
  });
});

describe("a call recorded by the engine", () => {
  const viewOptions: StudioStageViewOptions = { reads: { release: STUDIO_GATE_RELEASE, agentGrants: [] }, hasPasskey: false, timeZone: "UTC" };

  test("is one entry for the stage it was made on, and the act journal written with it is bookkeeping that tells no one anything", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    const owner = { kind: "person" as const, accountId: "acct_live_owner" };
    const where = { accountId: owner.accountId, productionId: "studio-live-call" };
    await seedStudioStarter(db, where, owner, { clock });
    await ensureStudioTitle(db, where, "A production");
    const rt = {
      db: live, agentReadiness: fixedAgentReadiness(), interpreter: null, isProven: createIsProvenFromRegistry(loadControlsRegistry()),
      clock, leaseMs: 60_000, maxClockSkewMs: 1_000,
    } as StudioRuntime;
    const view = await readStudioStageCallView(rt, where, owner, "brief", viewOptions);
    await recordStageCall(rt, where, { person: owner, call: "accept", clientViewDigest: view.viewDigest, view });
    await live.flushLive();
    // The call really did write the act journal in the same transaction, and the journal is the only thing that is not the stage's own.
    expect(await readStudioActJournal(db, where)).not.toBeNull();
    const head = await readStudioLiveHead(db, where);
    expect(head.events).toEqual([{ seq: 1, at: AT, stages: ["brief"], kinds: ["call"] }]);
    // A person who may not see the brief is told nothing, and stands where they stood.
    expect(studioLiveRead(head, 0, seeing("storyboard"))).toEqual({ events: [], position: 0, reset: false });
    expect(studioLiveRead(head, null, seeing("storyboard"))).toEqual({ events: [], position: 0, reset: false });
    expect(studioLiveRead(head, 0, seeing("brief")).events).toEqual(head.events);
  });
});

describe("who is on the stages", () => {
  test("a person stays 75 seconds, once, and the ones whose time runs out first go when more than twenty are there", async () => {
    const db = new MemoryStateDatabase();
    let now = clock();
    const options = { clock: () => now };
    await writeStudioPresence(db, address, { accountId: "viewer-a", stageId: "storyboard" }, options);
    now += 30_000;
    await writeStudioPresence(db, address, { accountId: "viewer-b", stageId: null }, options);
    await writeStudioPresence(db, address, { accountId: "viewer-a", stageId: "sources" }, options);
    expect(await readStudioPresence(db, address, now)).toEqual([{ accountId: "viewer-b", stageId: null }, { accountId: "viewer-a", stageId: "sources" }]);
    now += 20_000;
    await writeStudioPresence(db, address, { accountId: "viewer-c", stageId: null }, options);
    // The first two ran out at 105 seconds; the third was there at 50 and has until 125.
    now += 56_000;
    expect((await readStudioPresence(db, address, now)).map((viewer) => viewer.accountId)).toEqual(["viewer-c"]);
    now += 20_000;
    expect(await readStudioPresence(db, address, now)).toEqual([]);
    for (let index = 0; index < 25; index++) {
      now += 1000;
      await writeStudioPresence(db, address, { accountId: `crowd-${String(index).padStart(2, "0")}`, stageId: null }, options);
    }
    const crowd = await readStudioPresence(db, address, now);
    expect(crowd.length).toBe(20);
    expect(crowd[0]?.accountId).toBe("crowd-05");
    expect(crowd.at(-1)?.accountId).toBe("crowd-24");
  });

  test("a record that is not valid names nobody, and presence is kept outside the production's records", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.set(studioPresencePath(address), { viewers: "everyone" }); });
    expect(await readStudioPresence(db, address, clock())).toEqual([]);
    expect(studioPresencePath(address)).toMatch(/^studioPresence\/[0-9a-f]{64}$/);
    expect(studioLiveTouchOf(studioPresencePath(address))).toBeNull();
  });
});
