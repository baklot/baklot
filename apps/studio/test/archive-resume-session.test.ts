import { expect, test } from "bun:test";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedProductionPath, type StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { studioChangeSendReadinessPath } from "../../../packages/pipeline/src/hosted/studio/change-send-index.ts";
import { ensureStudioIndexEntry, ensureStudioTitle } from "../../../packages/pipeline/src/hosted/studio/commission.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { STUDIO_RESUME_HOLD_FORMAT, readStudioResumeAct, readStudioResumeHold, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { seedStudioStarter } from "../../../packages/pipeline/src/hosted/studio/starter.ts";
import { TEST_READINESS } from "../proof/archive-readiness-fixture.ts";
import { ArchiveResumeObserver, type Barrier } from "../proof/archive-resume-observer.ts";
import { accountPath, mintAccountId, writeIdentity, type StudioAccountRecord } from "../server/identity.ts";
import { openSession, sessionCookieName, sessionPath, sessionTokenOf, type StudioSessionRecord } from "../server/session.ts";
import { jsonOf, LISTED, OTHER_LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";

const PRODUCTION_ID = "resume-session-control";
const TITLE = "Private production title";
const HOLD_ID = "a4c94f44-49eb-4ff5-910b-8fcbdf0cb1ae";
const MEMBER_EMAIL = "resume-member@example.test";

/** Pause only after the owner-fenced Resume snapshot has finished, before the handler responds. */
class ResumeResponseObserver extends ArchiveResumeObserver {
  private snapshotBarrier: { session: string; hold: string; reached: () => void; wait: Promise<void> } | undefined;
  private responseBarrier: { session: string; hold: string; reached: () => void; wait: Promise<void> } | undefined;

  pauseAfterResumeSnapshot(session: string, hold: string): Barrier {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.snapshotBarrier = { session, hold, reached: reached.resolve, wait: released.promise };
    return { reached: reached.promise, release: released.resolve };
  }

  pauseAfterResponseFence(session: string, hold: string): Barrier {
    const reached = Promise.withResolvers<void>();
    const released = Promise.withResolvers<void>();
    this.responseBarrier = { session, hold, reached: reached.resolve, wait: released.promise };
    return { reached: reached.promise, release: released.resolve };
  }

  override async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const reads = new Set<string>();
    const result = await super.transaction((tx) => body({
      get: <V>(path: string) => { reads.add(path); return tx.get<V>(path); },
      create: (path, value) => tx.create(path, value),
      set: (path, value) => tx.set(path, value),
      delete: (path) => tx.delete(path),
    }));
    const barrier = this.snapshotBarrier;
    if (barrier && reads.has(barrier.session) && reads.has(barrier.hold)) {
      this.snapshotBarrier = undefined;
      barrier.reached();
      await barrier.wait;
    }
    const response = this.responseBarrier;
    if (response && reads.has(response.session) && !reads.has(response.hold)) {
      this.responseBarrier = undefined;
      response.reached();
      await response.wait;
    }
    return result;
  }
}

type Scenario = "preview" | "snapshot refusal" | "preparation refusal" | "standing changed";

/** A restored hold on a seeded production whose plan has not yet been compiled. */
async function seedHeld(db: ArchiveResumeObserver, accountId: string, now: number): Promise<void> {
  const address = { accountId, productionId: PRODUCTION_ID };
  const at = new Date(now).toISOString();
  await seedStudioStarter(db, address, { kind: "person", accountId }, { clock: () => now });
  await ensureStudioTitle(db, address, TITLE);
  await ensureStudioIndexEntry(db, accountId, PRODUCTION_ID, at);
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(accountId, PRODUCTION_ID), {
      limitMicros: 1_000_000, spentMicros: 100_000, reservedMicros: 0, breached: false, revision: 1,
    });
    tx.create(studioResumeHoldPath(address), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId: HOLD_ID, archivedAt: at,
      archivedBy: { kind: "person", accountId }, source: { kind: "archive_act", id: "archive-session-control" }, state: "held",
    });
  });
}

async function seedActive(db: ArchiveResumeObserver, accountId: string, now: number): Promise<void> {
  const address = { accountId, productionId: PRODUCTION_ID };
  await seedStudioStarter(db, address, { kind: "person", accountId }, { clock: () => now });
  await ensureStudioTitle(db, address, TITLE);
  await ensureStudioIndexEntry(db, accountId, PRODUCTION_ID, new Date(now).toISOString());
  await db.transaction(async (tx) => {
    tx.set(productionBudgetPath(accountId, PRODUCTION_ID), {
      limitMicros: 1_000_000, spentMicros: 100_000, reservedMicros: 0, breached: false, revision: 1,
    });
    tx.set(studioChangeSendReadinessPath(address), TEST_READINESS);
  });
}

for (const scenario of ["preview", "snapshot refusal", "preparation refusal", "standing changed"] as const satisfies readonly Scenario[]) {
  test(`Resume ${scenario} rechecks the owner after initial browser authorization`, async () => {
    const db = new ArchiveResumeObserver();
    const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
    let barrier: Barrier | undefined;
    try {
      const session = await signIn(stack, LISTED);
      const address = { accountId: session.accountId, productionId: PRODUCTION_ID };
      const path = `/api/studio/productions/${PRODUCTION_ID}/resume`;
      await seedHeld(db, session.accountId, stack.deps.clock.now());
      if (scenario === "snapshot refusal") {
        await db.transaction(async (tx) => tx.delete(studioResumeHoldPath(address)));
      } else if (scenario === "preparation refusal") {
        await db.transaction(async (tx) => tx.set(studioActJournalPath(address), { format: "invalid-local-journal" }));
      }

      const beforeRead = db.snapshot();
      const readMark = db.mark();
      const current = await send(stack, "GET", path, { cookie: session.cookie });
      expect(current.headers["cache-control"]).toBe("no-store");
      if (scenario === "snapshot refusal" || scenario === "preparation refusal") {
        expect(current.status).toBe(409);
        expect(jsonOf(current)).toMatchObject({
          error: scenario === "snapshot refusal" ? "not_paused" : "unresolved_work",
          links: [{ text: "Open the production", path: `/studio/${PRODUCTION_ID}` }],
        });
      } else {
        expect(current.status).toBe(200);
        expect(jsonOf(current)).toMatchObject({
          productionId: PRODUCTION_ID, title: TITLE, holdId: HOLD_ID,
          budget: { spentMicros: 100_000, reservedMicros: 0, remainingMicros: 900_000 },
          amounts: { spent: "$0.10", reserved: "$0.00", remaining: "$0.90" },
          items: expect.arrayContaining([expect.objectContaining({
            kind: "continuation", label: "Update the production plan", cost: "no_studio_charge",
          })]),
          refusal: null,
        });
      }
      expect(db.writesSince(readMark)).toEqual([]);
      expect(db.snapshot()).toBe(beforeRead);

      if (scenario === "preview") {
        const stranger = await signIn(stack, OTHER_LISTED);
        const memberId = mintAccountId();
        const memberToken = await db.transaction(async (tx) => {
          writeIdentity(tx, MEMBER_EMAIL, memberId, stack.deps.clock.now());
          tx.create(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [] });
          return openSession(tx, { accountId: memberId, email: MEMBER_EMAIL, origin: "email_code", now: stack.deps.clock.now(), fresh: false });
        });
        const memberCookie = `${sessionCookieName(stack.deps.config)}=${memberToken}`;
        // S-01: an invitee index with no live invitation admits no one, so this member holds no session at all.
        expect((await send(stack, "GET", "/auth/session", { cookie: memberCookie })).status).toBe(401);
        const authMark = db.mark();
        const authSnapshot = db.snapshot();
        const forged = `${path}?accountId=${encodeURIComponent(session.accountId)}&standing=owner`;
        const forgedMember = await send(stack, "GET", forged, { cookie: memberCookie });
        expect(forgedMember.status).toBe(401);
        expect(jsonOf(forgedMember)).toEqual({ error: "unauthenticated" });
        for (const cookie of [stranger.cookie]) {
          const reply = await send(stack, "GET", forged, { cookie });
          expect(reply.status).toBe(404);
          expect(jsonOf(reply)).toEqual({ error: "not_found" });
        }
        const anonymous = await send(stack, "GET", path);
        expect(anonymous.status).toBe(401);
        expect(jsonOf(anonymous)).toEqual({ error: "unauthenticated" });
        const bearer = await send(stack, "GET", path, { cookie: session.cookie, authorization: "Bearer fake" });
        expect(bearer.status).toBe(401);
        expect(jsonOf(bearer)).toEqual({ error: "bearer_refused" });
        const body = { holdId: HOLD_ID, previewDigest: `sha256:${"a".repeat(64)}` };
        const csrf = await send(stack, "POST", path, { ...session, csrf: "wrong", json: body });
        expect(csrf.status).toBe(403);
        expect(jsonOf(csrf)).toEqual({ error: "csrf_refused" });
        const origin = await send(stack, "POST", path, { ...session, origin: "https://elsewhere.example", json: body });
        expect(origin.status).toBe(403);
        expect(jsonOf(origin)).toEqual({ error: "origin_refused" });
        const postBearer = await send(stack, "POST", path, { ...session, authorization: "Bearer fake", json: body });
        expect(postBearer.status).toBe(401);
        expect(jsonOf(postBearer)).toEqual({ error: "bearer_refused" });
        expect(db.writesSince(authMark)).toEqual([]);
        expect(db.snapshot()).toBe(authSnapshot);
      }

      barrier = db.pauseAfterRead((key) => key === hostedProductionPath(session.accountId, PRODUCTION_ID));
      const pending = send(stack, "GET", path, { cookie: session.cookie });
      void pending.catch(() => undefined);
      await Promise.race([
        barrier.reached,
        pending.then((reply) => { throw new Error(`preview returned ${reply.status} before its production read`); }),
      ]);
      if (scenario === "standing changed") {
        const account = await db.get<StudioAccountRecord>(accountPath(session.accountId));
        if (account === null) throw new Error("owner account missing");
        await db.transaction(async (tx) => {
          tx.set(accountPath(session.accountId), { ...account, email: MEMBER_EMAIL });
          tx.set(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [] });
        });
      } else {
        const signedOut = await send(stack, "POST", "/auth/sign-out", session);
        expect(signedOut.status).toBe(200);
        expect(jsonOf(signedOut)).toEqual({ status: "signed_out" });
        const revoked = await send(stack, "GET", "/auth/session", { cookie: session.cookie });
        expect(revoked.status).toBe(401);
      }
      const beforeRelease = db.snapshot();
      const writeMark = db.mark();
      const vendorCount = stack.vendor.served();
      barrier.release();
      barrier = undefined;
      const reply = await pending;
      expect(reply.status).toBe(404);
      expect(jsonOf(reply)).toEqual({ error: "not_found" });
      expect(reply.headers["cache-control"]).toBe("no-store");
      expect(db.writesSince(writeMark)).toEqual([]);
      expect(db.snapshot()).toBe(beforeRelease);
      expect(stack.vendor.served()).toBe(vendorCount);
    } finally {
      barrier?.release();
      await stack.close();
    }
  }, 300_000);
}

for (const change of ["sign-out", "standing changed", "owner email changed"] as const) {
  test(`Resume returns no preview when ${change} follows the owner-fenced snapshot`, async () => {
    const db = new ResumeResponseObserver();
    const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
    let barrier: Barrier | undefined;
    try {
      const session = await signIn(stack, LISTED);
      const address = { accountId: session.accountId, productionId: PRODUCTION_ID };
      await seedHeld(db, session.accountId, stack.deps.clock.now());
      const token = sessionTokenOf({ cookie: session.cookie }, sessionCookieName(stack.deps.config));
      if (!token) throw new Error("session token missing");
      barrier = db.pauseAfterResumeSnapshot(sessionPath(token), studioResumeHoldPath(address));
      const pending = send(stack, "GET", `/api/studio/productions/${PRODUCTION_ID}/resume`, { cookie: session.cookie });
      void pending.catch(() => undefined);
      await Promise.race([
        barrier.reached,
        pending.then((reply) => { throw new Error(`preview returned ${reply.status} before the snapshot barrier`); }),
      ]);
      if (change === "sign-out") {
        expect((await send(stack, "POST", "/auth/sign-out", session)).status).toBe(200);
      } else {
        const account = await db.get<StudioAccountRecord>(accountPath(session.accountId));
        if (!account) throw new Error("owner account missing");
        await db.transaction(async (tx) => {
          tx.set(accountPath(session.accountId), { ...account, email: change === "owner email changed" ? OTHER_LISTED : MEMBER_EMAIL });
          if (change === "standing changed") tx.set(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [] });
        });
      }
      const beforeRelease = db.snapshot(), mark = db.mark(), vendorCount = stack.vendor.served();
      barrier.release();
      barrier = undefined;
      const reply = await pending;
      expect(reply.status).toBe(401);
      expect(jsonOf(reply)).toEqual({ error: "unauthenticated" });
      expect(reply.headers["cache-control"]).toBe("no-store");
      expect(db.writesSince(mark)).toEqual([]);
      expect(db.snapshot()).toBe(beforeRelease);
      expect(stack.vendor.served()).toBe(vendorCount);
    } finally {
      barrier?.release();
      await stack.close();
    }
  }, 300_000);
}

test("Resume returns no preview when the session expires during the response fence", async () => {
  const db = new ResumeResponseObserver();
  const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
  let barrier: Barrier | undefined;
  try {
    const session = await signIn(stack, LISTED);
    const address = { accountId: session.accountId, productionId: PRODUCTION_ID };
    await seedHeld(db, session.accountId, stack.deps.clock.now());
    const token = sessionTokenOf({ cookie: session.cookie }, sessionCookieName(stack.deps.config));
    if (!token) throw new Error("session token missing");
    const record = await db.get<StudioSessionRecord>(sessionPath(token));
    if (!record) throw new Error("session record missing");
    barrier = db.pauseAfterResponseFence(sessionPath(token), studioResumeHoldPath(address));
    const pending = send(stack, "GET", `/api/studio/productions/${PRODUCTION_ID}/resume`, { cookie: session.cookie });
    void pending.catch(() => undefined);
    await Promise.race([
      barrier.reached,
      pending.then((reply) => { throw new Error(`preview returned ${reply.status} before the response fence`); }),
    ]);
    stack.deps.clock.now = () => record.expiresAt;
    const beforeRelease = db.snapshot(), mark = db.mark(), vendorCount = stack.vendor.served();
    barrier.release();
    barrier = undefined;
    const reply = await pending;
    expect(reply.status).toBe(401);
    expect(jsonOf(reply)).toEqual({ error: "unauthenticated" });
    expect(reply.headers["cache-control"]).toBe("no-store");
    expect(db.writesSince(mark)).toEqual([]);
    expect(db.snapshot()).toBe(beforeRelease);
    expect(stack.vendor.served()).toBe(vendorCount);
  } finally {
    barrier?.release();
    await stack.close();
  }
}, 300_000);

for (const act of ["pause", "archive", "restore"] as const) {
  for (const change of ["sign-out", "standing changed"] as const) {
    test(`${act} refuses when ${change} follows the initial owner check`, async () => {
      const db = new ArchiveResumeObserver();
      const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED], testOnlySimulatedHoldWriterCutover: async () => true });
      let barrier: Barrier | undefined;
      try {
        const session = await signIn(stack, LISTED);
        const address = { accountId: session.accountId, productionId: PRODUCTION_ID };
        const root = `/api/studio/productions/${PRODUCTION_ID}`;
        await seedActive(db, session.accountId, stack.deps.clock.now());
        if (act === "restore") {
          const archived = await send(stack, "POST", `${root}/archive`, { ...session, json: {} });
          expect(archived.status).toBe(200);
        }
        const beforeHold = await readStudioResumeHold(db, address);
        barrier = db.pauseAfterRead((path) => path === (act === "restore"
          ? accountPath(session.accountId) : hostedProductionPath(session.accountId, PRODUCTION_ID)));
        const pending = send(stack, "POST", `${root}/${act}`, { ...session, json: {} });
        void pending.catch(() => undefined);
        await Promise.race([
          barrier.reached,
          pending.then((reply) => { throw new Error(`${act} returned ${reply.status} before the barrier`); }),
        ]);
        if (change === "standing changed") {
          const account = await db.get<StudioAccountRecord>(accountPath(session.accountId));
          if (account === null) throw new Error("owner account missing");
          await db.transaction(async (tx) => {
            tx.set(accountPath(session.accountId), { ...account, email: MEMBER_EMAIL });
            tx.set(studioInviteeIndexPath(MEMBER_EMAIL), { format: "studio-invitee-v1", entries: [] });
          });
        } else {
          const signedOut = await send(stack, "POST", "/auth/sign-out", session);
          expect(signedOut.status).toBe(200);
        }
        const beforeRelease = db.snapshot();
        const mark = db.mark();
        const vendorCount = stack.vendor.served();
        barrier.release();
        barrier = undefined;
        const reply = await pending;
        expect(reply.status).toBe(404);
        expect(jsonOf(reply)).toEqual({ error: "not_found" });
        expect(db.writesSince(mark)).toEqual([]);
        expect(db.snapshot()).toBe(beforeRelease);
        expect(await readStudioResumeHold(db, address)).toEqual(beforeHold);
        expect(stack.vendor.served()).toBe(vendorCount);
      } finally {
        barrier?.release();
        await stack.close();
      }
    }, 300_000);
  }
}

test("an authorized owner can Pause, Archive and Restore", async () => {
  const db = new ArchiveResumeObserver();
  const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED], testOnlySimulatedHoldWriterCutover: async () => true });
  try {
    const session = await signIn(stack, LISTED);
    await seedActive(db, session.accountId, stack.deps.clock.now());
    const root = `/api/studio/productions/${PRODUCTION_ID}`;
    const paused = await send(stack, "POST", `${root}/pause`, { ...session, json: {} });
    expect(paused.status).toBe(200);
    expect(jsonOf(paused)).toEqual({ productionId: PRODUCTION_ID, paused: true, changed: true });
    for (const act of ["archive", "restore"] as const) {
      const reply = await send(stack, "POST", `${root}/${act}`, { ...session, json: {} });
      expect(reply.status).toBe(200);
      expect(jsonOf(reply)).toEqual({ productionId: PRODUCTION_ID, archived: act === "archive" });
    }
    expect(await readStudioResumeHold(db, { accountId: session.accountId, productionId: PRODUCTION_ID }))
      .toMatchObject({ state: "held", source: { kind: "archive_act" } });
  } finally {
    await stack.close();
  }
}, 300_000);

for (const remainingMicros of [1_234_549, 50]) {
  test(`Resume displays and approves exactly ${remainingMicros} remaining micro-dollars`, async () => {
    const db = new ArchiveResumeObserver();
    const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
    try {
      const session = await signIn(stack, LISTED);
      const address = { accountId: session.accountId, productionId: PRODUCTION_ID };
      await seedHeld(db, session.accountId, stack.deps.clock.now());
      const budgetPath = productionBudgetPath(session.accountId, PRODUCTION_ID);
      const budget = { limitMicros: 100_000 + remainingMicros, spentMicros: 100_000, reservedMicros: 0, breached: false, revision: 2 };
      await db.transaction(async (tx) => tx.set(budgetPath, budget));
      const path = `/api/studio/productions/${PRODUCTION_ID}/resume`;
      const current = await send(stack, "GET", path, { cookie: session.cookie });
      expect(current.status).toBe(200);
      const page = jsonOf(current) as {
        holdId: string; previewDigest: string; budget: { remainingMicros: number };
        amounts: { spent: string; reserved: string; remaining: string }; refusal: unknown;
      };
      expect(page.refusal).toBeNull();
      expect(page.budget.remainingMicros).toBe(remainingMicros);
      expect(page.amounts).toEqual({
        spent: "$0.10", reserved: "$0.00", remaining: remainingMicros === 50 ? "$0.00005" : "$1.234549",
      });
      await db.transaction(async (tx) => tx.set(budgetPath, { ...budget, limitMicros: budget.limitMicros + 1, revision: 3 }));
      const changedSnapshot = db.snapshot();
      const mark = db.mark();
      const stale = await send(stack, "POST", path, {
        ...session, json: { holdId: page.holdId, previewDigest: page.previewDigest },
      });
      expect(stale.status).toBe(409);
      expect(jsonOf(stale)).toMatchObject({ error: "preview_changed" });
      expect(db.writesSince(mark)).toEqual([]);
      expect(db.snapshot()).toBe(changedSnapshot);
      await db.transaction(async (tx) => tx.set(budgetPath, budget));
      const reply = await send(stack, "POST", path, {
        ...session, json: { holdId: page.holdId, previewDigest: page.previewDigest },
      });
      expect(reply.status).toBe(200);
      expect(jsonOf(reply)).toMatchObject({ productionId: PRODUCTION_ID, holdId: page.holdId, changed: true });
      expect(await readStudioResumeAct(db, address, page.holdId)).toMatchObject({
        previewDigest: page.previewDigest, approvedHeadroomMicros: remainingMicros,
      });
    } finally {
      await stack.close();
    }
  }, 300_000);
}

test("Resume displays exact spent and reserved micro-dollars even when work cannot be released", async () => {
  const db = new ArchiveResumeObserver();
  const stack = await startChangeStack({ db, accounts: [LISTED, OTHER_LISTED] });
  try {
    const session = await signIn(stack, LISTED);
    await seedHeld(db, session.accountId, stack.deps.clock.now());
    await db.transaction(async (tx) => tx.set(productionBudgetPath(session.accountId, PRODUCTION_ID), {
      limitMicros: 1_358_055, spentMicros: 123_456, reservedMicros: 50, breached: false, revision: 2,
    }));
    const mark = db.mark();
    const reply = await send(stack, "GET", `/api/studio/productions/${PRODUCTION_ID}/resume`, { cookie: session.cookie });
    expect(reply.status).toBe(200);
    expect(jsonOf(reply)).toMatchObject({
      budget: { spentMicros: 123_456, reservedMicros: 50, remainingMicros: 1_234_549 },
      amounts: { spent: "$0.123456", reserved: "$0.00005", remaining: "$1.234549" },
      refusal: { code: "unresolved_work" },
    });
    expect(db.writesSince(mark)).toEqual([]);
  } finally {
    await stack.close();
  }
}, 300_000);
