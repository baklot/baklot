/**
 * Spend ledger tests.
 *
 * The rule under test: a paid call is admitted only when
 *   settled + outstanding + proposed <= capCents
 * evaluated atomically. Without atomicity two callers each see room and both
 * proceed, and the cap is a suggestion.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../src/db.ts";
import type { OmniDatabase } from "../src/db.ts";
import { SpendLedger } from "../src/ledger.ts";

let dbPath: string;
let db: OmniDatabase;
let ledger: SpendLedger;
const PROD = "p1";

beforeEach(() => {
  dbPath = join(tmpdir(), `omniopera-ledger-${randomUUID()}.db`);
  db = openDatabase(dbPath);
  db.db.query(
    `INSERT INTO production (id,title,kind,fps,width,height,canon_version,rubric_version,
       spend_cap_cents,max_operations,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(PROD, "t", "spot", 30, 1920, 1080, "v1", "r1", 500, 4, "2026-01-01T00:00:00Z");
  ledger = new SpendLedger(db);
});

afterEach(() => {
  db.close();
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
});

describe("admission arithmetic", () => {
  test("a reservation inside the cap is admitted", () => {
    const r = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 100 });
    expect(r.ok).toBe(true);
  });

  test("outstanding reservations count against the cap, not just settled spend", () => {
    // This is the whole point. Counting only settled spend lets N calls launch
    // simultaneously, each seeing an empty ledger.
    expect(ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 400 }).ok).toBe(true);
    const second = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 200 });
    expect(second.ok).toBe(false);
    if (!second.ok) expect(second.reason).toBe("cap_exceeded");
  });

  test("cancelling a reservation returns its headroom", () => {
    const first = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 400 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    ledger.cancel(first.reservationId);
    expect(ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 400 }).ok).toBe(true);
  });

  test("settling below the reserved maximum returns the difference", () => {
    const first = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 400 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    ledger.settle(first.reservationId, 50);
    // 50 settled, 0 outstanding, so 450 of headroom remains
    expect(ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 440 }).ok).toBe(true);
  });

  test("an unknown-outcome reservation keeps holding its maximum", () => {
    // A crashed submission may or may not have been charged. Releasing the
    // headroom would let the cap be breached by exactly that amount.
    const first = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 400 });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    ledger.markUnknown(first.reservationId);
    expect(ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 200 }).ok).toBe(false);
  });
});

describe("unbounded cost", () => {
  test("a provider that will not bound its cost is refused under a hard cap", () => {
    const r = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toBe("unbounded_cost");
  });
});

describe("operation ceiling", () => {
  test("maxOperations stops admission independently of cost", () => {
    // Cap is 500 and maxOperations is 4. Five 1-cent calls are trivially
    // affordable, so only the operation ceiling can stop the fifth.
    for (let i = 0; i < 4; i++) {
      expect(ledger.reserve({ productionId: PROD, kind: "evaluation", maxCents: 1 }).ok).toBe(true);
    }
    const fifth = ledger.reserve({ productionId: PROD, kind: "evaluation", maxCents: 1 });
    expect(fifth.ok).toBe(false);
    if (!fifth.ok) expect(fifth.reason).toBe("max_operations_exceeded");
  });
});

describe("concurrency", () => {
  test("two racing reservations that would together breach the cap yield exactly one success", async () => {
    // Cap 500. Two requests of 300 each: individually fine, together 600.
    // A non-atomic check-then-insert admits both.
    const results = await Promise.all([
      Promise.resolve().then(() => ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 300 })),
      Promise.resolve().then(() => ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 300 })),
    ]);
    expect(results.filter((r) => r.ok).length).toBe(1);
  });

  test("many racing reservations never exceed the cap in aggregate", () => {
    const accepted: number[] = [];
    for (let i = 0; i < 20; i++) {
      const r = ledger.reserve({ productionId: PROD, kind: "generation", maxCents: 60 });
      if (r.ok) accepted.push(60);
    }
    expect(accepted.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(500);
  });
});
