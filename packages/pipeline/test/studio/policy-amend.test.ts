import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { ProductionRepository, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import {
  StudioPolicyRefused,
  amendStudioPolicy,
  commissionStudioProduction,
  readStudioPolicy,
  readStudioProduction,
} from "../../src/hosted/studio/production.ts";
import { F1_PRODUCTION_ID, f1Policy } from "./fixtures/synthetic-production.ts";

/**
 * Phase C2 slice S2 (decision L22): the owner amends the policy snapshot at a step boundary. Fixture F1 in
 * MemoryStateDatabase, no vendor call. Every policy is built from f1Policy() and changes only memberships or a rubric
 * digest, so this test passes before and after the later removal of the gate's implementation and control fields.
 */

const ACCOUNT = "f1-account";
const PRODUCTION = F1_PRODUCTION_ID;
const ADDRESS = { accountId: ACCOUNT, productionId: PRODUCTION };
const BUDGET = 5_000_000;
const CLOCK_MS = Date.UTC(2026, 10, 12, 9, 0, 0);
const clock = () => CLOCK_MS;
const OPTIONS = { clock };
const SKEW_MS = 1_000;
const LEASE_MS = 60_000;
const GRANTED_AT = "2026-11-12T00:00:00.000Z";
const V1_PATH = studioPolicyPath(ACCOUNT, PRODUCTION, 1);
const V2_PATH = studioPolicyPath(ACCOUNT, PRODUCTION, 2);

type Mutable = { [key: string]: unknown };

/** A fresh copy of f1Policy at `version`, edited by `edit`. */
function policyAt(version: number, edit: (policy: Mutable) => void = () => { }): Mutable {
  const policy = structuredClone(f1Policy()) as unknown as Mutable;
  policy.version = version;
  edit(policy);
  return policy;
}

/** Adds a second approver to the production: the membership change this test amends with. */
function addApprover(policy: Mutable): void {
  (policy.memberships as Mutable[]).push({
    schemaVersion: 1,
    scope: "production",
    scopeId: PRODUCTION,
    principal: { kind: "person", accountId: "f1-second-approver" },
    role: "approver",
    grantedBy: { kind: "system", component: "f1-fixture" },
    grantedAt: GRANTED_AT,
  });
}

/** Sets the greenlight gate's rubric digest, the only gate leaf these tests change. */
function setRubric(rubricDigest: string): (policy: Mutable) => void {
  return (policy) => {
    const gate = (policy.gates as Mutable[]).find((record) => record.gate === "greenlight");
    if (gate === undefined) throw new Error("fixture has no greenlight gate");
    gate.rubricDigest = rubricDigest;
  };
}

/** A rubric change: new content the amendment must treat as a different version. */
const changeRubric = setRubric(`sha256:${"6".repeat(64)}`);

/** The same store with a transaction counter, to prove a refusal or a replay opens no transaction. */
function countingDb(db: StateDatabase, counter: { transactions: number }): StateDatabase {
  return {
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => {
      counter.transactions += 1;
      return db.transaction<T>(body);
    },
  };
}

async function commissioned(): Promise<StateDatabase> {
  const db = new MemoryStateDatabase();
  await commissionStudioProduction(db, { accountId: ACCOUNT, productionId: PRODUCTION, budgetLimitMicros: BUDGET, policy: f1Policy() }, OPTIONS);
  return db;
}

async function production(db: StateDatabase): Promise<Production> {
  const found = await readStudioProduction(db, ADDRESS);
  if (found === null) throw new Error("production missing");
  return found;
}

function repository(db: StateDatabase): ProductionRepository {
  return new ProductionRepository(db, ACCOUNT, { maxClockSkewMs: SKEW_MS, clock });
}

/** Enqueues one no-op outbox action on the production, as the outbox does, with no studio controller involved. */
async function enqueueNoop(db: StateDatabase, id: string, expectedRevision: number): Promise<void> {
  await repository(db).enqueue({
    productionId: PRODUCTION,
    expectedRevision,
    nextStatus: "active",
    nextState: (await production(db)).state,
    action: { id, kind: "test.noop", paid: false, payload: {} },
  });
}

type Settled<T> = { ok: true; value: T } | { ok: false; error: unknown };

async function settle<T>(work: Promise<T>): Promise<Settled<T>> {
  try {
    return { ok: true, value: await work };
  } catch (error) {
    return { ok: false, error };
  }
}

/** The error a call throws. A call that does not throw fails the test. */
async function thrown(work: Promise<unknown>): Promise<unknown> {
  try {
    await work;
  } catch (error) {
    return error;
  }
  throw new Error("expected the call to throw");
}

describe("the owner amends the policy snapshot (L22)", () => {
  test("amending to version 2 adds an approver: revision + 1, policyVersion 2, version 1 untouched", async () => {
    const db = await commissioned();
    const before = await production(db);
    const v1Before = JSON.stringify(await db.get(V1_PATH));

    const result = await amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) }, OPTIONS);

    expect(result.replayed).toBe(false);
    const after = await production(db);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.status).toBe(before.status);
    expect(after.state).toEqual({ ...(before.state as Record<string, Json>), policyVersion: 2 });
    expect(result.production).toEqual(after);
    expect(result.policy.version).toBe(2);
    const read = await readStudioPolicy(db, ADDRESS);
    expect(read.version).toBe(2);
    expect(read.memberships).toHaveLength(3);
    expect(JSON.stringify(await db.get(V1_PATH))).toBe(v1Before);
  });

  test("an identical replay returns replayed with the same revision, and opens no transaction", async () => {
    const db = await commissioned();
    const input = { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) };
    const first = await amendStudioPolicy(db, input, OPTIONS);

    const counter = { transactions: 0 };
    const replay = await amendStudioPolicy(countingDb(db, counter), input, OPTIONS);

    expect(replay.replayed).toBe(true);
    expect(replay.production.revision).toBe(first.production.revision);
    expect(replay.policy).toEqual(first.policy);
    expect(counter.transactions).toBe(0);
    expect((await production(db)).revision).toBe(first.production.revision);
  });

  test("a different version 2 under the same expected version throws StateConflict and writes nothing", async () => {
    const db = await commissioned();
    await amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) }, OPTIONS);
    const revision = (await production(db)).revision;
    const v2Before = JSON.stringify(await db.get(V2_PATH));

    const error = await thrown(amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, changeRubric) }, OPTIONS));

    expect(error).toBeInstanceOf(StateConflict);
    expect((await production(db)).revision).toBe(revision);
    expect(JSON.stringify(await db.get(V2_PATH))).toBe(v2Before);
  });

  test("a wrong expectedVersion throws StateConflict and writes nothing", async () => {
    const db = await commissioned();
    const counter = { transactions: 0 };

    // The production is at version 1. Version 1 under expectedVersion 0 is the commission itself, not an amendment.
    const zero = await thrown(amendStudioPolicy(countingDb(db, counter), { ...ADDRESS, expectedVersion: 0, policy: policyAt(1) }, OPTIONS));
    const five = await thrown(amendStudioPolicy(countingDb(db, counter), { ...ADDRESS, expectedVersion: 5, policy: policyAt(6) }, OPTIONS));

    expect(zero).toBeInstanceOf(StateConflict);
    expect(five).toBeInstanceOf(StateConflict);
    expect(counter.transactions).toBe(0);
    expect((await production(db)).revision).toBe(0);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("an input that is not the next version of this production is refused, with nothing written", async () => {
    const db = await commissioned();
    const counter = { transactions: 0 };
    const guarded = countingDb(db, counter);

    const skipped = await thrown(amendStudioPolicy(guarded, { ...ADDRESS, expectedVersion: 1, policy: policyAt(3) }, OPTIONS));
    const otherProduction = await thrown(
      amendStudioPolicy(guarded, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, (policy) => { policy.productionId = "another-production"; }) }, OPTIONS),
    );
    const notMirrorValid = await thrown(
      amendStudioPolicy(guarded, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, setRubric("sha256:not-hex")) }, OPTIONS),
    );

    expect(skipped).toBeInstanceOf(StudioPolicyRefused);
    expect((skipped as StudioPolicyRefused).failures.map((failure) => failure.field)).toContain("version");
    expect(otherProduction).toBeInstanceOf(StudioPolicyRefused);
    expect((otherProduction as StudioPolicyRefused).failures.map((failure) => failure.field)).toContain("productionId");
    expect(notMirrorValid).toBeInstanceOf(StudioPolicyRefused);
    expect((notMirrorValid as StudioPolicyRefused).failures.length).toBeGreaterThan(0);
    expect(counter.transactions).toBe(0);
    expect((await production(db)).revision).toBe(0);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("a production that is not studio-v1, or does not exist, is refused", async () => {
    const db = await commissioned();
    await repository(db).create("legacy", { stateFormat: "immutable-pages-v1" });

    const legacy = await thrown(amendStudioPolicy(db, { accountId: ACCOUNT, productionId: "legacy", expectedVersion: 1, policy: policyAt(2, (policy) => { policy.productionId = "legacy"; }) }, OPTIONS));
    const missing = await thrown(amendStudioPolicy(db, { accountId: ACCOUNT, productionId: "missing", expectedVersion: 1, policy: policyAt(2, (policy) => { policy.productionId = "missing"; }) }, OPTIONS));

    expect(legacy).toBeInstanceOf(StateConflict);
    expect(missing).toBeInstanceOf(StateConflict);
  });

  test("a cancelled production refuses the amendment", async () => {
    const db = await commissioned();
    await repository(db).cancel(PRODUCTION, 0);

    const error = await thrown(amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) }, OPTIONS));

    expect(error).toBeInstanceOf(StateConflict);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("a pending action refuses the amendment, and nothing is written", async () => {
    const db = await commissioned();
    await enqueueNoop(db, "operation-pending", 0);
    const revision = (await production(db)).revision;

    const outcome = await settle(amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) }, OPTIONS));

    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error).toBeInstanceOf(StateConflict);
    expect((await production(db)).revision).toBe(revision);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("a running action refuses the amendment, its lease renews at the claimed revision, and the amendment is accepted once it finishes", async () => {
    const db = await commissioned();
    const repo = repository(db);
    await enqueueNoop(db, "operation-running", 0);
    const lease = await repo.claim(PRODUCTION, "operation-running", 1, "worker-1", "claim-1", LEASE_MS);
    if (lease === null) throw new Error("claim refused");

    const amend = await settle(amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) }, OPTIONS));
    const renew = await settle(repo.renew(PRODUCTION, 1, lease, LEASE_MS));
    // Under a refused amendment the claimed revision is still current, so the renewal succeeds.
    expect({ amended: amend.ok, renewed: renew.ok }).toEqual({ amended: false, renewed: true });
    if (!amend.ok) expect(amend.error).toBeInstanceOf(StateConflict);
    if (!renew.ok) throw renew.error;

    await repo.finish({
      productionId: PRODUCTION,
      expectedRevision: 1,
      lease: renew.value,
      outcome: "succeeded",
      result: {},
      nextStatus: "active",
      nextState: (await production(db)).state,
    });
    const accepted = await amendStudioPolicy(db, { ...ADDRESS, expectedVersion: 1, policy: policyAt(2, addApprover) }, OPTIONS);

    expect(accepted.replayed).toBe(false);
    expect(accepted.production.revision).toBe(3);
    expect(accepted.production.state).toMatchObject({ policyVersion: 2 });
    expect((await readStudioPolicy(db, ADDRESS)).version).toBe(2);
  });
});
