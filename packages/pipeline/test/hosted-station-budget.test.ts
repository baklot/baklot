import { describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { legacyAccountBudgetPath, BudgetRepository, productionBudgetPath, reservationPath, stationBudgetPath } from "../src/hosted/budget-state.ts";
import type { Budget, Reservation } from "../src/hosted/budget-state.ts";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { ProductionRepository } from "../src/hosted/production-state.ts";
import type { StateDatabase, StateTransaction } from "../src/hosted/production-state.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../src/hosted/studio/resume-hold.ts";

const ACCOUNT = "account";
const FILM = "film";

function countTransactions(inner: StateDatabase): { db: StateDatabase; transactions: () => number } {
  let transactions = 0;
  const db: StateDatabase = {
    transaction: (body) => { transactions += 1; return inner.transaction(body); },
    get: (path) => inner.get(path),
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
  return { db, transactions: () => transactions };
}

async function snapshot(db: StateDatabase, actionId: string, stationIds: string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {
    legacyAccount: await db.get<Budget>(legacyAccountBudgetPath(ACCOUNT)),
    production: await db.get<Budget>(productionBudgetPath(ACCOUNT, FILM)),
    reservation: await db.get<Reservation>(reservationPath(ACCOUNT, actionId)),
  };
  for (const stationId of stationIds) out[`station:${stationId}`] = await db.get<Budget>(stationBudgetPath(ACCOUNT, FILM, stationId));
  return out;
}

async function setup(db: StateDatabase, productionLimit: number): Promise<BudgetRepository> {
  const budget = new BudgetRepository(db, ACCOUNT);
  const repo = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 1) });
  await repo.create(FILM, null);
  await budget.createProductionBudget(FILM, productionLimit);
  return budget;
}

function reserve(db: StateDatabase, budget: BudgetRepository, actionId: string, maximumMicros: number, stationId?: string): Promise<Reservation> {
  return db.transaction((tx) => budget.reserveInTransaction(tx, FILM, actionId, maximumMicros, stationId === undefined ? undefined : { stationId }));
}

function cases(name: string, database: () => StateDatabase): void {
  describe(name, () => {
    test("a station reservation writes production and station budgets in one transaction", async () => {
      const counted = countTransactions(database());
      const db = counted.db;
      const budget = await setup(db, 1000);
      await expect(budget.createStationBudget("missing", "stage-a", 500)).rejects.toThrow("production not found");
      await budget.createStationBudget(FILM, "stage-a", 500);
      await expect(budget.createStationBudget(FILM, "stage-a", 500)).rejects.toThrow("station budget already exists");

      const before = counted.transactions();
      const reservation = await reserve(db, budget, "one", 60, "stage-a");
      expect(counted.transactions() - before).toBe(1);
      expect(reservation.stationId).toBe("stage-a");
      expect(await db.get<Reservation>(reservationPath(ACCOUNT, "one"))).toStrictEqual(reservation);
      expect(await db.get<Budget>(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
      expect(await db.get<Budget>(productionBudgetPath(ACCOUNT, FILM))).toStrictEqual({ limitMicros: 1000, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 });
      expect(await budget.getStationBudget(FILM, "stage-a")).toStrictEqual({ limitMicros: 500, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 });
    });
    test("a paused or stale Studio reservation writes nothing while explicit accounting remains available", async () => {
      const db = database();
      const budget = new BudgetRepository(db, ACCOUNT);
      const repo = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0 });
      const address = { accountId: ACCOUNT, productionId: FILM };
      await repo.create(FILM, { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1" });
      await budget.createProductionBudget(FILM, 1_000);
      await budget.createStationBudget(FILM, "stage-a", 500);
      await reserve(db, budget, "authorized-before-hold", 40, "stage-a");
      const person = { kind: "person" as const, accountId: ACCOUNT };
      const holdId = "22222222-2222-4222-8222-222222222222";
      const hold = { format: STUDIO_RESUME_HOLD_FORMAT, holdId, archivedAt: "2026-11-20T00:00:00.000Z", archivedBy: person, source: { kind: "legacy_archive_entry" as const }, state: "held" as const };
      await db.transaction(async (tx) => { tx.set(studioResumeHoldPath(address), hold); });
      const before = await snapshot(db, "blocked", ["stage-a"]);
      await expect(db.transaction((tx) => budget.reserveInTransaction(tx, FILM, "blocked", 60, { stationId: "stage-a" }, null))).rejects.toThrow("production_paused");
      expect(await snapshot(db, "blocked", ["stage-a"])).toEqual(before);
      await budget.account("authorized-before-hold", { basis: "provider_billed", micros: 30, evidenceDigest: "sha256:bill" });
      await db.transaction((tx) => budget.setLimitInTransaction(tx, { kind: "production", productionId: FILM }, { revision: 2, limitMicros: 1_200 }));
      expect((await budget.getProductionBudget(FILM))?.spentMicros).toBe(30);

      await db.transaction(async (tx) => {
        tx.set(studioResumeHoldPath(address), { ...hold, state: "released", release: { previewDigest: `sha256:${"b".repeat(64)}`, at: "2026-11-20T00:00:01.000Z", by: person }, wake: "pending" });
      });
      const released = await snapshot(db, "blocked", ["stage-a"]);
      await expect(db.transaction((tx) => budget.reserveInTransaction(tx, FILM, "blocked", 60, { stationId: "stage-a" }, null))).rejects.toThrow("work_epoch_changed");
      expect(await snapshot(db, "blocked", ["stage-a"])).toEqual(released);
      await db.transaction((tx) => budget.reserveInTransaction(tx, FILM, "current", 60, { stationId: "stage-a" }, holdId));
      expect((await budget.getReservation("current"))?.maximumMicros).toBe(60);
    });

    test("a station budget that cannot take the maximum refuses the reservation, and nothing is written", async () => {
      const db = database();
      const budget = await setup(db, 1000);
      await budget.createStationBudget(FILM, "small", 50);
      await budget.createStationBudget(FILM, "ample", 500);

      // Negative control: the same call with a sufficient station budget must change the documents.
      const controlBefore = await snapshot(db, "control", ["ample"]);
      await reserve(db, budget, "control", 60, "ample");
      expect(await snapshot(db, "control", ["ample"])).not.toEqual(controlBefore);

      const before = await snapshot(db, "one", ["small"]);
      await expect(reserve(db, budget, "one", 60, "small")).rejects.toThrow("station budget cap exceeded");
      expect(await snapshot(db, "one", ["small"])).toStrictEqual(before);
    });

    test("a breached station budget refuses every reservation that names it", async () => {
      const db = database();
      const budget = await setup(db, 1000);
      await budget.createStationBudget(FILM, "stage-a", 500);
      const stationPath = stationBudgetPath(ACCOUNT, FILM, "stage-a");
      await db.transaction(async (tx) => {
        const current = await tx.get<Budget>(stationPath);
        if (!current) throw new Error("missing station budget");
        tx.set(stationPath, { ...current, breached: true, revision: (current.revision ?? 0) + 1 });
      });
      const before = await snapshot(db, "one", ["stage-a"]);

      await expect(reserve(db, budget, "one", 60, "stage-a")).rejects.toThrow("station budget breached");
      await expect(reserve(db, budget, "two", 60, "stage-a")).rejects.toThrow("station budget breached");
      expect(await snapshot(db, "one", ["stage-a"])).toStrictEqual(before);
      expect(await budget.getReservation("two")).toBeNull();

      // The refusal is station-specific: a reservation that does not name the station still lands.
      await reserve(db, budget, "three", 60);
      expect((await budget.getProductionBudget(FILM))?.reservedMicros).toBe(60);
    });

    test("an overage breaches the station and production budgets, and the next reservation is refused", async () => {
      const db = database();
      const budget = await setup(db, 1000);
      await budget.createStationBudget(FILM, "stage-a", 500);
      await reserve(db, budget, "one", 60, "stage-a");

      await budget.account("one", { basis: "provider_billed", micros: 70, evidenceDigest: "sha256:over" });
      expect(await db.get(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
      expect(await budget.getProductionBudget(FILM)).toStrictEqual({ limitMicros: 1000, reservedMicros: 0, spentMicros: 70, breached: true, revision: 2 });
      expect(await budget.getStationBudget(FILM, "stage-a")).toStrictEqual({ limitMicros: 500, reservedMicros: 0, spentMicros: 70, breached: true, revision: 2 });

      const before = await snapshot(db, "two", ["stage-a"]);
      await expect(reserve(db, budget, "two", 60, "stage-a")).rejects.toThrow("budget breached");
      expect(await snapshot(db, "two", ["stage-a"])).toStrictEqual(before);
    });

    test("without a station, the reservation and budget documents equal what the same steps write today (hard-coded expected documents, no stationId key)", async () => {
      const db = database();
      const budget = new BudgetRepository(db, ACCOUNT);
      const repo = new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: 0, reservePaid: budget.reservationAuthority(async () => 60) });
      await repo.create(FILM, null);
      await budget.createProductionBudget(FILM, 100);
      await repo.enqueue({ productionId: FILM, expectedRevision: 0, nextStatus: "active", nextState: null, action: { id: "one", kind: "generate", paid: true, payload: null } });

      expect(await db.get<Budget>(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
      expect(await db.get<Budget>(productionBudgetPath(ACCOUNT, FILM))).toStrictEqual({ limitMicros: 100, reservedMicros: 60, spentMicros: 0, breached: false, revision: 1 });
      expect(await db.get<Reservation>(reservationPath(ACCOUNT, "one"))).toStrictEqual({
        actionId: "one",
        productionId: FILM,
        maximumMicros: 60,
        status: "reserved",
        actualMicros: null,
        settlementEvidence: null,
        accounting: { schema: 1, basis: "pending" },
        productionOnly: true,
      });
      expect(await db.get<Budget>(stationBudgetPath(ACCOUNT, FILM, "stage-a"))).toBeNull();

      await budget.account("one", { basis: "provider_billed", micros: 50, evidenceDigest: "sha256:bill" });
      expect(await db.get<Budget>(legacyAccountBudgetPath(ACCOUNT))).toBeNull();
      expect(await db.get<Budget>(productionBudgetPath(ACCOUNT, FILM))).toStrictEqual({ limitMicros: 100, reservedMicros: 0, spentMicros: 50, breached: false, revision: 2 });
      expect(await db.get<Reservation>(reservationPath(ACCOUNT, "one"))).toStrictEqual({
        actionId: "one",
        productionId: FILM,
        maximumMicros: 60,
        status: "settled",
        actualMicros: 50,
        settlementEvidence: "sha256:bill",
        accounting: { schema: 1, basis: "provider_billed", priorMetered: null },
        productionOnly: true,
      });
    });

    test("an invalid station id is refused before any read", async () => {
      const db = database();
      const budget = await setup(db, 1000);
      const invalid = ["", "1stage", "Stage-A", "stage_a", "stage/a", "../x", "stage a", "a".repeat(65)];
      const reads: string[] = [];

      for (const stationId of invalid) {
        await expect(budget.createStationBudget(FILM, stationId, 10)).rejects.toThrow("invalid station id");
        expect(() => budget.getStationBudget(FILM, stationId)).toThrow("invalid station id");
        await expect(db.transaction((tx: StateTransaction) => {
          const spy: StateTransaction = {
            get: <T>(path: string) => { reads.push(path); return tx.get<T>(path); },
            create: tx.create,
            set: tx.set,
            delete: tx.delete,
          };
          return budget.reserveInTransaction(spy, FILM, "one", 60, { stationId });
        })).rejects.toThrow("invalid station id");
      }
      expect(reads).toEqual([]);
      expect(await budget.getReservation("one")).toBeNull();
      expect(await budget.getStationBudget(FILM, "stage-a")).toBeNull();

      // The boundary accepts the longest valid id: one lowercase letter plus up to 63 more characters.
      expect(() => stationBudgetPath(ACCOUNT, FILM, `a${"b".repeat(63)}`)).not.toThrow();
      expect(() => stationBudgetPath(ACCOUNT, FILM, "a".repeat(65))).toThrow("invalid station id");
    });
  });
}

describe("station budget document path", () => {
  test("the station budget path is a valid document path", () => {
    const path = stationBudgetPath("account", "film", "stage-a");
    expect(path).toBe("hostedAccounts/YWNjb3VudA/productions/ZmlsbQ/stationBudgets/stage-a");
    expect(path.split("/").length % 2).toBe(0);
    expect(stationBudgetPath("account", "film", `a${"b".repeat(63)}`).split("/").length % 2).toBe(0);
  });
});

cases("station budget memory adapter", () => new MemoryStateDatabase());
if (process.env.FIRESTORE_EMULATOR_HOST && process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1") {
  cases("station budget Firestore emulator", () => new FirestoreStateDatabase(new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` })));
}
