import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { initialStudioOwnerRoster, nextStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { drainSignInOutbox, SIGN_IN_DISPATCH_PATH, SIGN_IN_OUTBOX_PATH } from "../server/sign-in-outbox.ts";
import { enableSignInDispatch, jsonOf, latestCode, LISTED, requestCode, startHarness, verifyCode } from "./sign-in-harness.ts";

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
      await h.deps.db.transaction(async (tx) => { tx.set(SIGN_IN_DISPATCH_PATH, { format: "studio-sign-in-dispatch-v1", databaseUid: UID, accepting: false, maxIdleMs: 120_000 }); });
      expect((await requestCode(h, LISTED)).status).toBe(503);
      await enableSignInDispatch(h);
      expect((await requestCode(h, LISTED)).status).toBe(202);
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
      h.clock.advance(60_001);
      await drainSignInOutbox(h.deps);
      expect(h.resend.requests()).toHaveLength(2);
      expect(h.resend.messages()).toHaveLength(1);
      expect((await verifyCode(h, LISTED, latestCode(h))).status).toBe(200);
    } finally { await h.close(); }
  });
});
