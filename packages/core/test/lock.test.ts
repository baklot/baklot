import { afterEach, beforeEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { openDatabase } from "../src/db.ts";
import type { OmniDatabase } from "../src/db.ts";
import { RunLock } from "../src/lock.ts";

let dbPath: string;
let db: OmniDatabase;
let lock: RunLock;
const PROD = "p1";

beforeEach(() => {
  dbPath = join(tmpdir(), `omniopera-lock-${randomUUID()}.db`);
  db = openDatabase(dbPath);
  db.db.query(
    `INSERT INTO production (id,title,kind,fps,width,height,canon_version,rubric_version,
       spend_cap_cents,max_operations,created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(PROD, "t", "spot", 30, 1920, 1080, "v1", "r1", 500, 100, "2026-01-01T00:00:00Z");
  lock = new RunLock(db, 60_000);
});

afterEach(() => {
  db.close();
  rmSync(dbPath, { force: true });
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });
});

test("the first acquirer wins and the second is refused", () => {
  const a = lock.acquire(PROD);
  expect(a.ok).toBe(true);
  const b = lock.acquire(PROD);
  expect(b.ok).toBe(false);
});

test("a stale lock is taken over", () => {
  const t0 = new Date("2026-01-01T00:00:00Z");
  const first = lock.acquire(PROD, t0);
  expect(first.ok).toBe(true);
  // Two minutes later, past the 60s stale window.
  const later = new Date("2026-01-01T00:02:00Z");
  const second = lock.acquire(PROD, later);
  expect(second.ok).toBe(true);
  if (second.ok) expect(second.tookOverFrom).not.toBeNull();
});

test("a heartbeat keeps a lock alive against takeover", () => {
  const t0 = new Date("2026-01-01T00:00:00Z");
  const first = lock.acquire(PROD, t0);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  lock.heartbeat(first.handle, new Date("2026-01-01T00:01:50Z"));
  expect(lock.acquire(PROD, new Date("2026-01-01T00:02:00Z")).ok).toBe(false);
});

test("a superseded worker learns it lost the lock and must stop", () => {
  // Without this signal an evicted worker keeps spending money against a
  // production another worker now owns.
  const t0 = new Date("2026-01-01T00:00:00Z");
  const first = lock.acquire(PROD, t0);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  lock.acquire(PROD, new Date("2026-01-01T00:02:00Z"));
  expect(lock.heartbeat(first.handle, new Date("2026-01-01T00:02:01Z"))).toBe(false);
});

test("releasing a lock you no longer hold does not evict the new owner", () => {
  const t0 = new Date("2026-01-01T00:00:00Z");
  const first = lock.acquire(PROD, t0);
  expect(first.ok).toBe(true);
  if (!first.ok) return;
  const second = lock.acquire(PROD, new Date("2026-01-01T00:02:00Z"));
  expect(second.ok).toBe(true);
  expect(lock.release(first.handle)).toBe(false);
  // The new owner still holds it.
  expect(lock.acquire(PROD, new Date("2026-01-01T00:02:05Z")).ok).toBe(false);
});

test("only one of many racing acquirers succeeds", () => {
  const results = Array.from({ length: 20 }, () => lock.acquire(PROD));
  expect(results.filter((r) => r.ok).length).toBe(1);
});
