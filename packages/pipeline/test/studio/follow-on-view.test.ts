import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { studioActJournalPath, type StudioJournalAct } from "../../src/hosted/studio/act-journal-store.ts";
import { studioAccessOf } from "../../src/hosted/studio/access.ts";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { inviteToStudioProduction, withdrawStudioInvitation } from "../../src/hosted/studio/invitations.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { STUDIO_PRODUCTION_INDEX_FORMAT, studioIndexPath } from "../../src/hosted/studio/production-index.ts";
import { STUDIO_RESUME_HOLD_FORMAT, studioResumeActPath, studioResumeHoldPath, type StudioReviewedResumeAct } from "../../src/hosted/studio/resume-hold.ts";
import { readScopedStudioFrame, readScopedStudioHome } from "../../src/hosted/studio/scope.ts";
import { readStudioHomeView, readStudioProductionFrame, type StudioStageViewOptions } from "../../src/hosted/studio/stage-view.ts";
import { STUDIO_TITLE_FORMAT, studioTitlePath } from "../../src/hosted/studio/title.ts";
import { ADDRESS, CLOCK_MS, OWNER, clock, runtimeOver, startedProduction } from "./fixtures/change-harness.ts";
import { gateReleaseFor } from "./fixtures/synthetic-production.ts";

const HOLD_ID = "11111111-1111-4111-8111-111111111111";
const OWNER_EMAIL = "follow-owner@example.test";
const MEMBER_EMAIL = "follow-member@example.test";
const MEMBER_ID = "acct_follow_member";
const at = new Date(CLOCK_MS).toISOString();
const digest = studioDigest("follow-on review");
const held = { format: STUDIO_RESUME_HOLD_FORMAT, holdId: HOLD_ID, archivedAt: at, archivedBy: OWNER, source: { kind: "legacy_archive_entry" }, state: "held" } as const;
const released = { ...held, state: "released", release: { previewDigest: digest, at, by: OWNER }, wake: "done" } as const;
const options: StudioStageViewOptions = { hasPasskey: false, timeZone: "UTC", reads: { release: gateReleaseFor(ADDRESS.productionId), agentGrants: [] } };
const noOwnerGrants = async () => [];

async function world() {
  const db = await startedProduction();
  await db.transaction(async (tx) => {
    tx.create(`studioAccounts/${ADDRESS.accountId}`, { format: "studio-account-v1", email: OWNER_EMAIL, createdAt: CLOCK_MS });
    tx.create(studioTitlePath(ADDRESS.accountId, ADDRESS.productionId), { format: STUDIO_TITLE_FORMAT, title: "Follow-on film" });
    tx.create(studioIndexPath(ADDRESS.accountId), {
      format: STUDIO_PRODUCTION_INDEX_FORMAT, productions: [{ productionId: ADDRESS.productionId, createdAt: at }],
    });
  });
  return { db, rt: runtimeOver(db, null) };
}

/** A reviewed root and ordinary root are deliverable; one journal root and one completion remain held. */
async function seedRelease(db: StateDatabase): Promise<void> {
  const makeEntry = (act: StudioJournalAct, tokenId: string, origin: { authorizedEpoch?: string; releaseHoldId?: string } = {}) => ({
    key: studioDigest(act), tokenId, act, dueAtMs: CLOCK_MS, failures: 0, ...origin,
  });
  const reviewed = makeEntry({ kind: "version", stageId: "brief", artifactId: "brief", revision: 1 }, "22222222-2222-4222-8222-222222222222");
  const retained = makeEntry({ kind: "work_finished", workId: "held-follow-on" }, "33333333-3333-4333-8333-333333333333", { authorizedEpoch: HOLD_ID, releaseHoldId: HOLD_ID });
  const ordinary = makeEntry({ kind: "version", stageId: "pages", artifactId: "script", revision: 1 }, "44444444-4444-4444-8444-444444444444", { authorizedEpoch: HOLD_ID });
  const release: StudioReviewedResumeAct = {
    format: "studio-resume-act-v2", act: "resume", holdId: HOLD_ID, previewDigest: digest, at, by: OWNER,
    approvedHeadroomMicros: 0, journal: [{ key: reviewed.key, tokenId: reviewed.tokenId }], afterWork: [],
    instrumentGates: [], rendererWaits: [], agentWork: [],
  };
  const action: Action = {
    id: "finished-follow-on", productionId: ADDRESS.productionId, kind: "studio.generate", paid: false, payload: {},
    fingerprint: "follow-on-fingerprint", status: "succeeded", epoch: 0, owner: null, claimId: null,
    expiresAtMs: null, createdAtMs: CLOCK_MS, updatedAtMs: CLOCK_MS, result: null,
  };
  await db.transaction(async (tx) => {
    tx.set(studioResumeHoldPath(ADDRESS), released);
    tx.set(studioResumeActPath(ADDRESS, HOLD_ID), release);
    tx.set(studioActJournalPath(ADDRESS), {
      format: "studio-act-journal-v1", entries: Object.fromEntries([reviewed, retained, ordinary].map((entry) => [entry.key, entry])),
    });
    tx.set(hostedActionPath(ADDRESS.accountId, action.id), action);
    tx.set(`${hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId)}/studioWork/afterWork`, {
      format: "studio-after-work-v3", obligations: {
        [action.id]: {
          tokenId: "55555555-5555-4555-8555-555555555555", dueAtMs: CLOCK_MS, failures: 0,
          fingerprint: action.fingerprint, authorizedEpoch: HOLD_ID, releaseHoldId: HOLD_ID
        },
      },
    });
  });
}

test("owner frame and home count held roots, not reviewed or ordinary work", async () => {
  const { db, rt } = await world();
  expect((await readStudioProductionFrame(rt, ADDRESS, OWNER, options)).followOn).toBe(0);
  expect((await readStudioHomeView(rt, ADDRESS.accountId, OWNER, options)).items[0]?.followOn).toBe(0);
  await seedRelease(db);
  const frame = await readStudioProductionFrame(rt, ADDRESS, OWNER, options);
  const home = await readStudioHomeView(rt, ADDRESS.accountId, OWNER, options);
  expect(frame).toMatchObject({ paused: false, followOn: 2 });
  expect(home.items).toHaveLength(1);
  expect(home.items[0]?.followOn).toBe(2);

  await db.transaction(async (tx) => tx.set(studioResumeHoldPath(ADDRESS), held));
  expect(await readStudioProductionFrame(rt, ADDRESS, OWNER, options)).toMatchObject({ paused: true, followOn: 0 });
  expect((await readStudioHomeView(rt, ADDRESS.accountId, OWNER, options)).items[0]?.followOn).toBe(0);

  await db.transaction(async (tx) => {
    tx.set(studioArchivedPath(ADDRESS.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: [{ productionId: ADDRESS.productionId, archivedAt: at, archivedBy: OWNER }] });
  });
  expect((await readStudioHomeView(rt, ADDRESS.accountId, OWNER, options)).items).toEqual([]);
  expect(await readStudioProductionFrame(rt, ADDRESS, OWNER, options)).toMatchObject({ paused: true, followOn: 0 });

  await db.transaction(async (tx) => {
    tx.delete(studioArchivedPath(ADDRESS.accountId));
    tx.delete(studioResumeHoldPath(ADDRESS));
    tx.set(studioActJournalPath(ADDRESS), { format: "bad-journal" });
  });
  expect(await readStudioProductionFrame(rt, ADDRESS, OWNER, options)).toMatchObject({ paused: false, followOn: 0 });
  expect((await readStudioHomeView(rt, ADDRESS.accountId, OWNER, options)).items[0]?.followOn).toBe(0);
}, 300_000);

for (const target of ["frame", "home"] as const) {
  test(`member ${target} exposes only the count and hides failures after access is revoked`, async () => {
    const { db, rt } = await world();
    const invitation = await inviteToStudioProduction({ db, clock }, ADDRESS, {
      owner: OWNER, email: MEMBER_EMAIL, role: "approver", mintAccount: async (email) => {
        await db.transaction(async (tx) => {
          tx.create(`studioIdentities/${createHash("sha256").update(email).digest("hex")}`, { format: "studio-identity-v1", email, accountId: MEMBER_ID, createdAt: CLOCK_MS });
          tx.create(`studioAccounts/${MEMBER_ID}`, { format: "studio-account-v1", email, createdAt: CLOCK_MS });
        });
        return MEMBER_ID;
      },
    });
    await seedRelease(db);
    const session = { accountId: MEMBER_ID, email: MEMBER_EMAIL, standing: "member" as const };
    const access = await studioAccessOf(db, session, ADDRESS.productionId);
    const frame = await readScopedStudioFrame(rt, access, options, noOwnerGrants);
    expect(frame).toMatchObject({ viewer: { kind: "member", role: "approver" }, paused: false, followOn: 2 });
    expect(frame).not.toHaveProperty("spend");
    const home = await readScopedStudioHome(rt, session, options, noOwnerGrants);
    expect(home.items).toHaveLength(1);
    expect(home.items[0]).toMatchObject({ productionId: ADDRESS.productionId, followOn: 2 });
    expect(home.items[0]).not.toHaveProperty("spend");

    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let armed = true;
    const failing: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
        let countFailed = false;
        try {
          return await db.transaction((tx) => body({
            get: async <V>(path: string): Promise<V | null> => {
              if (armed && path === studioActJournalPath(ADDRESS)) {
                armed = false;
                countFailed = true;
                throw new StateConflict("private follow-on count failure");
              }
              return tx.get<V>(path);
            },
            create: tx.create.bind(tx), set: tx.set.bind(tx), delete: tx.delete.bind(tx),
          }));
        } catch (error) {
          if (countFailed) { entered.resolve(); await release.promise; }
          throw error;
        }
      },
    };
    const pending: Promise<unknown> = target === "frame"
      ? readScopedStudioFrame({ ...rt, db: failing }, access, options, noOwnerGrants)
      : readScopedStudioHome({ ...rt, db: failing }, session, options, noOwnerGrants);
    void pending.catch(() => undefined);
    try {
      await Promise.race([
        entered.promise,
        pending.then(() => { throw new Error(`${target} returned before the count failure`); }),
      ]);
      await withdrawStudioInvitation({ db, clock: () => CLOCK_MS + 1000 }, ADDRESS, { by: OWNER, invitationId: invitation.id });
      release.resolve();
      if (target === "frame") await expect(pending).rejects.toMatchObject({ code: "not_found", message: "studio production not found" });
      else expect(await pending).toMatchObject({ canCreate: false, items: [] });
      await expect(readScopedStudioFrame(rt, access, options, noOwnerGrants)).rejects.toMatchObject({ code: "not_found" });
    } finally {
      release.resolve();
    }
  }, 300_000);
}

test("an invalid owner count is never exposed to a different account", async () => {
  const { db, rt } = await world();
  await seedRelease(db);
  await db.transaction(async (tx) => tx.set(studioActJournalPath(ADDRESS), { format: "bad-journal" }));
  await expect(readStudioProductionFrame(rt, ADDRESS, OWNER, options)).rejects.toThrow("invalid act journal");
  const other = { kind: "person" as const, accountId: "different-account" };
  await expect(readStudioProductionFrame(rt, ADDRESS, other, options)).rejects.toMatchObject({ code: "not_found" });
  await expect(readStudioHomeView(rt, ADDRESS.accountId, other, options)).rejects.toMatchObject({ code: "not_found" });
}, 300_000);
