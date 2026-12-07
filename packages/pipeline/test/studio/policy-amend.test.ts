import { studioGateControlsDir } from '../../src/hosted/studio/pack/load.ts';
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createIsProvenFromRegistry, loadControlsRegistry } from "../../../core/src/measurability.ts";
import type { StudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedActionPath, hostedProductionPath, ProductionRepository, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import {
  StudioPolicyRefused,
  amendStudioPolicy,
  amendStudioMemberships,
  commissionStudioProduction,
  readStudioPolicy,
  readStudioProduction,
} from "../../src/hosted/studio/production.ts";
import { advanceStudio } from "../../src/hosted/studio/loop.ts";
import { readStudioPlanBound } from "../../src/hosted/studio/plan-assessment.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";
import { completePlanAssessment } from "./fixtures/plan-agent.ts";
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

const ACTOR = { kind: "person", accountId: ACCOUNT } as const;
const OWNER_MEMBERSHIP: StudioPolicySnapshot["memberships"][number] = {
  schemaVersion: 1,
  scope: "account",
  scopeId: ACCOUNT,
  principal: ACTOR,
  role: "owner",
  grantedBy: { kind: "system", component: "f1-fixture" },
  grantedAt: GRANTED_AT,
};

function membershipPolicy(): StudioPolicySnapshot {
  const policy = f1Policy();
  return { ...policy, memberships: [OWNER_MEMBERSHIP, ...policy.memberships] };
}

async function membershipCommissioned(): Promise<StateDatabase> {
  const db = new MemoryStateDatabase();
  await commissionStudioProduction(db, {
    accountId: ACCOUNT,
    productionId: PRODUCTION,
    budgetLimitMicros: BUDGET,
    policy: membershipPolicy(),
  }, OPTIONS);
  return db;
}

function approverMemberships(): StudioPolicySnapshot["memberships"] {
  return [OWNER_MEMBERSHIP, ...(policyAt(1, addApprover).memberships as StudioPolicySnapshot["memberships"])];
}

describe("membership amendments", () => {
  test("a pending plan assessment remains claimable and can finish after an invitation", async () => {
    const db = new MemoryStateDatabase();
    await seedStudioStarter(db, ADDRESS, ACTOR, OPTIONS);
    await advanceStudio(db, ADDRESS, {
      isProven: createIsProvenFromRegistry(loadControlsRegistry(studioGateControlsDir())),
      clock,
      leaseMs: LEASE_MS,
      maxClockSkewMs: SKEW_MS,
    });
    const agent = { kind: "agent", clientId: "client-plan-owner", onBehalfOf: ACCOUNT } as const;
    const before = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: agent });
    const current = await readStudioPolicy(db, ADDRESS);
    const membership = approverMemberships().at(-1)!;
    const original = await production(db);

    const amended = await amendStudioMemberships(db, {
      address: ADDRESS,
      expectedVersion: current.version,
      actor: ACTOR,
      memberships: [...current.memberships, membership],
    }, OPTIONS);

    expect(amended.replayed).toBe(false);
    expect(amended.production.revision).toBe(original.revision + 1);
    expect(amended.policy).toEqual({
      ...current,
      version: 2,
      createdAt: new Date(CLOCK_MS).toISOString(),
      createdBy: ACTOR,
      memberships: [...current.memberships, membership],
    });
    const after = await readStudioPlanBound(db, ADDRESS, { productionId: PRODUCTION, principal: agent });
    expect(after.actionId).toBe(before.actionId);
    expect(after.challengeId).toBe(before.challengeId);
    await completePlanAssessment(db, ADDRESS, agent.clientId, CLOCK_MS);
    expect((await db.get<Action>(hostedActionPath(ACCOUNT, before.actionId)))?.status).toBe("succeeded");
  });

  test("a claim after the action list refuses the amendment and the running lease can finish", async () => {
    const db = await membershipCommissioned();
    const repo = repository(db);
    await enqueueNoop(db, "claim-race", 0);
    const before = await production(db);
    const racing: StateDatabase = {
      get: db.get.bind(db),
      listActions: async (accountKey, productionId) => {
        const listed = await db.listActions(accountKey, productionId);
        const lease = await repo.claim(PRODUCTION, "claim-race", before.revision, "worker-1", "claim-1", LEASE_MS);
        if (lease === null) throw new Error("claim refused");
        return listed;
      },
      transaction: db.transaction.bind(db),
    };

    const error = await thrown(amendStudioMemberships(racing, {
      address: ADDRESS, expectedVersion: 1, actor: ACTOR, memberships: approverMemberships(),
    }, OPTIONS));

    expect(error).toBeInstanceOf(StateConflict);
    expect((error as Error).message).toBe("work_running");
    expect(await production(db)).toEqual(before);
    expect(await db.get(V2_PATH)).toBeNull();
    const lease = await repo.claim(PRODUCTION, "claim-race", before.revision, "worker-1", "claim-1", LEASE_MS);
    if (lease === null) throw new Error("claim disappeared");
    const renewed = await repo.renew(PRODUCTION, before.revision, lease, LEASE_MS);
    const finished = await repo.finish({
      productionId: PRODUCTION,
      expectedRevision: before.revision,
      lease: renewed,
      outcome: "succeeded",
      result: {},
      nextStatus: "active",
      nextState: before.state,
    });
    expect(finished.action.status).toBe("succeeded");
  });

  test("running work, including an expired lease, refuses with work_running", async () => {
    const db = await membershipCommissioned();
    await enqueueNoop(db, "expired-running", 0);
    const lease = await repository(db).claim(PRODUCTION, "expired-running", 1, "worker-1", "claim-1", LEASE_MS);
    if (lease === null) throw new Error("claim refused");
    const before = await production(db);
    const counter = { transactions: 0 };

    const error = await thrown(amendStudioMemberships(countingDb(db, counter), {
      address: ADDRESS, expectedVersion: 1, actor: ACTOR, memberships: approverMemberships(),
    }, { clock: () => CLOCK_MS + LEASE_MS + SKEW_MS + 1 }));

    expect(error).toBeInstanceOf(StateConflict);
    expect((error as Error).message).toBe("work_running");
    expect(counter.transactions).toBe(0);
    expect(await production(db)).toEqual(before);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("an enqueue after the action list is fenced by the production revision", async () => {
    const db = await membershipCommissioned();
    const racing: StateDatabase = {
      get: db.get.bind(db),
      listActions: async (accountKey, productionId) => {
        const listed = await db.listActions(accountKey, productionId);
        await enqueueNoop(db, "late-enqueue", 0);
        return listed;
      },
      transaction: db.transaction.bind(db),
    };
    const error = await thrown(amendStudioMemberships(racing, {
      address: ADDRESS, expectedVersion: 1, actor: ACTOR, memberships: approverMemberships(),
    }, OPTIONS));

    expect(error).toBeInstanceOf(StateConflict);
    expect((error as Error).message).toBe("production revision changed before the amendment");
    expect((await production(db)).revision).toBe(1);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("an identical replay at a later clock writes nothing and a different actor or membership conflicts", async () => {
    const db = await membershipCommissioned();
    const extraPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/teamChanges/first`;
    let callbacks = 0;
    const input = {
      address: ADDRESS,
      expectedVersion: 1,
      actor: ACTOR,
      memberships: approverMemberships(),
      writes: (tx: StateTransaction) => {
        callbacks += 1;
        tx.create(extraPath, { recorded: true });
      },
    };
    const first = await amendStudioMemberships(db, input, OPTIONS);
    const counter = { transactions: 0 };
    const guarded = countingDb(db, counter);
    const replay = await amendStudioMemberships(guarded, input, { clock: () => CLOCK_MS + 2_000 });
    const changedActor = await thrown(amendStudioMemberships(guarded, {
      ...input, actor: { kind: "person", accountId: "another_owner" },
    }, OPTIONS));
    const changedMembers = await thrown(amendStudioMemberships(guarded, {
      ...input, memberships: f1Policy().memberships,
    }, OPTIONS));

    expect(replay.replayed).toBe(true);
    expect(replay.policy).toEqual(first.policy);
    expect(replay.production).toEqual(first.production);
    expect(changedActor).toBeInstanceOf(StateConflict);
    expect(changedMembers).toBeInstanceOf(StateConflict);
    expect(counter.transactions).toBe(0);
    expect(callbacks).toBe(1);
    expect(await db.get(extraPath)).toEqual({ recorded: true });
    expect(await db.get(V2_PATH)).toEqual(first.policy);
  });

  test("transaction reads are passed to writes and callback failures roll back every write", async () => {
    const db = await membershipCommissioned();
    const root = hostedProductionPath(ACCOUNT, PRODUCTION);
    const sourcePath = `${root}/teamChanges/source`;
    const absentPath = `${root}/teamChanges/absent`;
    const targetPath = `${root}/teamChanges/target`;
    await db.transaction(async (tx) => { tx.create(sourcePath, { invitation: "invite-1" }); });
    const input = {
      address: ADDRESS,
      expectedVersion: 1,
      actor: ACTOR,
      memberships: approverMemberships(),
      reads: [sourcePath, absentPath],
    };

    const error = await thrown(amendStudioMemberships(db, {
      ...input,
      writes: (tx, read) => {
        tx.create(targetPath, { source: read.get(sourcePath) ?? null, absent: read.get(absentPath) ?? null });
        throw new Error("refuse related write");
      },
    }, OPTIONS));
    expect((error as Error).message).toBe("refuse related write");
    expect((await production(db)).revision).toBe(0);
    expect(await db.get(V2_PATH)).toBeNull();
    expect(await db.get(targetPath)).toBeNull();

    await amendStudioMemberships(db, {
      ...input,
      writes: (tx, read) => {
        tx.create(targetPath, { source: read.get(sourcePath) ?? null, absent: read.get(absentPath) ?? null });
      },
    }, OPTIONS);
    expect(await db.get(targetPath)).toEqual({ source: { invitation: "invite-1" }, absent: null });
  });

  test("completed imports can change membership while completed or cancelled studio productions cannot", async () => {
    const imported = await membershipCommissioned();
    const path = hostedProductionPath(ACCOUNT, PRODUCTION);
    await imported.transaction(async (tx) => {
      const current = await tx.get<Production>(path);
      if (current === null) throw new Error("production missing");
      tx.set(path, {
        ...current,
        status: "completed",
        state: {
          hostedAdmission: "imported-v1",
          stateFormat: "imported-state-v1",
          policyVersion: 1,
          import: {
            source: { kind: "repository", path: "fixtures/production", revision: "a".repeat(40) },
            sourceDigest: `sha256:${"b".repeat(64)}`,
            importedAt: GRANTED_AT,
            importedBy: { kind: "system", component: "import" },
            importId: "imp-fixture",
            costMicros: null,
            costs: [],
          },
          form: "film",
          story: null,
          medium: "picture",
          recordedAs: null,
        },
      });
    });
    const input = { address: ADDRESS, expectedVersion: 1, actor: ACTOR, memberships: approverMemberships() };
    const changed = await amendStudioMemberships(imported, input, OPTIONS);
    expect(changed.production.status).toBe("completed");
    expect(changed.production.revision).toBe(1);
    expect((changed.production.state as Record<string, Json>).policyVersion).toBe(2);
    expect(changed.policy.memberships).toEqual(input.memberships);

    for (const status of ["completed", "cancelled"] as const) {
      const db = await membershipCommissioned();
      await db.transaction(async (tx) => {
        const current = await tx.get<Production>(path);
        if (current === null) throw new Error("production missing");
        tx.set(path, { ...current, status });
      });
      const error = await thrown(amendStudioMemberships(db, input, OPTIONS));
      expect(error).toBeInstanceOf(StateConflict);
      expect(await db.get(V2_PATH)).toBeNull();
    }
  });

  test("invalid memberships, wrong versions and unknown production kinds write nothing", async () => {
    const db = await membershipCommissioned();
    const base = membershipPolicy().memberships;
    const counter = { transactions: 0 };
    const guarded = countingDb(db, counter);
    const duplicate = await thrown(amendStudioMemberships(guarded, {
      address: ADDRESS, expectedVersion: 1, actor: ACTOR, memberships: [...base, base[0]!],
    }, OPTIONS));
    const wrongVersion = await thrown(amendStudioMemberships(guarded, {
      address: ADDRESS, expectedVersion: 0, actor: ACTOR, memberships: approverMemberships(),
    }, OPTIONS));
    await repository(db).create("legacy", { stateFormat: "immutable-pages-v1" });
    const unknown = await thrown(amendStudioMemberships(guarded, {
      address: { accountId: ACCOUNT, productionId: "legacy" },
      expectedVersion: 1,
      actor: ACTOR,
      memberships: approverMemberships(),
    }, OPTIONS));

    expect(duplicate).toBeInstanceOf(StudioPolicyRefused);
    expect(wrongVersion).toBeInstanceOf(StateConflict);
    expect(unknown).toBeInstanceOf(StateConflict);
    expect(counter.transactions).toBe(0);
    expect((await production(db)).revision).toBe(0);
    expect(await db.get(V2_PATH)).toBeNull();
  });

  test("refuses removing the owner's account grant", async () => {
    await expectOwnerMembershipRefusal([]);
  });

  test("refuses revoking the owner's account grant", async () => {
    const [owner, ...others] = membershipPolicy().memberships;
    await expectOwnerMembershipRefusal([{ ...owner!, revokedAt: GRANTED_AT }, ...others]);
  });

  test("refuses demoting the owner's account grant", async () => {
    const [owner, ...others] = membershipPolicy().memberships;
    await expectOwnerMembershipRefusal([{ ...owner!, role: "approver" }, ...others]);
  });

  test("refuses replacing the owner with another person", async () => {
    const [owner, ...others] = membershipPolicy().memberships;
    await expectOwnerMembershipRefusal([{ ...owner!, principal: { kind: "person", accountId: "another_owner" } }, ...others]);
  });

  test("refuses adding a second owner", async () => {
    await expectOwnerMembershipRefusal([
      ...membershipPolicy().memberships,
      { ...OWNER_MEMBERSHIP, scope: "production", scopeId: PRODUCTION, principal: { kind: "person", accountId: "another_owner" } },
    ]);
  });

  test("refuses adding an account grant for another person", async () => {
    await expectOwnerMembershipRefusal([
      ...membershipPolicy().memberships,
      { ...OWNER_MEMBERSHIP, role: "delegate", principal: { kind: "person", accountId: "another_person" } },
    ]);
  });

  test("refuses changing the owner's grant metadata", async () => {
    const [owner, ...others] = membershipPolicy().memberships;
    await expectOwnerMembershipRefusal([{ ...owner!, grantedAt: "2026-11-11T00:00:00.000Z" }, ...others]);
  });

  test("the owner can revoke a production-scoped grant without changing the account grant", async () => {
    const db = await membershipCommissioned();
    const before = membershipPolicy();
    const next = before.memberships.map((membership) =>
      membership.scope === "production" && membership.role === "approver" ? { ...membership, revokedAt: GRANTED_AT } : membership,
    );
    const result = await amendStudioMemberships(db, { address: ADDRESS, expectedVersion: 1, actor: ACTOR, memberships: next }, OPTIONS);
    expect(result.policy.memberships).toEqual(next);
    expect(result.policy.memberships[0]).toEqual(OWNER_MEMBERSHIP);
    expect(result.production.revision).toBe(1);
  });

  test("non-owner people, agents and systems cannot amend memberships", async () => {
    const actors = [
      { kind: "person", accountId: "another_person" },
      { kind: "agent", clientId: "agent-1", onBehalfOf: ACCOUNT },
      { kind: "system", component: "other" },
    ] as const;
    for (const actor of actors) {
      const db = await membershipCommissioned();
      const before = await production(db);
      const error = await thrown(amendStudioMemberships(db, {
        address: ADDRESS, expectedVersion: 1, actor, memberships: approverMemberships(),
      }, OPTIONS));
      expect(error).toBeInstanceOf(StudioPolicyRefused);
      expect((error as Error).message).toBe("not_allowed");
      expect((error as StudioPolicyRefused).failures).toEqual([{ field: "actor", reason: "not_allowed" }]);
      expect(await db.get(V2_PATH)).toBeNull();
      expect(await production(db)).toEqual(before);
    }
  });

  test("the owner is checked against the transaction's policy rather than an earlier read", async () => {
    const db = await membershipCommissioned();
    const before = await production(db);
    const forgedActor = { kind: "person", accountId: "another_owner" } as const;
    const original = membershipPolicy();
    const forged = {
      ...original,
      memberships: [{ ...OWNER_MEMBERSHIP, principal: forgedActor }, ...original.memberships.slice(1)],
    };
    const racing: StateDatabase = {
      get: async <T>(path: string): Promise<T | null> => path === V1_PATH ? structuredClone(forged) as T : db.get<T>(path),
      listActions: db.listActions.bind(db),
      transaction: db.transaction.bind(db),
    };
    const error = await thrown(amendStudioMemberships(racing, {
      address: ADDRESS, expectedVersion: 1, actor: forgedActor, memberships: forged.memberships,
    }, OPTIONS));
    expect(error).toBeInstanceOf(StateConflict);
    expect((error as Error).message).toBe("policy changed before the amendment");
    expect(await db.get(V2_PATH)).toBeNull();
    expect(await production(db)).toEqual(before);
  });

  test("agents cannot revoke provider keys in the role contract", () => {
    const roles = JSON.parse(readFileSync(new URL("../../../../contracts/roles.json", import.meta.url), "utf8")) as {
      actions: { revoke_provider_key: { grants: { agent: string } } };
    };
    expect(roles.actions.revoke_provider_key.grants.agent).toBe("no");
  });
});

async function expectOwnerMembershipRefusal(memberships: StudioPolicySnapshot["memberships"]): Promise<void> {
  const db = await membershipCommissioned();
  const before = await production(db);
  const targetPath = `${hostedProductionPath(ACCOUNT, PRODUCTION)}/teamChanges/refused`;
  const error = await thrown(amendStudioMemberships(db, {
    address: ADDRESS,
    expectedVersion: 1,
    actor: ACTOR,
    memberships,
    writes: (tx) => { tx.create(targetPath, { wrote: true }); },
  }, OPTIONS));
  expect(error).toBeInstanceOf(StudioPolicyRefused);
  expect((error as Error).message).toBe("owner_membership_required");
  expect((error as StudioPolicyRefused).failures).toEqual([{ field: "memberships", reason: "owner_membership_required" }]);
  expect(await db.get(V2_PATH)).toBeNull();
  expect(await db.get(targetPath)).toBeNull();
  expect(await production(db)).toEqual(before);
}
