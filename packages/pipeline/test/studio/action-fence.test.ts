import { afterEach, describe, expect, test } from "bun:test";
import { Firestore } from "@google-cloud/firestore";
import { FirestoreStateDatabase } from "../../src/hosted/firestore-state.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, type Action, type Production, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { STUDIO_FENCED_ACTION_LIMIT, studioActionSetDigest, studioActionSetRecorder, studioActionSetsHold } from "../../src/hosted/studio/action-fence.ts";
import { withStudioLiveFeed } from "../../src/hosted/studio/live-feed.ts";
import { amendStudioMemberships, commissionStudioProduction } from "../../src/hosted/studio/production.ts";
import { F1_PRODUCTION_ID, f1Policy } from "./fixtures/synthetic-production.ts";

const address = { accountId: "f1-account", productionId: F1_PRODUCTION_ID };
const accountKey = hostedAccountKey(address.accountId);
const now = Date.UTC(2026, 10, 12, 9, 0, 0);
const actor = { kind: "person", accountId: address.accountId } as const;
const owner = {
 schemaVersion: 1 as const, scope: "account" as const, scopeId: address.accountId, principal: actor, role: "owner" as const,
 grantedBy: { kind: "system" as const, component: "f1-fixture" }, grantedAt: "2026-11-12T00:00:00.000Z",
};
const extraApprover = {
 schemaVersion: 1 as const, scope: "production" as const, scopeId: address.productionId,
 principal: { kind: "person" as const, accountId: "f1-second-approver" }, role: "approver" as const,
 grantedBy: { kind: "system" as const, component: "f1-fixture" }, grantedAt: "2026-11-12T00:00:00.000Z",
};

function action(id: string, productionId = address.productionId, status: Action["status"] = "pending"): Action {
 return { id, productionId, kind: "test", paid: false, payload: {}, fingerprint: id, status, epoch: 0, owner: null,
  claimId: null, expiresAtMs: null, createdAtMs: now, updatedAtMs: now, result: null };
}
function ids(actions: readonly Action[]): string[] { return actions.map((value) => value.id).sort(); }
async function query(tx: StateTransaction, productionId = address.productionId): Promise<Action[]> {
 if (tx.queryOutstandingActions === undefined) throw new Error("transaction query missing");
 return tx.queryOutstandingActions(accountKey, productionId);
}
async function record(db: StateDatabase) {
 const recorder = studioActionSetRecorder(address);
 recorder.record(accountKey, address.productionId, await db.listActions(accountKey, address.productionId));
 return recorder.facts();
}
async function commissioned(db: StateDatabase): Promise<void> {
 const policy = f1Policy();
 await commissionStudioProduction(db, { ...address, budgetLimitMicros: 5_000_000, policy: { ...policy, memberships: [owner, ...policy.memberships] } }, { clock: () => now });
}
function amendment(writes: NonNullable<Parameters<typeof amendStudioMemberships>[1]["writes"]>) {
 return { address, expectedVersion: 1, actor, memberships: [owner, ...f1Policy().memberships, extraApprover], writes };
}

type Fixture = { db: StateDatabase; close(): Promise<void> };
function behavior(name: string, factory: () => Fixture): void {
 describe(name, () => {
  const fixtures: Fixture[] = [];
  const database = (): StateDatabase => { const fixture = factory(); fixtures.push(fixture); return fixture.db; };
  afterEach(async () => { for (const fixture of fixtures.splice(0)) await fixture.close(); });

  test("transaction query equals listActions for statuses, productions and direct action documents", async () => {
   const db = database();
   const otherAccount = "another-account";
   const values = [action("pending"), action("running", address.productionId, "running"), action("done", address.productionId, "succeeded"),
    action("failed", address.productionId, "failed"), action("other-production", "other")];
   await db.transaction(async (tx) => {
    for (const value of values) tx.create(hostedActionPath(address.accountId, value.id), value);
    tx.create(hostedActionPath(otherAccount, "other-account"), action("other-account"));
    tx.create(`${hostedActionPath(address.accountId, "pending")}/nested/child`, action("nested"));
   });
   const listed = await db.listActions(accountKey, address.productionId);
   const queried = await db.transaction((tx) => query(tx));
   expect(ids(queried)).toEqual(["pending", "running"]);
   expect(studioActionSetDigest(queried)).toBe(studioActionSetDigest(listed));
   expect(ids(await db.listActions(accountKey))).toEqual(["other-production", "pending", "running"]);
  });

  test("both query paths refuse an action whose logical id names a different document", async () => {
   const db = database();
   await db.transaction(async (tx) => {
    tx.create(hostedActionPath(address.accountId, "actual-path"), action("claimed-id"));
   });
   await expect(db.listActions(accountKey, address.productionId)).rejects.toThrow("invalid action document identity");
   await expect(db.transaction((tx) => query(tx))).rejects.toThrow("invalid action document identity");
  });

  test("rejects invalid scopes and transaction reads after every write kind", async () => {
   const db = database();
   await expect(db.listActions("bad/key", address.productionId)).rejects.toThrow();
   await expect(db.listActions(accountKey, "")).rejects.toThrow();
   await expect(db.transaction((tx) => tx.queryOutstandingActions!(accountKey, ""))).rejects.toThrow();
   await expect(db.transaction((tx) => tx.queryOutstandingActions!(accountKey, undefined as unknown as string))).rejects.toThrow();
   for (const kind of ["create", "set", "delete"] as const) {
    await expect(db.transaction(async (tx) => {
     const path = hostedActionPath(address.accountId, `write-${kind}`);
     if (kind === "delete") tx.delete(path);
     else tx[kind](path, action(`write-${kind}`));
     await query(tx);
    })).rejects.toThrow();
    expect(await db.get(hostedActionPath(address.accountId, `write-${kind}`))).toBeNull();
   }
  });

  test("a membership callback can restore the root and create a phantom action", async () => {
   const db = database();
   await commissioned(db);
   const facts = await record(db);
   const root = hostedProductionPath(address.accountId, address.productionId);
   const before = await db.get<Production>(root);
   if (before === null) throw new Error("fixture production missing");
   await amendStudioMemberships(db, amendment((tx) => {
    tx.set(root, before);
    tx.create(hostedActionPath(address.accountId, "callback-phantom"), action("callback-phantom"));
   }), { clock: () => now });
   expect(await db.get(root)).toEqual(before);
   expect(ids(await db.listActions(accountKey, address.productionId))).toEqual(["callback-phantom"]);
   expect(await db.transaction((tx) => studioActionSetsHold(tx, facts))).toBe("moved");
  });

  test("a membership callback writing only an invitation leaves the action set unchanged", async () => {
   const db = database();
   await commissioned(db);
   const facts = await record(db);
   const invitation = `${hostedProductionPath(address.accountId, address.productionId)}/invitations/first`;
   await amendStudioMemberships(db, amendment((tx) => tx.create(invitation, { invited: true })), { clock: () => now });
   expect(await db.get(invitation)).toEqual({ invited: true });
   expect(await db.transaction((tx) => studioActionSetsHold(tx, facts))).toBe("holds");
  });

  test("an action that came and went across two production revisions leaves the same set", async () => {
   const db = database();
   await commissioned(db);
   const facts = await record(db);
   const root = hostedProductionPath(address.accountId, address.productionId);
   const before = await db.get<Production>(root);
   if (before === null) throw new Error("fixture production missing");
   const path = hostedActionPath(address.accountId, "replayed");
   await db.transaction(async (tx) => { tx.set(root, { ...before, revision: before.revision + 1 }); tx.create(path, action("replayed")); });
   await db.transaction(async (tx) => { tx.set(root, { ...before, revision: before.revision + 2 }); tx.set(path, action("replayed", address.productionId, "succeeded")); });
   expect(await db.transaction((tx) => studioActionSetsHold(tx, facts))).toBe("holds");
  });
 });
}

behavior("outstanding action fence on memory", () => ({ db: new MemoryStateDatabase(), close: async () => {} }));
const emulator = process.env.BACKLOT_TEST_FIRESTORE_EMULATOR === "1"
 && /^(?:localhost|127\.0\.0\.1):[1-9][0-9]*$/.test(process.env.FIRESTORE_EMULATOR_HOST ?? "");
if (emulator) behavior("outstanding action fence on Firestore emulator", () => {
 const client = new Firestore({ projectId: `backlot-${crypto.randomUUID().slice(0, 8)}` });
 return { db: new FirestoreStateDatabase(client), close: () => client.terminate() };
});

describe("action-set recorder", () => {
 test("sorts full documents and rejects changed repeated queries and foreign scopes", () => {
  const a = action("a"), b = action("b", address.productionId, "running");
  const recorder = studioActionSetRecorder(address);
  recorder.record(accountKey, address.productionId, [b, a]);
  const facts = recorder.facts();
  recorder.record(accountKey, address.productionId, [a, b]);
  expect(recorder.facts()).toEqual(facts);
  expect(() => recorder.record(accountKey, address.productionId, [{ ...a, expiresAtMs: 3 }, b])).toThrow("action query moved");
  expect(() => recorder.record("other", address.productionId, [])).toThrow();
  expect(() => recorder.record(accountKey, undefined, [])).toThrow();
  expect(() => recorder.record(accountKey, "other", [])).toThrow();
  expect(() => recorder.record(accountKey, address.productionId, [action("wrong", "other")])).toThrow();
  expect(() => recorder.record(accountKey, address.productionId, [action("done", address.productionId, "succeeded")])).toThrow();
 });

 test("accepts 256 actions and refuses over-limit or duplicate ids", async () => {
  const actions = Array.from({ length: STUDIO_FENCED_ACTION_LIMIT }, (_, index) => action(`action-${index}`));
  const recorder = studioActionSetRecorder(address);
  recorder.record(accountKey, address.productionId, actions);
  expect(await studioActionSetsHold({ queryOutstandingActions: async () => [...actions].reverse() }, recorder.facts())).toBe("holds");
  expect(() => studioActionSetDigest([...actions, action("too-many")])).toThrow();
  expect(() => recorder.record(accountKey, address.productionId, [...actions, action("too-many")])).toThrow();
  expect(() => studioActionSetDigest([actions[0]!, actions[0]!])).toThrow();
  expect(() => recorder.record(accountKey, address.productionId, [actions[0]!, actions[0]!])).toThrow();
  expect(await studioActionSetsHold({ queryOutstandingActions: async () => [...actions, action("too-many")] }, recorder.facts())).toBe("moved");
  expect(await studioActionSetsHold({ queryOutstandingActions: async () => [actions[0]!, actions[0]!] }, recorder.facts())).toBe("moved");
 });

 test("reports moved on a full-document change and unsupported when a wrapper drops the query", async () => {
  const recorder = studioActionSetRecorder(address);
  recorder.record(accountKey, address.productionId, [action("leased")]);
  expect(await studioActionSetsHold({ queryOutstandingActions: async () => [{ ...action("leased"), expiresAtMs: 42 }] }, recorder.facts())).toBe("moved");
  expect(await studioActionSetsHold({}, recorder.facts())).toBe("unsupported");
  expect(await studioActionSetsHold({}, [])).toBe("unsupported");
 });

 test("live feed forwards the query and preserves an unsupported transaction", async () => {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => tx.create(hostedActionPath(address.accountId, "pending"), action("pending")));
  const live = withStudioLiveFeed(db, { clock: () => now });
  expect(ids(await live.transaction((tx) => query(tx)))).toEqual(ids(await db.listActions(accountKey, address.productionId)));
  const dropped: StateDatabase = {
   get: db.get.bind(db), listActions: db.listActions.bind(db),
   transaction: (body) => db.transaction((tx) => body({ get: tx.get, create: tx.create, set: tx.set, delete: tx.delete })),
  };
  const wrapped = withStudioLiveFeed(dropped, { clock: () => now });
  expect(await wrapped.transaction((tx) => studioActionSetsHold(tx, []))).toBe("unsupported");
 });
});
