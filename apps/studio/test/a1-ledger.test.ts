import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { Action, StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { STUDIO_PROOF_ACCOUNT_CEILING_MICROS } from "../../../packages/pipeline/src/hosted/studio/proof-policy.ts";
import {
  A1_LEDGER_FORMAT,
  A1_LEDGER_PATH,
  A1_LIMIT_MICROS,
  A1_MAX_ENTRIES,
  A1_SETTLEMENT_FORMAT,
  A1Refused,
  a1Dollars,
  a1ReservationIdFor,
  a1ModeFrom,
  a1PinnedDatabase,
  a1Preflight,
  a1Standing,
  openA1Ledger,
  parseA1Ledger,
  parseA1Settlement,
  readA1Ledger,
  readA1Standing,
  reserveA1,
  runA1Mode,
  settleA1,
  studioDeployedDatabase,
  type A1Ledger,
  type A1Standing,
} from "../proof/a1-ledger.ts";
import { PROOF_TOTAL_MICROS } from "../proof/deployed.ts";

const NOW = Date.UTC(2026, 10, 24, 12, 0, 0);
const DIGEST = `sha256:${"a".repeat(64)}`;
const OTHER_DIGEST = `sha256:${"b".repeat(64)}`;

/** A database that keeps every path a transaction wrote, so a test can prove the ledger touches its one document only. */
class RecordingDatabase implements StateDatabase {
  readonly writes: string[] = [];
  constructor(readonly inner: MemoryStateDatabase = new MemoryStateDatabase()) { }
  transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return this.inner.transaction((tx) => body({
      get: (path) => tx.get(path),
      create: (path, value) => { this.writes.push(path); tx.create(path, value); },
      set: (path, value) => { this.writes.push(path); tx.set(path, value); },
      delete: (path) => { this.writes.push(path); tx.delete(path); },
    }));
  }
  get<T>(path: string): Promise<T | null> { return this.inner.get(path); }
  listActions(accountKey: string, productionId?: string): Promise<Action[]> { return this.inner.listActions(accountKey, productionId); }
}

async function opened(): Promise<RecordingDatabase> {
  const db = new RecordingDatabase();
  await openA1Ledger(db, { database: "studio", by: "github-actions[bot]", now: NOW });
  db.writes.length = 0;
  return db;
}

async function stored(db: StateDatabase): Promise<unknown> {
  return db.get<unknown>(A1_LEDGER_PATH);
}

async function refusal(promise: Promise<unknown>): Promise<A1Refused> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof A1Refused) return error;
    throw error;
  }
  throw new Error("the ledger accepted what it must refuse");
}

const reserve = async (db: StateDatabase, id: string, capMicros: number, at = NOW): Promise<A1Standing> => (await reserveA1(db, { id, label: "paid-routes", runId: "4410", capMicros, attempt: 1, now: at })).standing;

describe("A1 ledger: the contract", () => {
  test("the limit is A1's $100, the same figure the studio's proof policy and the deployed proof name", () => {
    expect(A1_LIMIT_MICROS).toBe(100_000_000);
    expect(A1_LIMIT_MICROS).toBe(STUDIO_PROOF_ACCOUNT_CEILING_MICROS);
    expect(A1_LIMIT_MICROS).toBe(PROOF_TOTAL_MICROS);
    expect(A1_LEDGER_PATH).toBe("studioProof/a1");
    expect(A1_LEDGER_FORMAT).toBe("studio-proof-a1-v1");
  });

  test("an opened ledger is exactly { format, limitMicros, entries } with one open entry, and it grants nothing twice", async () => {
    const db = new RecordingDatabase();
    const first = await openA1Ledger(db, { database: "studio", by: "github-actions[bot]", now: NOW });
    expect(first.outcome).toBe("opened");
    expect(await stored(db)).toEqual({
      format: "studio-proof-a1-v1",
      limitMicros: 100_000_000,
      entries: [{ kind: "open", database: "studio", by: "github-actions[bot]", at: new Date(NOW).toISOString() }],
    });
    expect(db.writes).toEqual([A1_LEDGER_PATH]);
    const before = await stored(db);
    const again = await openA1Ledger(db, { database: "studio", by: "someone-else", now: NOW + 1000 });
    expect(again.outcome).toBe("already_open");
    expect(await stored(db)).toEqual(before);
    expect(first.standing).toMatchObject({ limitMicros: 100_000_000, spentMicros: 0, openMicros: 0, remainingMicros: 100_000_000 });
  });

  test("opening names a real database and actor, and a ledger that is there but wrong is refused, not replaced", async () => {
    const db = new RecordingDatabase();
    expect((await refusal(openA1Ledger(db, { database: "", by: "x", now: NOW }))).code).toBe("invalid");
    expect((await refusal(openA1Ledger(db, { database: "studio", by: "bad actor", now: NOW }))).code).toBe("invalid");
    expect(await stored(db)).toBeNull();
    await db.transaction(async (tx) => { tx.create(A1_LEDGER_PATH, { format: "studio-proof-a1-v1", limitMicros: 1, entries: [] }); });
    expect((await refusal(openA1Ledger(db, { database: "studio", by: "x", now: NOW }))).code).toBe("limit_mismatch");
  });
});

describe("A1 ledger: nothing exists until the operator opens it", () => {
  test("every operation refuses while the document is absent, and none of them creates it", async () => {
    const db = new RecordingDatabase();
    expect((await refusal(readA1Standing(db))).code).toBe("not_open");
    expect((await refusal(reserve(db, "paid-routes-1-1", 15_000_000))).code).toBe("not_open");
    expect((await refusal(settleA1(db, { id: "paid-routes-1-1", spentMicros: 0, basis: "run-not-started", evidence: null, now: NOW }))).code).toBe("not_open");
    expect(await readA1Ledger(db)).toBeNull();
    expect(await stored(db)).toBeNull();
    expect(db.writes).toEqual([]);
  });
});

describe("A1 ledger: reserve before the first call, settle afterwards", () => {
  test("a reservation holds its cap, and the preflight is spent plus open reservations plus the cap against the limit", async () => {
    const db = await opened();
    const first = await reserve(db, "paid-routes-4410-1", 15_000_000);
    expect(first).toMatchObject({ spentMicros: 0, openMicros: 15_000_000, remainingMicros: 85_000_000 });
    expect(first.open).toEqual([{ id: "paid-routes-4410-1", label: "paid-routes", runId: "4410", capMicros: 15_000_000, at: new Date(NOW).toISOString() }]);
    const settled = await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 4_490_000, basis: "run", evidence: DIGEST, now: NOW + 1 });
    expect(settled.overrun).toBe(false);
    expect(settled.standing).toMatchObject({ spentMicros: 4_490_000, openMicros: 0, remainingMicros: 95_510_000, open: [] });
    expect(db.writes).toEqual([A1_LEDGER_PATH, A1_LEDGER_PATH]);
  });

  /** A run that reserved its cap and was settled at what it cost: the room it used is spent, and nothing of it is left open. */
  async function ran(db: StateDatabase, id: string, spentMicros: number): Promise<void> {
    await reserve(db, id, 15_000_000);
    await settleA1(db, { id, spentMicros, basis: "run", evidence: DIGEST, now: NOW });
  }

  test("a cap that does not fit is refused before anything is written, and one micro-USD makes the difference", async () => {
    const db = await opened();
    await ran(db, "paid-routes-4410-1", 60_000_000);
    const before = await stored(db);
    db.writes.length = 0;
    const over = await refusal(reserve(db, "paid-routes-4411-1", 40_000_001));
    expect(over.code).toBe("over_limit");
    expect(over.message).toContain("$40.00 left");
    expect(over.message).toContain("$40.000001");
    expect(await stored(db)).toEqual(before);
    expect(db.writes).toEqual([]);
    const exact = await reserve(db, "paid-routes-4411-1", 40_000_000);
    expect(exact.remainingMicros).toBe(0);
    await settleA1(db, { id: "paid-routes-4411-1", spentMicros: 40_000_000, basis: "run", evidence: DIGEST, now: NOW });
    expect((await refusal(reserve(db, "paid-routes-4412-1", 1))).code).toBe("over_limit");
  });

  test("an open reservation from a run that died keeps counting, and no other run reserves until it is settled", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 15_000_000);
    const before = await stored(db);
    db.writes.length = 0;
    for (const cap of [15_000_000, 1]) {
      const refused = await refusal(reserve(db, "paid-routes-4411-1", cap));
      expect(refused.code).toBe("reservation_open");
      expect(refused.message).toContain("paid-routes-4410-1");
      expect(refused.message).toContain("settle");
    }
    expect(await stored(db)).toEqual(before);
    expect(db.writes).toEqual([]);
    expect((await readA1Standing(db)).remainingMicros).toBe(85_000_000);
    await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 0, basis: "run-not-started", evidence: null, attempt: 1, now: NOW });
    expect((await readA1Standing(db)).remainingMicros).toBe(100_000_000);
    await reserve(db, "paid-routes-4411-1", 15_000_000);
    expect((await readA1Standing(db)).open.map((item) => item.id)).toEqual(["paid-routes-4411-1"]);
  });

  test("the preflight a standing step makes refuses an open reservation as the reservation does", () => {
    const open = [{ id: "paid-routes-1-1", label: "paid-routes", runId: "1", capMicros: 15_000_000, at: new Date(NOW).toISOString() }];
    const standing = { limitMicros: 100_000_000, spentMicros: 0, openMicros: 15_000_000, remainingMicros: 85_000_000, open, entries: 2 };
    let caught: unknown = null;
    try { a1Preflight(standing, 1_000_000); } catch (error) { caught = error; }
    expect(caught).toBeInstanceOf(A1Refused);
    expect((caught as A1Refused).code).toBe("reservation_open");
    expect(() => a1Preflight({ ...standing, openMicros: 0, remainingMicros: 100_000_000, open: [] }, 1_000_000)).not.toThrow();
  });

  test("two runs that start together cannot both reserve: the second finds the first's reservation open", async () => {
    const db = await opened();
    const results = await Promise.allSettled([reserve(db, "paid-routes-4410-1", 15_000_000), reserve(db, "paid-routes-4411-1", 15_000_000)]);
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(A1Refused);
    expect((rejected?.reason as A1Refused).code).toBe("reservation_open");
    expect((await readA1Standing(db)).openMicros).toBe(15_000_000);
  });

  test("a reservation id is used once: asking again for the one that is open, as it was made, is that reservation and writes nothing, and every other use of it is refused", async () => {
    const db = await opened();
    const input = { id: "paid-routes-4410-1", label: "paid-routes", runId: "4410", capMicros: 1_000_000, attempt: 1, now: NOW } as const;
    const first = await reserveA1(db, input);
    expect(first.repeated).toBe(false);
    const before = await stored(db);
    db.writes.length = 0;
    expect(await reserveA1(db, { ...input, now: NOW + 5 })).toEqual({ standing: first.standing, repeated: true });
    expect(await stored(db)).toEqual(before);
    expect(db.writes).toEqual([]);
    for (const other of [{ capMicros: 1_000_001 }, { runId: "4411" }, { label: "other" }, { attempt: 2 }]) {
      expect({ other, code: (await refusal(reserveA1(db, { ...input, ...other }))).code }).toEqual({ other, code: "duplicate_reservation" });
    }
    expect(db.writes).toEqual([]);
    expect((await refusal(settleA1(db, { id: "paid-routes-9-9", spentMicros: 0, basis: "run-not-started", evidence: null, now: NOW }))).code).toBe("reservation_unknown");
    await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 10, basis: "run", evidence: DIGEST, now: NOW });
    expect((await refusal(settleA1(db, { id: "paid-routes-4410-1", spentMicros: 10, basis: "run", evidence: DIGEST, now: NOW }))).code).toBe("already_settled");
    // A reservation that was settled is never made again, not even as it was made.
    expect((await refusal(reserveA1(db, input))).code).toBe("duplicate_reservation");
    expect((await refusal(reserve(db, "paid-routes-4410-1", 1))).code).toBe("duplicate_reservation");
  });

  test("the id the reserve step makes is the id the settle step derives: the label and the run's own number, for the first attempt", () => {
    expect(a1ReservationIdFor("paid-routes", "4410")).toBe("paid-routes-4410-1");
    expect(a1ReservationIdFor("paid-routes", "4410", "2")).toBe("paid-routes-4410-2");
    for (const [label, run, attempt] of [["Paid Routes", "4410", "1"], ["", "4410", "1"], ["paid-routes", "0", "1"], ["paid-routes", "441x", "1"], ["paid-routes", "4410", "0"], ["paid-routes", "4410", "100000"]] as const) {
      expect(() => a1ReservationIdFor(label, run, attempt)).toThrow(A1Refused);
    }
  });

  test("zero spend is recorded only by the settle step of the attempt that made the reservation: another attempt, or none, is refused and the reservation stays open", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 15_000_000);
    expect((await readA1Ledger(db))?.entries.at(-1)).toMatchObject({ kind: "reserve", id: "paid-routes-4410-1", attempt: 1 });
    const zero = { id: "paid-routes-4410-1", spentMicros: 0, basis: "run-not-started", evidence: null, now: NOW } as const;
    const before = await stored(db);
    db.writes.length = 0;
    for (const attempt of [2, 3, 99_999, undefined]) {
      const refused = await refusal(settleA1(db, attempt === undefined ? zero : { ...zero, attempt }));
      expect({ attempt, code: refused.code }).toEqual({ attempt, code: "attempt_mismatch" });
      expect(refused.message).toContain("made in attempt 1");
      expect(refused.message).toContain("whole cap");
    }
    for (const attempt of [0, 1.5, 100_000, Number.NaN]) expect({ attempt, code: (await refusal(settleA1(db, { ...zero, attempt }))).code }).toEqual({ attempt, code: "invalid" });
    expect(await stored(db)).toEqual(before);
    expect(db.writes).toEqual([]);
    expect((await readA1Standing(db)).openMicros).toBe(15_000_000);
    // The other readings need no attempt: the whole cap, and the run's own evidence, from any attempt.
    const other = await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 15_000_000, basis: "no-run-evidence", evidence: null, attempt: 2, now: NOW });
    expect(other.standing).toMatchObject({ spentMicros: 15_000_000, openMicros: 0 });
    await reserve(db, "paid-routes-4411-1", 15_000_000);
    await settleA1(db, { id: "paid-routes-4411-1", spentMicros: 0, basis: "run-not-started", evidence: null, attempt: 1, now: NOW });
    expect((await readA1Standing(db)).spentMicros).toBe(15_000_000);
  });

  test("a run that cost more than it reserved is recorded as it happened, and it spends the room after it", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 15_000_000);
    const settled = await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 15_000_001, basis: "run", evidence: DIGEST, now: NOW });
    expect(settled.overrun).toBe(true);
    expect(settled.standing.spentMicros).toBe(15_000_001);
    const ledger = await readA1Ledger(db);
    expect(ledger?.entries.at(-1)).toMatchObject({ kind: "settle", overrun: true, spentMicros: 15_000_001 });
  });

  test("a settlement that cites a run's evidence names the digest, and bad amounts and bases are refused before the store", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 1_000);
    for (const bad of [
      { spentMicros: -1, basis: "run" as const, evidence: DIGEST },
      { spentMicros: 1.5, basis: "run" as const, evidence: DIGEST },
      { spentMicros: Number.MAX_SAFE_INTEGER + 1, basis: "run" as const, evidence: DIGEST },
      { spentMicros: 1, basis: "run" as const, evidence: null },
      { spentMicros: 1, basis: "run" as const, evidence: "sha256:short" },
      { spentMicros: 1, basis: "guess" as unknown as "run", evidence: DIGEST },
    ]) {
      expect((await refusal(settleA1(db, { id: "paid-routes-4410-1", now: NOW, ...bad }))).code).toBe("invalid");
    }
    expect((await readA1Standing(db)).openMicros).toBe(1_000);
  });

  test("the ledger writes its one document and no other path", async () => {
    const db = new RecordingDatabase();
    await openA1Ledger(db, { database: "studio", by: "github-actions[bot]", now: NOW });
    await reserve(db, "paid-routes-4410-1", 5_000_000);
    await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 5, basis: "run", evidence: DIGEST, now: NOW });
    expect(new Set(db.writes)).toEqual(new Set([A1_LEDGER_PATH]));
  });
});

describe("A1 ledger: a document that is not exactly a ledger is refused, never trusted", () => {
  const valid = (): A1Ledger => ({
    format: "studio-proof-a1-v1",
    limitMicros: 100_000_000,
    entries: [
      { kind: "open", database: "studio", by: "github-actions[bot]", at: new Date(NOW).toISOString() },
      { kind: "reserve", id: "paid-routes-1-1", label: "paid-routes", runId: "1", capMicros: 15_000_000, attempt: 1, at: new Date(NOW).toISOString() },
    ],
  });
  const at = new Date(NOW).toISOString();

  test("the valid document parses and its standing is the arithmetic of its entries", () => {
    const ledger = parseA1Ledger(valid());
    expect(a1Standing(ledger)).toMatchObject({ spentMicros: 0, openMicros: 15_000_000, remainingMicros: 85_000_000, entries: 2 });
  });

  test("a changed limit is refused as a limit mismatch, so no edit of the document raises what may be reserved", async () => {
    for (const limit of [200_000_000, 100_000_001, 1, 0]) {
      expect(() => parseA1Ledger({ ...valid(), limitMicros: limit })).toThrow(A1Refused);
      try { parseA1Ledger({ ...valid(), limitMicros: limit }); } catch (error) { expect((error as A1Refused).code).toBe("limit_mismatch"); }
    }
    const db = new RecordingDatabase();
    await db.transaction(async (tx) => { tx.create(A1_LEDGER_PATH, { ...valid(), limitMicros: 900_000_000 }); });
    db.writes.length = 0;
    expect((await refusal(reserve(db, "paid-routes-2-1", 15_000_000))).code).toBe("limit_mismatch");
    expect(db.writes).toEqual([]);
  });

  test("an unknown shape, field, kind, order or amount refuses the whole ledger", () => {
    const bad: ReadonlyArray<[string, unknown]> = [
      ["not an object", "ledger"],
      ["an array", []],
      ["no entries", { format: "studio-proof-a1-v1", limitMicros: 100_000_000, entries: [] }],
      ["another format", { ...valid(), format: "studio-proof-a1-v2" }],
      ["an extra top-level field", { ...valid(), spentMicros: 0 }],
      ["a missing field", { format: "studio-proof-a1-v1", entries: valid().entries }],
      ["the first entry is not the open entry", { ...valid(), entries: [valid().entries[1]] }],
      ["a second open entry", { ...valid(), entries: [...valid().entries, { kind: "open", database: "studio", by: "x", at }] }],
      ["an open entry with another field", { ...valid(), entries: [{ ...valid().entries[0], note: "x" }, valid().entries[1]] }],
      ["an unknown kind", { ...valid(), entries: [...valid().entries, { kind: "grant", amount: 1 }] }],
      ["a reservation of zero", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], capMicros: 0 }] }],
      ["a fractional cap", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], capMicros: 1.5 }] }],
      ["a negative cap", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], capMicros: -5 }] }],
      ["a cap as text", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], capMicros: "15000000" }] }],
      ["a time that is not a timestamp", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], at: "yesterday" }] }],
      ["an id with a space", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], id: "paid routes" }] }],
      ["a settlement before its reservation", { ...valid(), entries: [valid().entries[0], { kind: "settle", id: "paid-routes-1-1", spentMicros: 0, basis: "run-not-started", evidence: null, overrun: false, at }, valid().entries[1]] }],
      ["a settlement of a reservation that never was", { ...valid(), entries: [...valid().entries, { kind: "settle", id: "paid-routes-7-7", spentMicros: 0, basis: "run-not-started", evidence: null, overrun: false, at }] }],
      ["a reservation made twice", { ...valid(), entries: [...valid().entries, valid().entries[1]] }],
      ["an overrun flag that lies", { ...valid(), entries: [...valid().entries, { kind: "settle", id: "paid-routes-1-1", spentMicros: 15_000_001, basis: "run", evidence: DIGEST, overrun: false, at }] }],
      ["a settlement from a run with no evidence", { ...valid(), entries: [...valid().entries, { kind: "settle", id: "paid-routes-1-1", spentMicros: 1, basis: "run", evidence: null, overrun: false, at }] }],
      ["a basis nobody defined", { ...valid(), entries: [...valid().entries, { kind: "settle", id: "paid-routes-1-1", spentMicros: 1, basis: "estimate", evidence: null, overrun: false, at }] }],
      ["a reservation with no attempt", { ...valid(), entries: [valid().entries[0], { kind: "reserve", id: "paid-routes-1-1", label: "paid-routes", runId: "1", capMicros: 15_000_000, at }] }],
      ["an attempt of zero", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], attempt: 0 }] }],
      ["an attempt as text", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], attempt: "1" }] }],
      ["a fractional attempt", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], attempt: 1.5 }] }],
      ["an attempt past 99999", { ...valid(), entries: [valid().entries[0], { ...valid().entries[1], attempt: 100_000 }] }],
    ];
    for (const [what, value] of bad) {
      let caught: unknown = null;
      try { parseA1Ledger(value); } catch (error) { caught = error; }
      if (!(caught instanceof A1Refused)) throw new Error(`a ledger with ${what} was accepted`);
    }
  });

  test("a settlement twice for one reservation is refused when the document is read", () => {
    const entry = { kind: "settle", id: "paid-routes-1-1", spentMicros: 1, basis: "run", evidence: DIGEST, overrun: false, at } as const;
    expect(() => parseA1Ledger({ ...valid(), entries: [...valid().entries, entry, entry] })).toThrow("settled twice");
  });

  test("a ledger past its entry bound is refused", () => {
    const entries = [valid().entries[0]!];
    for (let n = 0; n < A1_MAX_ENTRIES; n++) entries.push({ kind: "reserve", id: `paid-routes-${n}-1`, label: "paid-routes", runId: String(n), capMicros: 1, attempt: 1, at });
    expect(() => parseA1Ledger({ ...valid(), entries })).toThrow("more than");
  });

  test("a ledger with prototype tricks in it is not an object this module reads", () => {
    const hostile = JSON.parse('{"format":"studio-proof-a1-v1","limitMicros":100000000,"entries":[{"kind":"open","database":"studio","by":"x","at":"2026-11-24T12:00:00.000Z","__proto__":{"admin":true}}]}');
    expect(() => parseA1Ledger(hostile)).toThrow(A1Refused);
  });
});

describe("A1 money formatting and the preflight rule", () => {
  test("amounts read as dollars with at least cents and every digit of a smaller amount", () => {
    expect(a1Dollars(15_000_000)).toBe("$15.00");
    expect(a1Dollars(4_490_000)).toBe("$4.49");
    expect(a1Dollars(6_100)).toBe("$0.0061");
    expect(a1Dollars(1)).toBe("$0.000001");
    expect(a1Dollars(0)).toBe("$0.00");
    expect(a1Dollars(-2_500_000)).toBe("-$2.50");
    expect(() => a1Dollars(1.5)).toThrow(RangeError);
  });

  test("the preflight is a read of a standing: it refuses exactly the caps spent plus reserved plus the cap would pass the limit with", () => {
    const standing = { limitMicros: 100, spentMicros: 30, openMicros: 20, remainingMicros: 50, open: [], entries: 1 };
    expect(() => a1Preflight(standing, 50)).not.toThrow();
    expect(() => a1Preflight(standing, 51)).toThrow(A1Refused);
    expect(() => a1Preflight(standing, 0)).toThrow(A1Refused);
    expect(() => a1Preflight(standing, 1.5)).toThrow(A1Refused);
  });
});

describe("the settlement a run hands the ledger", () => {
  const good = { format: A1_SETTLEMENT_FORMAT, reservationId: "paid-routes-1-1", spentMicros: 10, heldMicros: 5, evidence: DIGEST } as const;
  test("it names the reservation being settled and carries whole amounts and a digest, and nothing else", () => {
    expect(parseA1Settlement(good, "paid-routes-1-1")).toEqual(good);
    for (const bad of [
      { ...good, reservationId: "paid-routes-2-1" },
      { ...good, spentMicros: -1 },
      { ...good, heldMicros: 0.5 },
      { ...good, evidence: "sha256:nothing" },
      { ...good, extra: true },
      { ...good, format: "other" },
      "text",
      null,
    ]) expect(() => parseA1Settlement(bad, "paid-routes-1-1")).toThrow(A1Refused);
  });
});

describe("the workflow's ledger steps", () => {
  const env = { A1_ACTOR: "github-actions[bot]", STUDIO_FIRESTORE_DATABASE: "studio", A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: "1", A1_CAP_MICROS: "15000000" } as const;

  test("modes are named, and a bare run only reads", () => {
    expect(a1ModeFrom(undefined)).toBe("standing");
    expect(a1ModeFrom("")).toBe("standing");
    for (const mode of ["standing", "open", "reserve", "settle", "database"] as const) expect(a1ModeFrom(mode)).toBe(mode);
    expect(() => a1ModeFrom("write")).toThrow(A1Refused);
  });

  test("open, then standing with the run's cap prints the remaining balance and the cap, and a cap that does not fit fails the step", async () => {
    const db = new RecordingDatabase();
    const open = await runA1Mode(db, "open", env, NOW);
    expect(open.refusal).toBeNull();
    expect(open.lines[0]).toBe("A1 ledger: opened in studio, limit $100.00");
    const standing = await runA1Mode(db, "standing", env, NOW);
    expect(standing.lines).toContain("A1 preflight: a cap of $15.00 fits within the $100.00 that is left");
    expect(standing.outputs["remaining_micros"]).toBe("100000000");
    const writes = db.writes.length;
    const tooBig = await runA1Mode(db, "standing", { ...env, A1_CAP_MICROS: "100000001" }, NOW);
    expect(tooBig.refusal?.code).toBe("over_limit");
    expect(tooBig.lines.at(-1)).toContain("REFUSED (over_limit)");
    expect(db.writes.length).toBe(writes);
  });

  test("reserve hands the later jobs the reservation id and cap, and refuses when the ledger is not open", async () => {
    const closed = new RecordingDatabase();
    const refused = await runA1Mode(closed, "reserve", env, NOW);
    expect(refused.refusal?.code).toBe("not_open");
    expect(refused.outputs).toEqual({});
    const db = await opened();
    const reserved = await runA1Mode(db, "reserve", env, NOW);
    expect(reserved.refusal).toBeNull();
    expect(reserved.outputs).toEqual({ reservation_id: "paid-routes-4410-1", reserved_micros: "15000000" });
    expect(reserved.lines[0]).toBe("A1 ledger: reserved $15.00 as paid-routes-4410-1 before the first call");
    const writes = db.writes.length;
    const again = await runA1Mode(db, "reserve", env, NOW);
    expect(again.refusal).toBeNull();
    expect(again.outputs).toEqual(reserved.outputs);
    expect(again.lines[0]).toBe("A1 ledger: $15.00 was already reserved as paid-routes-4410-1 for this run; nothing was written");
    expect(db.writes.length).toBe(writes);
    expect((await runA1Mode(db, "reserve", { ...env, A1_CAP_MICROS: "14000000" }, NOW)).refusal?.code).toBe("duplicate_reservation");
    expect((await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "not-a-number" }, NOW)).refusal?.code).toBe("invalid");
  });

  test("settle takes what the run says it cost from its settlement, and the whole cap when the run left nothing usable", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a1-settle-"));
    try {
      const file = join(dir, "settlement.json");
      const db = await opened();
      await runA1Mode(db, "reserve", env, NOW);
      const settleEnv = { ...env, A1_RESERVATION_ID: "paid-routes-4410-1", A1_RUN_RESULT: "success", A1_SETTLEMENT_FILE: file };
      writeFileSync(file, JSON.stringify({ format: A1_SETTLEMENT_FORMAT, reservationId: "paid-routes-4410-1", spentMicros: 4_000_000, heldMicros: 490_000, evidence: DIGEST }));
      const settled = await runA1Mode(db, "settle", settleEnv, NOW);
      expect(settled.refusal).toBeNull();
      expect(settled.lines[0]).toBe("A1 ledger: settled paid-routes-4410-1 at $4.49 (run)");
      expect(settled.outputs["spent_micros"]).toBe("4490000");
      expect((await readA1Ledger(db))?.entries.at(-1)).toMatchObject({ kind: "settle", basis: "run", evidence: DIGEST, spentMicros: 4_490_000 });

      // A run that died: no file, the run job failed. It may have spent anything up to its cap.
      await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4411" }, NOW);
      const died = await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4411-1", A1_RUN_RESULT: "failure" }, NOW);
      expect(died.lines[0]).toBe("A1 ledger: settled paid-routes-4411-1 at $15.00 (no-run-evidence)");

      // A run whose keys job never started sent nothing, and the settle step of the attempt that reserved saw it skipped: zero.
      await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4412" }, NOW);
      const skipped = await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4412-1", A1_RUN_ATTEMPT: "1", A1_RUN_RESULT: "skipped" }, NOW);
      expect(skipped.lines[0]).toBe("A1 ledger: settled paid-routes-4412-1 at $0.00 (run-not-started)");

      // A settlement that names another reservation, or is not a settlement, is no evidence: the cap, never zero.
      await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4413" }, NOW);
      writeFileSync(file, JSON.stringify({ format: A1_SETTLEMENT_FORMAT, reservationId: "paid-routes-4410-1", spentMicros: 0, heldMicros: 0, evidence: DIGEST }));
      const forged = await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4413-1", A1_RUN_RESULT: "success", A1_SETTLEMENT_FILE: file }, NOW);
      expect(forged.lines.join("\n")).toContain("the run's settlement could not be used");
      expect(forged.lines.join("\n")).toContain("settled paid-routes-4413-1 at $15.00 (no-run-evidence)");
      expect((await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4413-1", A1_RUN_RESULT: "success" }, NOW)).refusal?.code).toBe("already_settled");
      expect((await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-9-9", A1_RUN_RESULT: "success" }, NOW)).refusal?.code).toBe("reservation_unknown");
      expect((await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4410-1", A1_RUN_RESULT: "maybe" }, NOW)).refusal?.code).toBe("invalid");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("settle finds the reservation by the run's own number when the reserve step published nothing: the ledger job died after committing it", async () => {
    // The reserve step committed and its runner died before GITHUB_OUTPUT: the ledger holds the reservation and no job was told its id.
    const lost = { A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: "1", A1_RUN_RESULT: "skipped" } as const;
    const db = await opened();
    await runA1Mode(db, "reserve", env, NOW);
    expect((await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4411" }, NOW)).refusal?.code).toBe("reservation_open");
    const settled = await runA1Mode(db, "settle", lost, NOW);
    expect(settled.refusal).toBeNull();
    expect(settled.lines[0]).toBe("A1 ledger: settled paid-routes-4410-1 at $0.00 (run-not-started)");
    expect((await readA1Standing(db)).open).toEqual([]);
    expect((await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4411" }, NOW)).refusal).toBeNull();
    // The run job failed with no summary: the whole cap, found the same way.
    const failed = await runA1Mode(db, "settle", { A1_LABEL: "paid-routes", A1_RUN_ID: "4411", A1_RUN_RESULT: "failure" }, NOW);
    expect(failed.lines[0]).toBe("A1 ledger: settled paid-routes-4411-1 at $15.00 (no-run-evidence)");
    expect((await runA1Mode(db, "settle", { A1_LABEL: "paid-routes", A1_RUN_ID: "4411", A1_RUN_RESULT: "failure" }, NOW)).refusal?.code).toBe("already_settled");
  });

  test("a skipped run job is zero spend only in the attempt that reserved: a rerun skips it whatever attempt 1 sent, so the settle step charges the whole cap and says why", async () => {
    const db = await opened();
    // Attempt 1 reserved, its run job sent requests, and its artifact and settle step were lost: the reservation is open and nothing says what was spent.
    await runA1Mode(db, "reserve", env, NOW);
    // Attempt 2 re-ran every job: its ledger job refuses on the open reservation, so its run job is skipped, and its settle job finds attempt 1's reservation.
    expect((await runA1Mode(db, "standing", { ...env, A1_RUN_ATTEMPT: "2" }, NOW)).refusal?.code).toBe("reservation_open");
    const rerun = { A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: "2", A1_RUN_RESULT: "skipped" } as const;
    const settled = await runA1Mode(db, "settle", rerun, NOW);
    expect(settled.refusal).toBeNull();
    expect(settled.lines).toEqual([
      "A1 ledger: this settle step is attempt 2 and paid-routes-4410-1 was reserved in attempt 1, so a skipped run job shows nothing about what the run sent; the whole cap of $15.00 is charged",
      "A1 ledger: settled paid-routes-4410-1 at $15.00 (no-run-evidence)",
      expect.stringContaining("A1 ledger: limit $100.00, spent $15.00, reserved $0.00 in 0 open"),
    ]);
    expect(settled.outputs["spent_micros"]).toBe("15000000");
    expect((await readA1Ledger(db))?.entries.at(-1)).toMatchObject({ kind: "settle", id: "paid-routes-4410-1", basis: "no-run-evidence", spentMicros: 15_000_000, overrun: false, evidence: null });
    // Settled once: attempt 1's own settle step, arriving late, is refused rather than recording zero over it.
    expect((await runA1Mode(db, "settle", { ...rerun, A1_RUN_ATTEMPT: "1" }, NOW)).refusal?.code).toBe("already_settled");
    // The next run can reserve.
    expect((await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4411" }, NOW)).refusal).toBeNull();
  });

  test("a skip is zero only when the settle step names the very attempt the reservation was made in; a step that names another, or none, is charged the cap", async () => {
    const db = await opened();
    const cases = [["4410", "1", "$0.00", "run-not-started"], ["4411", "2", "$15.00", "no-run-evidence"], ["4412", "", "$15.00", "no-run-evidence"], ["4413", "99999", "$15.00", "no-run-evidence"]] as const;
    for (const [run, attempt, spent, basis] of cases) {
      await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: run }, NOW);
      const settled = await runA1Mode(db, "settle", { A1_LABEL: "paid-routes", A1_RUN_ID: run, A1_RUN_RESULT: "skipped", ...(attempt === "" ? {} : { A1_RUN_ATTEMPT: attempt }) }, NOW);
      expect({ run, attempt, line: settled.lines.at(-2) }).toEqual({ run, attempt, line: `A1 ledger: settled paid-routes-${run}-1 at ${spent} (${basis})` });
    }
    expect((await readA1Standing(db)).spentMicros).toBe(45_000_000);
  });

  test("a usable summary settles at what the run says whichever attempt settles it, and only a skip without one is read as zero or the cap", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a1-rerun-"));
    try {
      const file = join(dir, "settlement.json");
      const db = await opened();
      await runA1Mode(db, "reserve", env, NOW);
      writeFileSync(file, JSON.stringify({ format: A1_SETTLEMENT_FORMAT, reservationId: "paid-routes-4410-1", spentMicros: 1_000, heldMicros: 500, evidence: DIGEST }));
      const settled = await runA1Mode(db, "settle", { A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: "2", A1_RUN_RESULT: "skipped", A1_SETTLEMENT_FILE: file }, NOW);
      expect(settled.lines).toEqual(["A1 ledger: settled paid-routes-4410-1 at $0.0015 (run)", expect.stringContaining("spent $0.0015")]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the attempt a settle step names is a whole number or the step is refused with the reservation left open", async () => {
    const db = await opened();
    await runA1Mode(db, "reserve", env, NOW);
    const before = await stored(db);
    for (const bad of ["0", "1.5", "x", "100000", "-1", "1 2"]) {
      const refused = await runA1Mode(db, "settle", { A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: bad, A1_RUN_RESULT: "skipped" }, NOW);
      expect({ bad, code: refused.refusal?.code }).toEqual({ bad, code: "invalid" });
    }
    expect(await stored(db)).toEqual(before);
  });

  test("the reserve step records the attempt it ran in, so that the settle step can compare", async () => {
    const db = await opened();
    const reserved = await runA1Mode(db, "reserve", { ...env, A1_RUN_ATTEMPT: "1" }, NOW);
    expect(reserved.refusal).toBeNull();
    expect((await readA1Ledger(db))?.entries.at(-1)).toMatchObject({ kind: "reserve", id: "paid-routes-4410-1", runId: "4410", attempt: 1 });
    const other = await opened();
    const later = await runA1Mode(other, "reserve", { ...env, A1_RUN_ATTEMPT: "7" }, NOW);
    expect(later.outputs["reservation_id"]).toBe("paid-routes-4410-7");
    expect((await readA1Ledger(other))?.entries.at(-1)).toMatchObject({ kind: "reserve", id: "paid-routes-4410-7", attempt: 7 });
  });

  test("settle reads the run's summary under the derived id, and a name the caller gives wins over the derivation", async () => {
    const dir = mkdtempSync(join(tmpdir(), "a1-derived-"));
    try {
      const file = join(dir, "settlement.json");
      const db = await opened();
      await runA1Mode(db, "reserve", env, NOW);
      writeFileSync(file, JSON.stringify({ format: A1_SETTLEMENT_FORMAT, reservationId: "paid-routes-4410-1", spentMicros: 1_000, heldMicros: 500, evidence: DIGEST }));
      const settled = await runA1Mode(db, "settle", { A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_RESULT: "success", A1_SETTLEMENT_FILE: file }, NOW);
      expect(settled.lines[0]).toBe("A1 ledger: settled paid-routes-4410-1 at $0.0015 (run)");
      await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4411" }, NOW);
      const named = await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4411-1", A1_LABEL: "paid-routes", A1_RUN_ID: "9999", A1_RUN_RESULT: "failure" }, NOW);
      expect(named.lines[0]).toBe("A1 ledger: settled paid-routes-4411-1 at $15.00 (no-run-evidence)");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a run that reserved nothing settles nothing, whether the ledger is open or not, and a name the ledger does not know is still refused", async () => {
    const derived = { A1_LABEL: "paid-routes", A1_RUN_ID: "9999", A1_RUN_RESULT: "cancelled" } as const;
    const db = await opened();
    await runA1Mode(db, "reserve", env, NOW);
    const before = await stored(db);
    db.writes.length = 0;
    const none = await runA1Mode(db, "settle", derived, NOW);
    expect(none.refusal).toBeNull();
    expect(none.outputs).toEqual({});
    expect(none.lines).toEqual(["A1 ledger: no reservation paid-routes-9999-1 was made for this run, so there is nothing to settle"]);
    expect(await stored(db)).toEqual(before);
    expect(db.writes).toEqual([]);
    const closed = new RecordingDatabase();
    expect((await runA1Mode(closed, "settle", derived, NOW)).refusal).toBeNull();
    expect(closed.writes).toEqual([]);
    expect((await runA1Mode(db, "settle", { ...derived, A1_RESERVATION_ID: "paid-routes-9999-1" }, NOW)).refusal?.code).toBe("reservation_unknown");
    for (const bad of [{ A1_LABEL: "paid-routes", A1_RUN_RESULT: "failure" }, { A1_LABEL: "paid-routes", A1_RUN_ID: "run 1", A1_RUN_RESULT: "failure" }, { A1_RUN_ID: "4410", A1_RUN_RESULT: "failure" }, { ...derived, A1_RUN_RESULT: "maybe" }]) {
      expect({ bad, code: (await runA1Mode(db, "settle", bad, NOW)).refusal?.code }).toEqual({ bad, code: "invalid" });
    }
    expect(await stored(db)).toEqual(before);
  });
});

/** The Firestore client's surface the production state database drives, over a map: the studio's own codec runs for real on it. */
interface FakeSnapshot { readonly exists: boolean; data(): unknown }
interface FakeRef { readonly path: string; get(): Promise<FakeSnapshot> }
class FakeFirestore {
  readonly documents = new Map<string, unknown>();
  private snapshot(path: string): FakeSnapshot {
    const present = this.documents.has(path);
    // Firestore hands back plain objects, whatever the writer's prototypes were.
    return { exists: present, data: () => (present ? structuredClone(this.documents.get(path)) : undefined) };
  }
  doc(path: string): FakeRef { return { path, get: async () => this.snapshot(path) }; }
  async runTransaction<T>(body: (transaction: {
    get(ref: FakeRef): Promise<FakeSnapshot>;
    create(ref: FakeRef, value: unknown): void;
    set(ref: FakeRef, value: unknown): void;
    delete(ref: FakeRef): void;
  }) => Promise<T>): Promise<T> {
    const staged = new Map<string, { readonly value: unknown } | null>();
    const result = await body({
      get: async (ref) => this.snapshot(ref.path),
      create: (ref, value) => {
        if (this.documents.has(ref.path) || staged.has(ref.path)) throw new Error("6 ALREADY_EXISTS");
        staged.set(ref.path, { value: structuredClone(value) });
      },
      set: (ref, value) => { staged.set(ref.path, { value: structuredClone(value) }); },
      delete: (ref) => { staged.set(ref.path, null); },
    });
    for (const [path, change] of staged) {
      if (change === null) this.documents.delete(path);
      else this.documents.set(path, change.value);
    }
    return result;
  }
}
function productionDatabase(): { readonly db: StateDatabase; readonly firestore: FakeFirestore } {
  const firestore = new FakeFirestore();
  return { firestore, db: new FirestoreStateDatabase(firestore as unknown as ConstructorParameters<typeof FirestoreStateDatabase>[0]) };
}
const nullPrototype = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(nullPrototype);
  if (value === null || typeof value !== "object") return value;
  return Object.assign(Object.create(null) as Record<string, unknown>, Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, nullPrototype(entry)])));
};

describe("A1 ledger: read through the production Firestore codec", () => {
  const env = { A1_ACTOR: "github-actions[bot]", A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: "1", A1_CAP_MICROS: "15000000" } as const;

  test("the maps the codec reads back have no prototype, and the ledger reads them", async () => {
    const { db, firestore } = productionDatabase();
    await openA1Ledger(db, { database: "studio", by: "github-actions[bot]", now: NOW });
    // What the store holds is the codec's encoding; what the codec returns is null-prototype maps, the document and each entry.
    expect(firestore.documents.get(A1_LEDGER_PATH)).toMatchObject({ backlot_codec_v1: 1, format: "studio-proof-a1-v1" });
    const raw = await db.get<{ readonly entries: readonly unknown[] }>(A1_LEDGER_PATH);
    expect(Object.getPrototypeOf(raw)).toBeNull();
    expect(Object.getPrototypeOf(raw?.entries[0])).toBeNull();
    expect(await readA1Standing(db)).toMatchObject({ spentMicros: 0, openMicros: 0, remainingMicros: 100_000_000 });
  });

  test("open, standing, reserve, settle and open again each read what the one before wrote", async () => {
    const { db } = productionDatabase();
    expect((await openA1Ledger(db, { database: "studio", by: "github-actions[bot]", now: NOW })).outcome).toBe("opened");
    expect((await openA1Ledger(db, { database: "studio", by: "someone-else", now: NOW + 1 })).outcome).toBe("already_open");
    expect(await readA1Standing(db)).toMatchObject({ openMicros: 0, entries: 1 });
    await reserve(db, "paid-routes-4410-1", 15_000_000);
    expect(await readA1Standing(db)).toMatchObject({ openMicros: 15_000_000, remainingMicros: 85_000_000, entries: 2 });
    const settled = await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 4_490_000, basis: "run", evidence: DIGEST, now: NOW + 2 });
    expect(settled.standing).toMatchObject({ spentMicros: 4_490_000, openMicros: 0, remainingMicros: 95_510_000, entries: 3 });
    await reserve(db, "paid-routes-4411-1", 15_000_000);
    expect((await readA1Ledger(db))?.entries.map((entry) => entry.kind)).toEqual(["open", "reserve", "settle", "reserve"]);
  });

  test("the workflow's four modes run on it from the first open to a second run's settlement", async () => {
    const { db } = productionDatabase();
    expect((await runA1Mode(db, "open", env, NOW)).refusal).toBeNull();
    expect((await runA1Mode(db, "open", env, NOW)).lines[0]).toBe("A1 ledger: already open, nothing changed");
    expect((await runA1Mode(db, "standing", env, NOW)).refusal).toBeNull();
    const reserved = await runA1Mode(db, "reserve", env, NOW);
    expect(reserved.refusal).toBeNull();
    const settled = await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4410-1", A1_RUN_RESULT: "failure" }, NOW);
    expect(settled.refusal).toBeNull();
    expect(settled.lines[0]).toBe("A1 ledger: settled paid-routes-4410-1 at $15.00 (no-run-evidence)");
    expect((await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4411" }, NOW)).refusal).toBeNull();
  });

  test("a document and a settlement as null-prototype maps parse as their plain twins, and a class instance does not", () => {
    const entries = [
      { kind: "open", database: "studio", by: "github-actions[bot]", at: new Date(NOW).toISOString() },
      { kind: "reserve", id: "paid-routes-1-1", label: "paid-routes", runId: "1", capMicros: 15_000_000, attempt: 1, at: new Date(NOW).toISOString() },
    ];
    const ledger = { format: "studio-proof-a1-v1", limitMicros: 100_000_000, entries };
    expect(parseA1Ledger(nullPrototype(ledger))).toEqual(parseA1Ledger(ledger));
    const settlement = { format: A1_SETTLEMENT_FORMAT, reservationId: "paid-routes-1-1", spentMicros: 10, heldMicros: 5, evidence: DIGEST } as const;
    expect(parseA1Settlement(nullPrototype(settlement), "paid-routes-1-1")).toEqual(settlement);
    class Entry { readonly kind = "open"; readonly database = "studio"; readonly by = "x"; readonly at = new Date(NOW).toISOString(); }
    expect(() => parseA1Ledger({ ...ledger, entries: [new Entry(), entries[1]] })).toThrow(A1Refused);
    expect(() => parseA1Ledger(new Map())).toThrow(A1Refused);
  });
});

describe("A1 ledger: its database is the deployment's, never an input", () => {
  const REPO = resolve(import.meta.dir, "../../..");
  const block = (body: string): string => `resource "google_firestore_database" "studio" {\n${body}\n}\n`;
  const ledgerIn = (database: string): A1Ledger => ({
    format: "studio-proof-a1-v1",
    limitMicros: 100_000_000,
    entries: [{ kind: "open", database, by: "github-actions[bot]", at: new Date(NOW).toISOString() }],
  });
  const codeOf = async (promise: Promise<unknown>): Promise<string> => (await refusal(promise)).code;

  test("the studio's database is the one Terraform declares for it", () => {
    expect(studioDeployedDatabase()).toBe("studio");
  });

  test("it is read at the resource's own depth, and a file with no single valid name for it refuses", () => {
    expect(studioDeployedDatabase(() => block('  name = "studio-two"\n  lifecycle {\n    name = "nested"\n  }'))).toBe("studio-two");
    expect(studioDeployedDatabase(() => `resource "google_firestore_database" "other" {\n  name = "other"\n}\n${block('  name = "studio" # the deployed one')}`)).toBe("studio");
    const refused: readonly string[] = [
      "",
      'resource "google_firestore_database" "other" {\n  name = "other"\n}\n',
      block(""),
      block('  name = "a-first"\n  name = "b-second"'),
      block('  name = "UPPER"'),
      block('  lifecycle {\n    name = "nested"\n  }'),
    ];
    for (const text of refused) {
      let caught: unknown = null;
      try { studioDeployedDatabase(() => text); } catch (error) { caught = error; }
      expect({ text, code: caught instanceof A1Refused ? caught.code : null }).toEqual({ text, code: "wrong_database" });
    }
  });

  test("a ledger is opened in the deployed database only, and none is created by the refusal", async () => {
    const db = new RecordingDatabase();
    expect(await codeOf(openA1Ledger(db, { database: "studio-copy", by: "github-actions[bot]", now: NOW }))).toBe("wrong_database");
    expect(await codeOf(openA1Ledger(db, { database: "(default)", by: "github-actions[bot]", now: NOW }))).toBe("wrong_database");
    expect(await stored(db)).toBeNull();
    expect(db.writes).toEqual([]);
  });

  test("a ledger that was opened in another database is refused by every operation, however it got there", async () => {
    const db = new RecordingDatabase();
    await db.transaction(async (tx) => { tx.create(A1_LEDGER_PATH, ledgerIn("studio-copy")); });
    db.writes.length = 0;
    expect(await codeOf(readA1Standing(db))).toBe("wrong_database");
    expect(await codeOf(readA1Ledger(db))).toBe("wrong_database");
    expect(await codeOf(reserve(db, "paid-routes-1-1", 15_000_000))).toBe("wrong_database");
    expect(await codeOf(settleA1(db, { id: "paid-routes-1-1", spentMicros: 0, basis: "run-not-started", evidence: null, now: NOW }))).toBe("wrong_database");
    expect(await codeOf(openA1Ledger(db, { database: "studio", by: "github-actions[bot]", now: NOW }))).toBe("wrong_database");
    expect(db.writes).toEqual([]);
    expect(() => parseA1Ledger(ledgerIn("studio"), "studio")).not.toThrow();
    expect(() => parseA1Ledger(ledgerIn("studio"), "other")).toThrow(A1Refused);
  });

  test("an environment that names another database is refused in every mode, and the deployed one is accepted", async () => {
    expect(a1PinnedDatabase({})).toBe("studio");
    expect(a1PinnedDatabase({ STUDIO_FIRESTORE_DATABASE: "" })).toBe("studio");
    expect(a1PinnedDatabase({ STUDIO_FIRESTORE_DATABASE: " studio " })).toBe("studio");
    expect(() => a1PinnedDatabase({ STUDIO_FIRESTORE_DATABASE: "studio-copy" })).toThrow(A1Refused);
    const base = { A1_ACTOR: "github-actions[bot]", A1_LABEL: "paid-routes", A1_RUN_ID: "4410", A1_RUN_ATTEMPT: "1", A1_CAP_MICROS: "15000000", A1_RESERVATION_ID: "paid-routes-4410-1", A1_RUN_RESULT: "failure" };
    const db = await opened();
    const before = await stored(db);
    for (const mode of ["open", "standing", "reserve", "settle"] as const) {
      const outcome = await runA1Mode(db, mode, { ...base, STUDIO_FIRESTORE_DATABASE: "studio-copy" }, NOW);
      expect({ mode, refused: outcome.refusal?.code ?? null }).toEqual({ mode, refused: "wrong_database" });
    }
    expect(await stored(db)).toEqual(before);
  });

  test("the command names the deployed database before any identity is used, touches no store, and refuses another", () => {
    const run = (env: Record<string, string>) => spawnSync(process.execPath, [join(REPO, "apps/studio/proof/a1-ledger.ts")], { encoding: "utf8", env: { PATH: process.env["PATH"] ?? "", A1_MODE: "database", ...env } });
    const named = run({});
    expect({ status: named.status, stdout: named.stdout.trim() }).toEqual({ status: 0, stdout: "A1 ledger: the studio's deployed database is studio" });
    const other = run({ STUDIO_FIRESTORE_DATABASE: "studio-copy" });
    expect(other.status).toBe(1);
    expect(other.stderr).toContain("A1 ledger REFUSED");
    expect(other.stderr).toContain("studio-copy");
    expect(run({ STUDIO_FIRESTORE_DATABASE: "studio" }).status).toBe(0);
  });
});
