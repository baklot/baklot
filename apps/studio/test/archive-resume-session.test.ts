import { expect, test } from "bun:test";
import { productionBudgetPath } from "../../../packages/pipeline/src/hosted/budget-state.ts";
import { hostedProductionPath, type Production } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { prepareStudioCompileOnlyJournals, studioActJournalPath } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioInviteeIndexPath } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../../packages/pipeline/src/hosted/studio/production-index.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeHoldPath } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../../packages/pipeline/src/hosted/studio/title.ts";
import { ArchiveResumeObserver, type Barrier } from "../proof/archive-resume-observer.ts";
import { accountPath, mintAccountId, writeIdentity, type StudioAccountRecord } from "../server/identity.ts";
import { openSession, sessionCookieName } from "../server/session.ts";
import { jsonOf, LISTED, OTHER_LISTED, send, signIn, startChangeStack } from "./integration-change-support.ts";

const PRODUCTION_ID = "resume-session-control";
const TITLE = "Private production title";
const HOLD_ID = "a4c94f44-49eb-4ff5-910b-8fcbdf0cb1ae";
const MEMBER_EMAIL = "resume-member@example.test";

type Scenario = "preview" | "snapshot refusal" | "preparation refusal" | "standing changed";

/** The held state after Restore, with a real compile continuation and no external services. */
async function seedHeld(db: ArchiveResumeObserver, accountId: string, now: number): Promise<void> {
  const address = { accountId, productionId: PRODUCTION_ID };
  const at = new Date(now).toISOString();
  await db.transaction(async (tx) => {
    tx.create(hostedProductionPath(accountId, PRODUCTION_ID), {
      id: PRODUCTION_ID, revision: 1, status: "active", state: { format: "test" }, updatedAtMs: now,
    } satisfies Production);
    tx.create(studioIndexPath(accountId), {
      format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: PRODUCTION_ID, createdAt: at }],
    });
    tx.create(studioTitlePath(accountId, PRODUCTION_ID), { format: STUDIO_TITLE_FORMAT, title: TITLE });
    tx.create(productionBudgetPath(accountId, PRODUCTION_ID), {
      limitMicros: 1_000_000, spentMicros: 100_000, reservedMicros: 0, breached: false, revision: 1,
    });
    tx.create(studioResumeHoldPath(address), {
      format: STUDIO_RESUME_HOLD_FORMAT, holdId: HOLD_ID, archivedAt: at,
      archivedBy: { kind: "person", accountId }, source: { kind: "archive_act", id: "archive-session-control" }, state: "held",
    });
  });
  await db.transaction(async (tx) => {
    const prepared = await prepareStudioCompileOnlyJournals(tx, [address], studioDigest({ fixture: "private waiting work" }), now);
    prepared.write();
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
        expect(jsonOf(await send(stack, "GET", "/auth/session", { cookie: memberCookie }))).toMatchObject({ standing: "member" });
        const authMark = db.mark();
        const authSnapshot = db.snapshot();
        const forged = `${path}?accountId=${encodeURIComponent(session.accountId)}&standing=owner`;
        for (const cookie of [memberCookie, stranger.cookie]) {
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
