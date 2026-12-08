import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { initialStudioOwnerRoster, nextStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { changeStudioOwnerRoster } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { configureSignInDispatch, drainSignInOutbox, enqueueSignIn, SIGN_IN_DISPATCH_PATH, SIGN_IN_OUTBOX_PATH, SIGN_IN_SWEEP_HEALTH_PATH } from "../server/sign-in-outbox.ts";
import { CODE_TTL_MS, MIN_SEND_INTERVAL_MS, codePath, verifySignInCode, type StudioEmailCodeRecord } from "../server/sign-in.ts";
import { enableSignInDispatch, jsonOf, latestCode, LISTED, OTHER_LISTED, ReadHookDb, requestCode, startHarness, verifyCode } from "./sign-in-harness.ts";

const UID = "11111111-1111-4111-8111-111111111111";
const STRANGER = "stranger@example.com";

async function fixture() {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([LISTED])); });
  const h = await startHarness({ db, databaseUid: UID });
  return { h, db };
}

describe("durable sign-in dispatch", () => {
  test("responds uniformly and only checks eligibility in the worker", async () => {
    const { h } = await fixture();
    try {
      const pausedOwner = await requestCode(h, LISTED);
      const pausedStranger = await requestCode(h, STRANGER);
      expect(pausedOwner.status).toBe(503);
      expect(jsonOf(pausedOwner)).toEqual(jsonOf(pausedStranger));
      await enableSignInDispatch(h);
      const owner = await requestCode(h, LISTED);
      const stranger = await requestCode(h, STRANGER);
      expect(owner.status).toBe(202);
      expect(stranger.status).toBe(202);
      expect(jsonOf(owner)).toEqual(jsonOf(stranger));
      expect(h.resend.messages()).toHaveLength(0);
      await drainSignInOutbox(h.deps);
      expect(h.resend.messages().map((mail) => mail.to)).toEqual([LISTED]);
      expect((await verifyCode(h, LISTED, latestCode(h))).status).toBe(200);
    } finally { await h.close(); }
  });

  test("stale sweep and a paused dispatcher refuse requests without spending the address budget", async () => {
    const { h } = await fixture();
    try {
      await enableSignInDispatch(h);
      h.clock.advance(120_001);
      expect((await requestCode(h, LISTED)).status).toBe(503);
      await drainSignInOutbox(h.deps);
      await configureSignInDispatch(h.deps.db, { databaseUid: UID, accepting: false, maxIdleMs: 120_000, expectedGeneration: 1 });
      expect((await requestCode(h, LISTED)).status).toBe(503);
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
    } finally { await h.close(); }
  });

  test("pause and resume fence the old lease and heartbeat even when a worker is mid-dispatch", async () => {
    const { h } = await fixture();
    try {
      await enableSignInDispatch(h);
      const oldHealth = await h.deps.db.get(SIGN_IN_SWEEP_HEALTH_PATH);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      let transactions = 0;
      const racing: StateDatabase = {
        get: (path) => h.deps.db.get(path),
        listActions: (accountKey, productionId) => h.deps.db.listActions(accountKey, productionId),
        transaction: async (body) => {
          if (++transactions === 2) {
            expect(await configureSignInDispatch(h.deps.db, { databaseUid: UID, accepting: false, maxIdleMs: 120_000, expectedGeneration: 1 })).toBe(2);
            await expect(configureSignInDispatch(h.deps.db, { databaseUid: UID, accepting: true, maxIdleMs: 120_000, expectedGeneration: 1 })).rejects.toThrow("stale");
            expect(await configureSignInDispatch(h.deps.db, { databaseUid: UID, accepting: true, maxIdleMs: 120_000, expectedGeneration: 2 })).toBe(3);
          }
          return h.deps.db.transaction(body);
        },
      };
      await drainSignInOutbox({ ...h.deps, db: racing });
      expect(h.resend.messages()).toHaveLength(0);
      expect(await h.deps.db.get(SIGN_IN_SWEEP_HEALTH_PATH)).toEqual(oldHealth);
      expect((await requestCode(h, OTHER_LISTED)).status).toBe(503);
      await drainSignInOutbox(h.deps);
      expect(await h.deps.db.get(SIGN_IN_SWEEP_HEALTH_PATH)).toMatchObject({ generation: 3 });
      expect((await requestCode(h, OTHER_LISTED)).status).toBe(202);
      expect(await h.deps.db.get(SIGN_IN_DISPATCH_PATH)).toMatchObject({ generation: 3, accepting: true });
    } finally { await h.close(); }
  });

  test("unknown intake and a failed older delivery cannot spend the fresh owner's send slots", async () => {
    const db = new MemoryStateDatabase();
    await db.transaction(async (tx) => { tx.create(STUDIO_OWNER_ROSTER_PATH, initialStudioOwnerRoster([LISTED, OTHER_LISTED])); });
    const h = await startHarness({ db, databaseUid: UID });
    try {
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      const sends: string[] = [];
      const vendorFetch: typeof h.deps.vendorFetch = async (input, init) => {
        const mail = JSON.parse(String(init?.body)) as { to: string[] };
        sends.push(mail.to[0]!);
        if (mail.to[0] === LISTED) return Response.json({ name: "transport_error" }, { status: 503 });
        return h.deps.vendorFetch(input, init);
      };
      await drainSignInOutbox({ ...h.deps, vendorFetch });
      h.clock.advance(60_001);
      for (let index = 0; index < 80; index++) {
        expect(await enqueueSignIn(h.deps, `unknown-${index}@example.com`, `client-${index}`, h.clock.now())).toEqual({ kind: "sent" });
      }
      expect((await requestCode(h, OTHER_LISTED)).status).toBe(202);
      await drainSignInOutbox({ ...h.deps, vendorFetch });
      expect(sends).toEqual([LISTED, OTHER_LISTED, LISTED]);
      expect(h.resend.messages().map((mail) => mail.to)).toEqual([OTHER_LISTED]);
      expect((await verifyCode(h, OTHER_LISTED, latestCode(h))).status).toBe(200);
    } finally { await h.close(); }
  });

  test("removal before dispatch prevents delivery", async () => {
    const { h, db } = await fixture();
    try {
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      await db.transaction(async (tx) => {
        const roster = await tx.get<ReturnType<typeof initialStudioOwnerRoster>>(STUDIO_OWNER_ROSTER_PATH);
        if (roster === null) throw new Error("missing roster");
        tx.set(STUDIO_OWNER_ROSTER_PATH, nextStudioOwnerRoster(roster, []));
      });
      await drainSignInOutbox(h.deps);
      expect(h.resend.messages()).toHaveLength(0);
    } finally { await h.close(); }
  });

  test.each(["unclaimed owner", "existing person"] as const)("an old %s code cannot cross admission loss and readmission", async (kind) => {
    const { h, db } = await fixture();
    try {
      await enableSignInDispatch(h);
      if (kind === "existing person") {
        expect((await requestCode(h, LISTED)).status).toBe(202);
        await drainSignInOutbox(h.deps);
        expect((await verifyCode(h, LISTED, latestCode(h))).status).toBe(200);
        h.clock.advance(MIN_SEND_INTERVAL_MS);
      }
      expect((await requestCode(h, LISTED)).status).toBe(202);
      await drainSignInOutbox(h.deps);
      const oldCode = latestCode(h);
      await changeStudioOwnerRoster(db, { expectedRevision: 1, owners: [] });
      await changeStudioOwnerRoster(db, { expectedRevision: 2, owners: [LISTED] });
      expect((await verifyCode(h, LISTED, oldCode)).status).toBe(400);
      h.clock.advance(MIN_SEND_INTERVAL_MS);
      await drainSignInOutbox(h.deps);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      await drainSignInOutbox(h.deps);
      expect((await verifyCode(h, LISTED, latestCode(h))).status).toBe(200);
    } finally { await h.close(); }
  });

  test("the issued code receives its full lifetime after a delayed queue", async () => {
    const { h } = await fixture();
    try {
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      h.clock.advance(CODE_TTL_MS - 1000);
      await drainSignInOutbox(h.deps);
      const record = await h.deps.db.get<StudioEmailCodeRecord>(codePath(LISTED));
      expect(record?.expiresAt).toBe(h.clock.now() + CODE_TTL_MS);
      h.clock.advance(CODE_TTL_MS - 1000);
      expect((await verifyCode(h, LISTED, latestCode(h))).status).toBe(200);
    } finally { await h.close(); }
  });

  test("a code expiring during admission reads cannot open a session", async () => {
    const { h } = await fixture();
    try {
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      await drainSignInOutbox(h.deps);
      const code = latestCode(h);
      const record = await h.deps.db.get<StudioEmailCodeRecord>(codePath(LISTED));
      if (record === null) throw new Error("code record missing");
      const hooked = new ReadHookDb(h.deps.db);
      hooked.afterRead = (path) => {
        if (path === STUDIO_OWNER_ROSTER_PATH) {
          hooked.afterRead = null;
          h.clock.advance(record.expiresAt - h.clock.now());
        }
      };
      expect(await verifySignInCode({ ...h.deps, db: hooked }, LISTED, code, "deadline-test")).toEqual({ kind: "refused" });
      expect((await h.deps.db.get<StudioEmailCodeRecord>(codePath(LISTED)))?.consumedAt).toBeUndefined();
    } finally { await h.close(); }
  });

  test("retries an accepted send idempotently after the worker loses its completion write", async () => {
    const { h } = await fixture();
    try {
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
      const base = h.deps.db;
      const failing: StateDatabase = {
        get: (path) => base.get(path), listActions: (account, production) => base.listActions(account, production),
        transaction: (body) => base.transaction(async (tx) => {
          const wrapped: StateTransaction = {
            get: (path) => tx.get(path), create: (path, value) => tx.create(path, value), delete: (path) => tx.delete(path),
            set: (path, value) => {
              const tasks: unknown = typeof value === "object" && value !== null ? Reflect.get(value, "tasks") : undefined;
              if (path === SIGN_IN_OUTBOX_PATH && Array.isArray(tasks) && tasks.length === 0) throw new Error("lost completion write");
              tx.set(path, value);
            },
          };
          return body(wrapped);
        }),
      };
      await drainSignInOutbox({ ...h.deps, db: failing });
      expect(h.resend.messages()).toHaveLength(1);
      const issued = await base.get<StudioEmailCodeRecord>(codePath(LISTED));
      if (issued === null) throw new Error("issued code record missing");
      h.clock.advance(60_001);
      await drainSignInOutbox(h.deps);
      expect(h.resend.requests()).toHaveLength(2);
      expect(h.resend.messages()).toHaveLength(1);
      expect(await base.get(codePath(LISTED))).toEqual(issued);
      expect((await verifyCode(h, LISTED, latestCode(h))).status).toBe(200);
    } finally { await h.close(); }
  });
});
