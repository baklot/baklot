import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  a1ModeFrom,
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
  type A1Ledger,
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

const reserve = (db: StateDatabase, id: string, capMicros: number, at = NOW) => reserveA1(db, { id, label: "paid-routes", runId: "4410", capMicros, now: at });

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

  test("a cap that does not fit is refused before anything is written, and one micro-USD makes the difference", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 60_000_000);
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
    expect((await refusal(reserve(db, "paid-routes-4412-1", 1))).code).toBe("over_limit");
  });

  test("an open reservation from a run that died keeps counting until it is settled", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 15_000_000);
    await reserve(db, "paid-routes-4411-1", 15_000_000);
    expect((await readA1Standing(db)).remainingMicros).toBe(70_000_000);
    await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 0, basis: "run-not-started", evidence: null, now: NOW });
    expect((await readA1Standing(db)).remainingMicros).toBe(85_000_000);
    expect((await readA1Standing(db)).open.map((item) => item.id)).toEqual(["paid-routes-4411-1"]);
  });

  test("two runs that start together cannot both fit into the same room", async () => {
    const db = await opened();
    const results = await Promise.allSettled([reserve(db, "paid-routes-4410-1", 60_000_000), reserve(db, "paid-routes-4411-1", 60_000_000)]);
    expect(results.filter((item) => item.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((item): item is PromiseRejectedResult => item.status === "rejected");
    expect(rejected?.reason).toBeInstanceOf(A1Refused);
    expect((rejected?.reason as A1Refused).code).toBe("over_limit");
    expect((await readA1Standing(db)).openMicros).toBe(60_000_000);
  });

  test("a reservation id is used once, and a settlement names a reservation that exists and is still open", async () => {
    const db = await opened();
    await reserve(db, "paid-routes-4410-1", 1_000_000);
    expect((await refusal(reserve(db, "paid-routes-4410-1", 1_000_000))).code).toBe("duplicate_reservation");
    expect((await refusal(settleA1(db, { id: "paid-routes-9-9", spentMicros: 0, basis: "run-not-started", evidence: null, now: NOW }))).code).toBe("reservation_unknown");
    await settleA1(db, { id: "paid-routes-4410-1", spentMicros: 10, basis: "run", evidence: DIGEST, now: NOW });
    expect((await refusal(settleA1(db, { id: "paid-routes-4410-1", spentMicros: 10, basis: "run", evidence: DIGEST, now: NOW }))).code).toBe("already_settled");
    expect((await refusal(reserve(db, "paid-routes-4410-1", 1))).code).toBe("duplicate_reservation");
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
      { kind: "reserve", id: "paid-routes-1-1", label: "paid-routes", runId: "1", capMicros: 15_000_000, at: new Date(NOW).toISOString() },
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
    for (let n = 0; n < A1_MAX_ENTRIES; n++) entries.push({ kind: "reserve", id: `paid-routes-${n}-1`, label: "paid-routes", runId: String(n), capMicros: 1, at });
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
    for (const mode of ["standing", "open", "reserve", "settle"] as const) expect(a1ModeFrom(mode)).toBe(mode);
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
    expect((await runA1Mode(db, "reserve", env, NOW)).refusal?.code).toBe("duplicate_reservation");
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

      // A run whose keys job never started sent nothing.
      await runA1Mode(db, "reserve", { ...env, A1_RUN_ID: "4412" }, NOW);
      const skipped = await runA1Mode(db, "settle", { A1_RESERVATION_ID: "paid-routes-4412-1", A1_RUN_RESULT: "skipped" }, NOW);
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
});
