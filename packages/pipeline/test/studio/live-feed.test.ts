import { describe, expect, test } from "bun:test";
import { STUDIO_LIVE_RING, validateStudioLiveHead } from "../../../core/src/studio/live.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, type StateDatabase } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import { hasStudioHoldWriterCutover } from "../../src/hosted/studio/hold-writer-cutover.ts";
import {
  bumpStudioLive, readStudioLiveChanges, readStudioLiveHead, readStudioPresence, studioLiveHeadPath, studioLiveInner, studioLiveTouchOf,
  studioPresencePath, withStudioLiveFeed, writeStudioPresence,
} from "../../src/hosted/studio/live-feed.ts";
import { loadStudioStageRegistry } from "../../src/hosted/studio/stage-registry.ts";

const address = { accountId: "acct-owner", productionId: "prod-one" };
const production = hostedProductionPath(address.accountId, address.productionId);
const b64 = (text: string): string => Buffer.from(text, "utf8").toString("base64url");
const clock = (): number => Date.UTC(2026, 10, 20, 10, 0, 0);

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

  test("calls and notes name their stage, and a stage nobody knows names every stage", () => {
    expect(studioLiveTouchOf(`${production}/stageCalls/storyboard`)).toEqual({ production: address, stages: ["storyboard"], kind: "call" });
    expect(studioLiveTouchOf(`${production}/stageNotes/storyboard`)).toEqual({ production: address, stages: ["storyboard"], kind: "note" });
    expect(studioLiveTouchOf(`${production}/stageCalls/not-a-stage`)).toEqual({ production: address, stages: "all", kind: "call" });
  });

  test("policy is the team, an import is an import, and any other record under the production is work", () => {
    expect(studioLiveTouchOf(`${production}/policy/00000000000000000002`)).toEqual({ production: address, stages: "all", kind: "team" });
    expect(studioLiveTouchOf(`${production}/imported/index`)).toEqual({ production: address, stages: "all", kind: "import" });
    expect(studioLiveTouchOf(`${production}/invitations/inv_one`)).toEqual({ production: address, stages: "all", kind: "work" });
    expect(studioLiveTouchOf(production)).toEqual({ production: address, stages: "all", kind: "work" });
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

  test("one transaction leaves one entry naming the union of what it wrote, and a read or a failed write leaves none", async () => {
    const db = new MemoryStateDatabase();
    const live = withStudioLiveFeed(db, { clock });
    await live.transaction(async (tx) => {
      tx.set(`${production}/stageNotes/storyboard`, { note: 1 });
      tx.set(`${production}/stageCalls/sources`, { call: 1 });
      tx.set(`${production}/policy/00000000000000000002`, { team: 1 });
    });
    await live.flushLive();
    expect(await entries(db)).toEqual([{ seq: 1, at: "2026-11-20T10:00:00.000Z", stages: "all", kinds: ["call", "note", "team"] }]);
    await live.transaction(async (tx) => { await tx.get(`${production}/stageNotes/storyboard`); });
    await expect(live.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, { note: 2 }); throw new Error("refused"); })).rejects.toThrow("refused");
    await live.flushLive();
    expect((await entries(db)).length).toBe(1);
    await live.transaction(async (tx) => { tx.set(`${production}/stageNotes/storyboard`, { note: 3 }); });
    await live.flushLive();
    const events = await entries(db);
    expect(events.map((event) => event.seq)).toEqual([1, 2]);
    expect(events[1]).toEqual({ seq: 2, at: "2026-11-20T10:00:00.000Z", stages: ["storyboard"], kinds: ["note"] });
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
    expect(await entries(db)).toEqual([{ seq: 1, at: "2026-11-20T10:00:00.000Z", stages: ["sources"], kinds: ["call"] }]);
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

  test("the ring keeps the last hundred, and a cursor behind it asks for a reset", async () => {
    const db = new MemoryStateDatabase();
    for (let index = 0; index < STUDIO_LIVE_RING + 5; index++) await bumpStudioLive(db, address, { stages: ["storyboard"], kinds: ["note"] }, { clock });
    const head = await readStudioLiveHead(db, address);
    expect(head.seq).toBe(STUDIO_LIVE_RING + 5);
    expect(head.events.length).toBe(STUDIO_LIVE_RING);
    expect(head.events[0]?.seq).toBe(6);
    expect(validateStudioLiveHead(head).valid).toBe(true);
    expect(await readStudioLiveChanges(db, address, 105)).toEqual({ seq: 105, events: [], reset: false });
    expect((await readStudioLiveChanges(db, address, 104)).events.map((event) => event.seq)).toEqual([105]);
    expect((await readStudioLiveChanges(db, address, 5)).events.length).toBe(100);
    expect(await readStudioLiveChanges(db, address, 4)).toEqual({ seq: 105, events: [], reset: true });
    expect(await readStudioLiveChanges(db, address, 106)).toEqual({ seq: 105, events: [], reset: true });
    expect(await readStudioLiveChanges(db, { accountId: "acct-owner", productionId: "never-written" }, 0)).toEqual({ seq: 0, events: [], reset: false });
  });

  test("a head that is not valid is an error, never an empty ring", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), { schemaVersion: 1, format: "studio-live-head-v1", seq: 3, events: [] }); });
    await expect(readStudioLiveHead(db, address)).resolves.toMatchObject({ seq: 3 });
    await db.transaction(async (tx) => { tx.set(studioLiveHeadPath(address), { schemaVersion: 1, format: "studio-live-head-v1", seq: 4, events: [{ seq: 3, at: "2026-11-20T10:00:00.000Z", stages: "all", kinds: ["work"] }] }); });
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
