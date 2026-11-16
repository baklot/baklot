import { createHash, randomBytes } from "node:crypto";
import { normalizedEmailSchema, opaqueAccountIdSchema, productionIdSchema } from "../../../../core/src/studio/common.ts";
import { invitationSchema, type StudioInvitation, type StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { hostedProductionPath, type StateDatabase } from "../production-state.ts";
import { StudioAccessRefused, studioAccessOf, studioInvitationPath, studioInvitationWithdrawalPath } from "./access.ts";
import type { StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";

export type { StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
export type StudioInvitationRefusalCode = "not_found" | "invalid_email" | "own_address" | "invalid_role"
  | "too_many_invitations" | "already_member" | "screener_conflict" | "policy_busy";

export class StudioInvitationRefused extends Error {
  constructor(readonly code: StudioInvitationRefusalCode) {
    super(code === "not_found" ? "studio production not found" : code);
    this.name = "StudioInvitationRefused";
  }
}

export interface StudioInvitationIndex {
  readonly ids: readonly string[];
}

export interface StudioInviteeEntry {
  readonly ownerAccountId: string;
  readonly productionId: string;
  readonly invitationId: string;
}

export interface StudioInviteeIndex {
  readonly format: "studio-invitee-v1";
  readonly entries: readonly StudioInviteeEntry[];
}

export type StudioListedInvitation = StudioInvitation & { readonly withdrawn: boolean };

export function studioInvitationIndexPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/invitationIndex/current`;
}

export function studioInviteeIndexPath(email: string): string {
  const normalized = email.trim().toLowerCase();
  if (!normalizedEmailSchema.safeParse(normalized).success) throw new StudioInvitationRefused("invalid_email");
  return `studioInvitees/${createHash("sha256").update(normalized, "utf8").digest("hex")}`;
}

function invitationIds(value: unknown): readonly string[] {
  if (value === null) return [];
  if (typeof value !== "object" || Array.isArray(value) || !("ids" in value) || !Array.isArray(value.ids)
    || value.ids.length > 100 || value.ids.some((id: unknown) => typeof id !== "string" || !/^inv_[A-Za-z0-9_-]{1,128}$/.test(id))
    || new Set(value.ids).size !== value.ids.length) throw new StudioInvitationRefused("not_found");
  return value.ids;
}

function inviteeEntries(value: unknown): readonly StudioInviteeEntry[] {
  if (value === null || typeof value !== "object" || Array.isArray(value) || !("format" in value)
    || value.format !== "studio-invitee-v1" || !("entries" in value) || !Array.isArray(value.entries)
    || value.entries.length > 100) return [];
  const entries: StudioInviteeEntry[] = [];
  for (const raw of value.entries) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
    const row = raw as Record<string, unknown>;
    const owner = opaqueAccountIdSchema.safeParse(row.ownerAccountId);
    const production = productionIdSchema.safeParse(row.productionId);
    if (!owner.success || !production.success || typeof row.invitationId !== "string"
      || !/^inv_[A-Za-z0-9_-]{1,128}$/.test(row.invitationId)) return [];
    entries.push({ ownerAccountId: owner.data, productionId: production.data, invitationId: row.invitationId });
  }
  return entries;
}

/** The caller must supply the policy and owner account read from storage, not request fields. */
function requireOwner(address: StudioAddress, owner: StudioPerson, ownerEmail: string, policy: StudioPolicySnapshot): void {
  const checked = validateStudioPolicySnapshot(policy);
  if (!checked.valid || checked.value.productionId !== address.productionId || owner.kind !== "person"
    || owner.accountId !== address.accountId || !normalizedEmailSchema.safeParse(ownerEmail).success
    || !checked.value.memberships.some((grant) => grant.scope === "account" && grant.scopeId === address.accountId
      && grant.role === "owner" && grant.revokedAt === undefined && grant.principal.kind === "person"
      && grant.principal.accountId === owner.accountId)) throw new StudioInvitationRefused("not_found");
}

export interface PlanStudioInvitationInput {
  readonly address: StudioAddress;
  readonly owner: StudioPerson;
  readonly ownerEmail: string;
  readonly email: string;
  readonly role: StudioInvitedRole;
  readonly accountId: string;
  readonly policy: StudioPolicySnapshot;
  readonly invitations: readonly StudioListedInvitation[];
  readonly createdAt: string;
}

export interface StudioInvitationPlan {
  readonly invitation: StudioInvitation;
  readonly memberships: StudioPolicySnapshot["memberships"];
}

/** Prepares validated records only. The caller commits them with the membership change in one transaction. */
export function planStudioInvitation(input: PlanStudioInvitationInput): StudioInvitationPlan {
  const { address, owner, ownerEmail, policy } = input;
  requireOwner(address, owner, ownerEmail, policy);
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!normalizedEmailSchema.safeParse(email).success) throw new StudioInvitationRefused("invalid_email");
  if (email === ownerEmail || input.accountId === owner.accountId) throw new StudioInvitationRefused("own_address");
  if (input.role !== "approver" && input.role !== "screener" && input.role !== "delegate") throw new StudioInvitationRefused("invalid_role");
  if (!opaqueAccountIdSchema.safeParse(input.accountId).success) throw new StudioInvitationRefused("not_found");
  if (input.invitations.length >= 100 || input.invitations.filter((invitation) => !invitation.withdrawn).length >= 20) {
    throw new StudioInvitationRefused("too_many_invitations");
  }
  const active = policy.memberships.filter((grant) => grant.scope === "production" && grant.scopeId === address.productionId
    && grant.revokedAt === undefined && grant.principal.kind === "person" && grant.principal.accountId === input.accountId);
  if (active.some((grant) => (grant.role === "screener" && input.role === "approver")
    || (grant.role === "approver" && input.role === "screener"))) throw new StudioInvitationRefused("screener_conflict");
  if (active.length > 0) throw new StudioInvitationRefused("already_member");
  const candidate = invitationSchema.safeParse({
    schemaVersion: 1, id: `inv_${randomBytes(18).toString("base64url")}`, productionId: address.productionId,
    email, role: input.role, accountId: input.accountId, invitedBy: owner, createdAt: input.createdAt,
  });
  if (!candidate.success) throw new StudioInvitationRefused("not_found");
  const grant: StudioPolicySnapshot["memberships"][number] = {
    schemaVersion: 1, scope: "production", scopeId: address.productionId,
    principal: { kind: "person", accountId: input.accountId }, role: input.role,
    grantedBy: owner, grantedAt: input.createdAt,
  };
  return { invitation: candidate.data, memberships: [...policy.memberships, grant] };
}

export interface PlanStudioWithdrawalInput {
  readonly address: StudioAddress;
  readonly by: StudioPerson;
  readonly ownerEmail: string;
  readonly policy: StudioPolicySnapshot;
  readonly invitation: StudioListedInvitation;
  readonly at: string;
}

/** Selects the grant made by this invitation, never a later replacement grant. */
export function planStudioInvitationWithdrawal(input: PlanStudioWithdrawalInput): {
  readonly memberships: StudioPolicySnapshot["memberships"];
  readonly withdrawal: { readonly by: StudioPerson; readonly at: string };
} {
  const { address, by, policy, invitation } = input;
  requireOwner(address, by, input.ownerEmail, policy);
  if (!invitationSchema.safeParse({
    schemaVersion: invitation.schemaVersion, id: invitation.id, productionId: invitation.productionId,
    email: invitation.email, role: invitation.role, accountId: invitation.accountId,
    invitedBy: invitation.invitedBy, createdAt: invitation.createdAt,
  }).success || invitation.withdrawn || invitation.productionId !== address.productionId
    || invitation.invitedBy.accountId !== address.accountId) throw new StudioInvitationRefused("not_found");
  const index = policy.memberships.findIndex((grant) => grant.scope === "production" && grant.scopeId === address.productionId
    && grant.principal.kind === "person" && grant.principal.accountId === invitation.accountId
    && grant.role === invitation.role && grant.revokedAt === undefined && grant.grantedAt === invitation.createdAt
    && grant.grantedBy.kind === "person" && grant.grantedBy.accountId === invitation.invitedBy.accountId);
  if (index < 0) throw new StudioInvitationRefused("not_found");
  const memberships = policy.memberships.map((grant, position) => position === index ? { ...grant, revokedAt: input.at } : grant);
  if (!validateStudioPolicySnapshot({ ...policy, memberships }).valid) throw new StudioInvitationRefused("not_found");
  return { memberships, withdrawal: { by, at: input.at } };
}

/** Reads the bounded production index and every withdrawal in one snapshot. */
export async function listStudioInvitations(db: StateDatabase, address: StudioAddress): Promise<readonly StudioListedInvitation[]> {
  return db.transaction(async (tx) => {
    const ids = invitationIds(await tx.get<unknown>(studioInvitationIndexPath(address)));
    const records: StudioListedInvitation[] = [];
    for (const id of ids) {
      const [raw, withdrawal] = await Promise.all([
        tx.get<unknown>(studioInvitationPath(address, id)), tx.get<unknown>(studioInvitationWithdrawalPath(address, id)),
      ]);
      const parsed = invitationSchema.safeParse(raw);
      if (!parsed.success || parsed.data.id !== id || parsed.data.productionId !== address.productionId
        || parsed.data.invitedBy.accountId !== address.accountId) throw new StudioInvitationRefused("not_found");
      records.push({ ...parsed.data, withdrawn: withdrawal !== null });
    }
    return records;
  });
}

/** A stale invitee index never admits sign-in: the invitation and current membership are rechecked. */
export async function studioInvitationAdmits(db: StateDatabase, email: string): Promise<boolean> {
  if (typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  if (!normalizedEmailSchema.safeParse(normalized).success) return false;
  const entries = inviteeEntries(await db.get<unknown>(studioInviteeIndexPath(normalized)));
  for (const entry of entries) {
    const address = { accountId: entry.ownerAccountId, productionId: entry.productionId };
    const invitation = invitationSchema.safeParse(await db.get<unknown>(studioInvitationPath(address, entry.invitationId)));
    if (!invitation.success || invitation.data.email !== normalized) continue;
    try {
      const access = await studioAccessOf(db, { accountId: invitation.data.accountId, email: normalized }, entry.productionId);
      if (access.viewer.kind === "member" && access.address.accountId === entry.ownerAccountId) return true;
    } catch (error) {
      if (!(error instanceof StudioAccessRefused)) throw error;
    }
  }
  return false;
}
