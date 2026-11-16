import { describe, expect, test } from "bun:test";
import type { StudioInvitedRole } from "../../../core/src/studio/invitation.ts";
import { validateStudioPolicySnapshot } from "../../../core/src/studio/policy.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { planStudioInvitation, planStudioInvitationWithdrawal, listStudioInvitations, studioInvitationAdmits,
  studioInvitationIndexPath, type PlanStudioInvitationInput, type StudioInvitationRefusalCode } from "../../src/hosted/studio/invitations.ts";
import { studioInvitationPath, studioInvitationWithdrawalPath } from "../../src/hosted/studio/access.ts";
import { studioStarterPolicy } from "../../src/hosted/studio/starter.ts";

const OWNER = { kind: "person", accountId: "acct_owner" } as const;
const ADDRESS = { accountId: OWNER.accountId, productionId: "studio-invitation-test" };
const OWNER_EMAIL = "owner@example.com";
const TIME = "2026-11-16T10:00:00.000Z";
const LATER = "2026-11-16T11:00:00.000Z";

function input(role: StudioInvitedRole = "approver"): PlanStudioInvitationInput {
  return { address: ADDRESS, owner: OWNER, ownerEmail: OWNER_EMAIL, email: " Member@Example.com ", role,
    accountId: "acct_member", policy: studioStarterPolicy(ADDRESS.productionId, OWNER, TIME), invitations: [], createdAt: TIME };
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
