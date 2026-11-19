import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { StudioInvitedRole } from "../../../core/src/studio/invitation.ts";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath, ProductionRepository, type StateDatabase, type StateTransaction } from "../../src/hosted/production-state.ts";
import { inviteToStudioProduction, withdrawStudioInvitation, planStudioInvitation, planStudioInvitationWithdrawal, listStudioInvitations, studioInvitationAdmits, studioInvitationAdmitsFrom,
  studioInvitationIndexPath, studioInviteeIndexPath, type PlanStudioInvitationInput, type StudioInvitationRefusalCode } from "../../src/hosted/studio/invitations.ts";
import { studioAccessOf, studioInvitationPath, studioInvitationWithdrawalPath, studioMemberIndexPath } from "../../src/hosted/studio/access.ts";
import { studioPolicyPath } from "../../src/hosted/studio/contract.ts";
import { STUDIO_ARCHIVED_FORMAT, studioArchivedPath } from "../../src/hosted/studio/production-listing.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";

const OWNER = { kind: "person", accountId: "acct_owner" } as const;
const ADDRESS = { accountId: OWNER.accountId, productionId: "studio-invitation-test" };
const OWNER_EMAIL = "owner@example.com";
const TIME = "2026-11-16T10:00:00.000Z";
const LATER = "2026-11-16T11:00:00.000Z";

function input(role: StudioInvitedRole = "approver"): PlanStudioInvitationInput {
  return { address: ADDRESS, owner: OWNER, ownerEmail: OWNER_EMAIL, email: " Member@Example.com ", role,
    accountId: "acct_member", invitationId: "inv_fixture", policy: studioStarterPolicy(ADDRESS.productionId, OWNER, TIME), invitations: [], createdAt: TIME };
}

function refusal(work: () => unknown, code: StudioInvitationRefusalCode): void {
  try { work(); } catch (error) { expect(error).toMatchObject({ code }); return; }
  throw new Error(`expected refusal ${code}`);
}

describe("studio invitation planning", () => {
  test("normalizes an email and binds each grantable role to the minted account", () => {
    for (const role of ["approver", "screener", "delegate"] as const) {
      const start = input(role);
      const plan = planStudioInvitation(start);
      expect(planStudioInvitation(start)).toEqual(plan);
      expect(plan.invitation.email).toBe("member@example.com");
      expect(plan.invitation.id.startsWith("inv_")).toBe(true);
      expect(plan.invitation.accountId).toBe("acct_member");
      expect(plan.invitation.role).toBe(role);
      expect(plan.memberships[1]).toEqual({ schemaVersion: 1, scope: "production", scopeId: ADDRESS.productionId,
        principal: { kind: "person", accountId: "acct_member" }, role, grantedBy: OWNER, grantedAt: TIME });
      expect(validateStudioPolicySnapshot({ ...start.policy, memberships: plan.memberships }).valid).toBe(true);
    }
  });

  test("refuses invalid emails, the owner's address, invalid roles and a non-owner", () => {
    const start = input();
    refusal(() => planStudioInvitation({ ...start, email: "missing-at" }), "invalid_email");
    refusal(() => planStudioInvitation({ ...start, email: " OWNER@EXAMPLE.COM " }), "own_address");
    refusal(() => planStudioInvitation({ ...start, accountId: OWNER.accountId }), "own_address");
    refusal(() => planStudioInvitation({ ...start, role: "owner" as StudioInvitedRole }), "invalid_role");
    refusal(() => planStudioInvitation({ ...start, owner: { kind: "person", accountId: "acct_stranger" } }), "not_found");
    refusal(() => planStudioInvitation({ ...start, address: { ...ADDRESS, productionId: "someone-else" } }), "not_found");
    expect(start.policy.memberships).toHaveLength(1);
  });

  test("refuses duplicate membership and the screener/approver conflict", () => {
    const first = planStudioInvitation(input("approver"));
    const next = { ...input(), policy: { ...input().policy, memberships: first.memberships } };
    refusal(() => planStudioInvitation(next), "already_member");
    refusal(() => planStudioInvitation({ ...next, role: "screener" }), "screener_conflict");
    const screen = planStudioInvitation(input("screener"));
    refusal(() => planStudioInvitation({ ...input("approver"), policy: { ...input().policy, memberships: screen.memberships } }), "screener_conflict");
  });

  test("the active and historical invitation bounds fail before a plan is made", () => {
    const start = input();
    const invitation = planStudioInvitation(start).invitation;
    refusal(() => planStudioInvitation({ ...start, invitations: Array.from({ length: 20 }, () => ({ ...invitation, withdrawn: false })) }), "too_many_invitations");
    refusal(() => planStudioInvitation({ ...start, invitations: Array.from({ length: 100 }, () => ({ ...invitation, withdrawn: true })) }), "too_many_invitations");
    expect(planStudioInvitation({ ...start, invitations: Array.from({ length: 20 }, () => ({ ...invitation, withdrawn: true })) }).invitation.email).toBe("member@example.com");
  });

  test("withdrawal revokes precisely the grant issued with that invitation, never a later grant", () => {
    const start = input();
    const plan = planStudioInvitation(start);
    const policy = { ...start.policy, memberships: plan.memberships };
    const invitation = { ...plan.invitation, withdrawn: false };
    const result = planStudioInvitationWithdrawal({ address: ADDRESS, by: OWNER, ownerEmail: OWNER_EMAIL, policy, invitation, at: LATER });
    expect(result.memberships[0]).toEqual(policy.memberships[0]);
    expect(result.memberships[1]?.revokedAt).toBe(LATER);
    expect(result.withdrawal).toEqual({ by: OWNER, at: LATER });
    refusal(() => planStudioInvitationWithdrawal({ address: ADDRESS, by: OWNER, ownerEmail: OWNER_EMAIL, policy,
      invitation: { ...invitation, withdrawn: true }, at: LATER }), "not_found");
    refusal(() => planStudioInvitationWithdrawal({ address: ADDRESS, by: { kind: "person", accountId: "acct_stranger" }, ownerEmail: OWNER_EMAIL,
      policy, invitation, at: LATER }), "not_found");
    const replacement = { ...policy, memberships: policy.memberships.map((grant) => grant.scope === "production" ? { ...grant, grantedAt: LATER } : grant) };
    refusal(() => planStudioInvitationWithdrawal({ address: ADDRESS, by: OWNER, ownerEmail: OWNER_EMAIL, policy: replacement, invitation, at: LATER }), "not_found");
  });

  test("the bounded list reports withdrawal and an unknown address is not admitted", async () => {
    const db = new MemoryStateDatabase();
    const invitation = planStudioInvitation(input()).invitation;
    await db.transaction(async (tx) => {
      tx.create(studioInvitationIndexPath(ADDRESS), { ids: [invitation.id] });
      tx.create(studioInvitationPath(ADDRESS, invitation.id), invitation);
    });
    expect(await listStudioInvitations(db, ADDRESS)).toEqual([{ ...invitation, withdrawn: false }]);
    expect(await studioInvitationAdmits(db, "unknown@example.com")).toBe(false);
    await db.transaction(async (tx) => { tx.create(studioInvitationWithdrawalPath(ADDRESS, invitation.id), { by: OWNER, at: LATER }); });
    expect(await listStudioInvitations(db, ADDRESS)).toEqual([{ ...invitation, withdrawn: true }]);
  });
});

async function writerWorld() {
  const db = new MemoryStateDatabase();
  await db.transaction(async (tx) => {
    tx.create(`studioAccounts/${OWNER.accountId}`, { format: "studio-account-v1", email: OWNER_EMAIL });
    tx.create(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId), {
      id: ADDRESS.productionId, revision: 0, status: "active", updatedAtMs: Date.parse(TIME),
      state: { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1", policyVersion: 1 },
    });
    tx.create(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 1), studioStarterPolicy(ADDRESS.productionId, OWNER, TIME));
  });
  return db;
}

async function mint(db: StateDatabase, email: string, accountId = "acct_member"): Promise<string> {
  const path = `studioIdentities/${createHash("sha256").update(email).digest("hex")}`;
  return db.transaction(async (tx) => {
    const existing = await tx.get<{ readonly accountId: string }>(path);
    if (existing !== null) return existing.accountId;
    tx.create(path, { format: "studio-identity-v1", email, accountId, createdAt: Date.parse(TIME) });
    tx.create(`studioAccounts/${accountId}`, { format: "studio-account-v1", email, createdAt: Date.parse(TIME) });
    return accountId;
  });
}

const writer = (db: StateDatabase, at = TIME) => ({ db, clock: () => Date.parse(at) });

describe("transactional studio invitations", () => {
  test("an archive between invitation preflight and commit prevents the grant", async () => {
    const db = await writerWorld();
    const before = await db.get(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId));
    await expect(inviteToStudioProduction(writer(db), ADDRESS, {
      owner: OWNER, email: "member@example.com", role: "approver",
      mintAccount: async (email) => {
        const accountId = await mint(db, email);
        await db.transaction(async (tx) => {
          tx.set(studioArchivedPath(ADDRESS.accountId), { format: STUDIO_ARCHIVED_FORMAT, productions: [{
            productionId: ADDRESS.productionId, archivedAt: TIME, archivedBy: OWNER,
          }] });
        });
        return accountId;
      },
    })).rejects.toMatchObject({ code: "not_found" });
    expect(await db.get(hostedProductionPath(ADDRESS.accountId, ADDRESS.productionId))).toEqual(before);
    expect(await db.get(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 2))).toBeNull();
    expect(await db.get(studioInvitationIndexPath(ADDRESS))).toBeNull();
    expect(await db.get(studioMemberIndexPath("acct_member"))).toBeNull();
  });
  test("the grant, invitation and three indexes commit together and withdrawal revokes access immediately", async () => {
    const db = await writerWorld();
    const invitation = await inviteToStudioProduction(writer(db), ADDRESS, {
      owner: OWNER, email: " Member@Example.com ", role: "approver", mintAccount: (email) => mint(db, email),
    });
    const policy = await db.get<{ readonly version: number; readonly memberships: readonly { readonly role: string; readonly revokedAt?: string }[] }>(
      studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 2));
    expect(policy?.memberships.map((grant) => grant.role)).toEqual(["owner", "approver"]);
    expect(await db.get(studioInvitationPath(ADDRESS, invitation.id))).toEqual(invitation);
    expect(await db.get(studioInvitationIndexPath(ADDRESS))).toEqual({ ids: [invitation.id] });
    expect(await db.get(studioInviteeIndexPath(invitation.email))).toEqual({ format: "studio-invitee-v1",
      entries: [{ ownerAccountId: OWNER.accountId, productionId: ADDRESS.productionId, invitationId: invitation.id }] });
    expect(await db.get(studioMemberIndexPath(invitation.accountId))).toEqual({ format: "studio-member-v1",
      productions: [{ ownerAccountId: OWNER.accountId, productionId: ADDRESS.productionId, invitationId: invitation.id, role: "approver" }] });
    expect((await studioAccessOf(db, { accountId: invitation.accountId, email: invitation.email }, ADDRESS.productionId)).viewer.kind).toBe("member");
    expect(await studioInvitationAdmits(db, invitation.email)).toBe(true);
    await withdrawStudioInvitation(writer(db, LATER), ADDRESS, { by: OWNER, invitationId: invitation.id });
    expect(await db.get(studioInvitationWithdrawalPath(ADDRESS, invitation.id))).toEqual({ by: OWNER, at: LATER });
    const revoked = await db.get<{ readonly memberships: readonly { readonly role: string; readonly revokedAt?: string }[] }>(
      studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 3));
    expect(revoked?.memberships.find((grant) => grant.role === "approver")?.revokedAt).toBe(LATER);
    expect(await listStudioInvitations(db, ADDRESS)).toEqual([{ ...invitation, withdrawn: true }]);
    expect(await studioInvitationAdmits(db, invitation.email)).toBe(false);
    await expect(studioAccessOf(db, { accountId: invitation.accountId, email: invitation.email }, ADDRESS.productionId))
      .rejects.toMatchObject({ code: "not_found", message: "studio production not found" });
  });

  test("a code issued before withdrawal cannot create a session after withdrawal", async () => {
    const db = await writerWorld();
    const invitation = await inviteToStudioProduction(writer(db), ADDRESS,
      { owner: OWNER, email: "member@example.com", role: "approver", mintAccount: (email) => mint(db, email) });
    expect(await db.transaction((tx) => studioInvitationAdmitsFrom(tx, invitation.email, invitation.accountId))).toBe(true);
    expect(await db.transaction((tx) => studioInvitationAdmitsFrom(tx, invitation.email, "acct_different"))).toBe(false);
    expect(await db.transaction((tx) => studioInvitationAdmitsFrom(tx, invitation.email, ""))).toBe(false);
    const issued = await db.transaction(async (tx) => {
      if (!await studioInvitationAdmitsFrom(tx, invitation.email)) return false;
      tx.create("testCodes/issued", { email: invitation.email });
      return true;
    });
    expect(issued).toBe(true);
    await withdrawStudioInvitation(writer(db, LATER), ADDRESS, { by: OWNER, invitationId: invitation.id });
    const verified = await db.transaction(async (tx) => {
      const code = await tx.get<{ email: string }>("testCodes/issued");
      if (code === null || !await studioInvitationAdmitsFrom(tx, code.email, invitation.accountId)) return false;
      tx.create("testSessions/member", { email: code.email });
      return true;
    });
    expect(verified).toBe(false);
    expect(await db.get("testSessions/member")).toBeNull();
    expect(await studioInvitationAdmits(db, invitation.email)).toBe(false);
  });

  test("owner, email, role, own address and invitation limits are refused before minting", async () => {
    const db = await writerWorld();
    let mints = 0;
    const noMint = async () => { mints++; return "acct_member"; };
    const invoke = (owner: { readonly kind: "person"; readonly accountId: string }, email: string, role: StudioInvitedRole) =>
      inviteToStudioProduction(writer(db), ADDRESS, { owner, email, role, mintAccount: noMint });
    await expect(invoke(OWNER, "bad", "approver")).rejects.toMatchObject({ code: "invalid_email" });
    await expect(invoke(OWNER, OWNER_EMAIL, "approver")).rejects.toMatchObject({ code: "own_address" });
    await expect(invoke(OWNER, "member@example.com", "owner" as StudioInvitedRole)).rejects.toMatchObject({ code: "invalid_role" });
    await expect(invoke({ kind: "person", accountId: "acct_stranger" }, "member@example.com", "approver"))
      .rejects.toMatchObject({ code: "not_found" });
    const sample = planStudioInvitation(input()).invitation;
    await db.transaction(async (tx) => {
      const ids = Array.from({ length: 20 }, (_, index) => `inv_limit_${index}`);
      tx.create(studioInvitationIndexPath(ADDRESS), { ids });
      for (const [index, id] of ids.entries()) tx.create(studioInvitationPath(ADDRESS, id),
        { ...sample, id, email: `person${index}@example.com`, accountId: `acct_person_${index}` });
    });
    await expect(invoke(OWNER, "new@example.com", "delegate")).rejects.toMatchObject({ code: "too_many_invitations" });
    expect(mints).toBe(0);
  });

  test("running work refuses the membership change as policy_busy without a partial invitation", async () => {
    const db = await writerWorld();
    const clock = () => Date.parse(TIME);
    const repo = new ProductionRepository(db, OWNER.accountId, { maxClockSkewMs: 1000, clock });
    const enqueued = await repo.enqueue({ productionId: ADDRESS.productionId, expectedRevision: 0, nextStatus: "active",
      nextState: { hostedAdmission: "studio-v1", stateFormat: "studio-state-v1", policyVersion: 1 },
      action: { id: "membership-running", kind: "gate", paid: false, payload: {} } });
    const lease = await repo.claim(ADDRESS.productionId, enqueued.action.id, enqueued.production.revision, "runner", "claim", 60_000);
    expect(lease).not.toBeNull();
    await expect(inviteToStudioProduction(writer(db), ADDRESS, {
      owner: OWNER, email: "member@example.com", role: "approver", mintAccount: (email) => mint(db, email),
    })).rejects.toMatchObject({ code: "policy_busy" });
    expect(await db.get(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 2))).toBeNull();
    expect(await db.get(studioInvitationIndexPath(ADDRESS))).toBeNull();
  });

  test("two concurrent invitations for one address create one grant and one invitation", async () => {
    const db = await writerWorld();
    const both = Promise.withResolvers<void>();
    let waiting = 0;
    const concurrentMint = async (email: string) => {
      if (++waiting === 2) both.resolve();
      await both.promise;
      return mint(db, email);
    };
    const make = () => inviteToStudioProduction(writer(db), ADDRESS,
      { owner: OWNER, email: "member@example.com", role: "approver", mintAccount: concurrentMint });
    const results = await Promise.allSettled([make(), make()]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(await listStudioInvitations(db, ADDRESS)).toHaveLength(1);
    const policy = await db.get<{ readonly memberships: readonly { readonly role: string }[] }>(
      studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 2));
    expect(policy?.memberships.filter((grant) => grant.role === "approver")).toHaveLength(1);
    expect((await db.get<{ readonly productions: readonly unknown[] }>(studioMemberIndexPath("acct_member")))?.productions).toHaveLength(1);
  });

  test("an invitation started before another invitation and its withdrawal cannot restore access", async () => {
    const db = await writerWorld();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const pending = inviteToStudioProduction(writer(db), ADDRESS, { owner: OWNER, email: "member@example.com", role: "approver",
      mintAccount: async (email) => { entered.resolve(); await release.promise; return mint(db, email); } });
    await entered.promise;
    const invitation = await inviteToStudioProduction(writer(db), ADDRESS,
      { owner: OWNER, email: "member@example.com", role: "approver", mintAccount: (email) => mint(db, email) });
    await withdrawStudioInvitation(writer(db, LATER), ADDRESS, { by: OWNER, invitationId: invitation.id });
    release.resolve();
    await expect(pending).rejects.toMatchObject({ code: "policy_busy" });
    expect(await listStudioInvitations(db, ADDRESS)).toEqual([{ ...invitation, withdrawn: true }]);
    expect(await studioInvitationAdmits(db, "member@example.com")).toBe(false);
    await expect(studioAccessOf(db, { accountId: "acct_member", email: "member@example.com" }, ADDRESS.productionId))
      .rejects.toMatchObject({ code: "not_found" });
  });

  test("a write failure rolls the membership and every invitation index back together", async () => {
    const db = await writerWorld();
    await mint(db, "member@example.com");
    let invitationPath: string | null = null;
    const failing: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: tx.get.bind(tx), create: <V>(path: string, value: V) => {
          if (path.includes("/invitations/")) invitationPath = path;
          tx.create(path, value);
        },
        set: <V>(path: string, value: V) => {
          if (path === studioMemberIndexPath("acct_member")) throw new Error("injected member index failure");
          tx.set(path, value);
        },
        delete: () => { throw new Error("unexpected delete"); },
      } as StateTransaction & { delete(path: string): void })),
    };
    await expect(inviteToStudioProduction(writer(failing), ADDRESS, {
      owner: OWNER, email: "member@example.com", role: "delegate", mintAccount: (email) => mint(db, email),
    })).rejects.toThrow("injected member index failure");
    expect(await db.get(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 2))).toBeNull();
    expect(await db.get(studioInvitationIndexPath(ADDRESS))).toBeNull();
    expect(await db.get(studioInviteeIndexPath("member@example.com"))).toBeNull();
    expect(await db.get(studioMemberIndexPath("acct_member"))).toBeNull();
    expect(invitationPath).not.toBeNull();
    if (invitationPath === null) throw new Error("invitation was not staged");
    expect(await db.get(invitationPath)).toBeNull();
  });

  test("a failed withdrawal commits neither its marker nor a revoked policy", async () => {
    const db = await writerWorld();
    const invitation = await inviteToStudioProduction(writer(db), ADDRESS,
      { owner: OWNER, email: "member@example.com", role: "approver", mintAccount: (email) => mint(db, email) });
    const failing: StateDatabase = {
      get: db.get.bind(db), listActions: db.listActions.bind(db),
      transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => db.transaction((tx) => body({
        get: tx.get.bind(tx), set: tx.set.bind(tx),
        create: <V>(path: string, value: V) => {
          if (path === studioInvitationWithdrawalPath(ADDRESS, invitation.id)) throw new Error("injected withdrawal failure");
          tx.create(path, value);
        },
        delete: () => { throw new Error("unexpected delete"); },
      } as StateTransaction & { delete(path: string): void })),
    };
    await expect(withdrawStudioInvitation(writer(failing, LATER), ADDRESS, { by: OWNER, invitationId: invitation.id }))
      .rejects.toThrow("injected withdrawal failure");
    expect(await db.get(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 3))).toBeNull();
    expect(await db.get(studioInvitationWithdrawalPath(ADDRESS, invitation.id))).toBeNull();
    expect((await studioAccessOf(db, { accountId: "acct_member", email: "member@example.com" }, ADDRESS.productionId)).viewer.kind).toBe("member");
  });

  test("a limit reached after preflight is enforced in the committing transaction", async () => {
    const db = await writerWorld();
    const sample = planStudioInvitation(input()).invitation;
    const initial = Array.from({ length: 19 }, (_, index) => `inv_initial_${index}`);
    await db.transaction(async (tx) => {
      tx.create(studioInvitationIndexPath(ADDRESS), { ids: initial });
      for (const [index, id] of initial.entries()) tx.create(studioInvitationPath(ADDRESS, id),
        { ...sample, id, email: `person${index}@example.com`, accountId: `acct_person_${index}` });
    });
    let injected = false;
    const interleaved: StateDatabase = {
      get: db.get.bind(db), transaction: db.transaction.bind(db),
      listActions: async (account, production) => {
        const actions = await db.listActions(account, production);
        if (!injected) {
          injected = true;
          await db.transaction(async (tx) => {
            const index = await tx.get<{ readonly ids: readonly string[] }>(studioInvitationIndexPath(ADDRESS));
            if (index === null) throw new Error("missing index");
            tx.create(studioInvitationPath(ADDRESS, "inv_other"), { ...sample, id: "inv_other", email: "other@example.com", accountId: "acct_other" });
            tx.set(studioInvitationIndexPath(ADDRESS), { ids: [...index.ids, "inv_other"] });
          });
        }
        return actions;
      },
    };
    await expect(inviteToStudioProduction(writer(interleaved), ADDRESS, {
      owner: OWNER, email: "member@example.com", role: "approver", mintAccount: (email) => mint(db, email),
    })).rejects.toMatchObject({ code: "too_many_invitations" });
    expect(await listStudioInvitations(db, ADDRESS)).toHaveLength(20);
    expect(await db.get(studioPolicyPath(ADDRESS.accountId, ADDRESS.productionId, 2))).toBeNull();
    expect(await db.get(studioMemberIndexPath("acct_member"))).toBeNull();
  });
});
