import { normalizedEmailSchema, opaqueAccountIdSchema, productionIdSchema } from "../../../../core/src/studio/common.ts";
import { invitationSchema, type StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
import { validateStudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { studioPolicyPath, type StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isStudioState } from "./kind.ts";
import type { StudioViewer } from "./stage-view.ts";

export type { StudioViewer } from "./stage-view.ts";

export interface StudioAccess {
  readonly address: StudioAddress;
  readonly person: StudioPerson;
  readonly viewer: StudioViewer;
  readonly ownerEmail: string;
}

export class StudioAccessRefused extends Error {
  constructor(readonly code: "not_found" = "not_found") {
    super("studio production not found");
    this.name = "StudioAccessRefused";
  }
}

export interface StudioMemberEntry {
  readonly ownerAccountId: string;
  readonly productionId: string;
  readonly invitationId: string;
  readonly role: StudioInvitedRole;
}

export interface StudioMemberIndex {
  readonly format: "studio-member-v1";
  readonly productions: readonly StudioMemberEntry[];
}

export function studioMemberIndexPath(accountId: string): string {
  if (!opaqueAccountIdSchema.safeParse(accountId).success) throw new StudioAccessRefused();
  return `studioMembers/${accountId}`;
}

export function studioInvitationPath(address: StudioAddress, invitationId: string): string {
  if (!/^inv_[A-Za-z0-9_-]{1,128}$/.test(invitationId)) throw new StudioAccessRefused();
  return `${hostedProductionPath(address.accountId, address.productionId)}/invitations/${invitationId}`;
}

export function studioInvitationWithdrawalPath(address: StudioAddress, invitationId: string): string {
  return `${studioInvitationPath(address, invitationId)}/withdrawal/current`;
}

function isRole(role: unknown): role is StudioInvitedRole {
  return role === "approver" || role === "screener" || role === "delegate";
}

/** An index is a discovery aid, not authority. Malformed or oversized indexes grant nothing. */
export function studioMemberEntries(value: unknown): readonly StudioMemberEntry[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const record = value as Record<string, unknown>;
  if (record.format !== "studio-member-v1" || !Array.isArray(record.productions) || record.productions.length > 200) return [];
  const result: StudioMemberEntry[] = [];
  for (const item of record.productions) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return [];
    const row = item as Record<string, unknown>;
    if (!opaqueAccountIdSchema.safeParse(row.ownerAccountId).success || !productionIdSchema.safeParse(row.productionId).success
      || typeof row.invitationId !== "string" || !/^inv_[A-Za-z0-9_-]{1,128}$/.test(row.invitationId) || !isRole(row.role)) return [];
    result.push({ ownerAccountId: row.ownerAccountId as string, productionId: row.productionId as string, invitationId: row.invitationId, role: row.role });
  }
  return result;
}

function studioOrImported(production: Production | null, productionId: string): production is Production {
  if (production === null || production.id !== productionId) return false;
  if (isStudioState(production.state)) return true;
  const state = production.state;
  return state !== null && typeof state === "object" && !Array.isArray(state)
    && state.hostedAdmission === "imported-v1" && state.stateFormat === "imported-state-v1";
}

async function accountEmail(reader: Pick<StateTransaction, "get">, accountId: string): Promise<string | null> {
  const record = await reader.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${accountId}`);
  return record?.format === "studio-account-v1" && normalizedEmailSchema.safeParse(record.email).success
    ? record.email as string : null;
}

/** Resolve an index entry against the invitation, withdrawal and current policy in the same snapshot. */
async function memberAccess(reader: Pick<StateTransaction, "get">, person: StudioPerson, email: string,
  entry: StudioMemberEntry): Promise<StudioAccess | null> {
  const address = { accountId: entry.ownerAccountId, productionId: entry.productionId };
  const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!studioOrImported(production, address.productionId)) return null;
  const state = production.state;
  if (state === null || typeof state !== "object" || Array.isArray(state)
    || !Number.isSafeInteger(state.policyVersion) || (state.policyVersion as number) < 1) return null;
  const [rawPolicy, rawInvitation, withdrawal, ownerEmail] = await Promise.all([
    reader.get<unknown>(studioPolicyPath(address.accountId, address.productionId, state.policyVersion as number)),
    reader.get<unknown>(studioInvitationPath(address, entry.invitationId)),
    reader.get<unknown>(studioInvitationWithdrawalPath(address, entry.invitationId)),
    accountEmail(reader, address.accountId),
  ]);
  if (withdrawal !== null || ownerEmail === null) return null;
  const policy = validateStudioPolicySnapshot(rawPolicy);
  const invitation = invitationSchema.safeParse(rawInvitation);
  if (!policy.valid || !invitation.success || policy.value.productionId !== address.productionId
    || policy.value.version !== state.policyVersion || invitation.data.id !== entry.invitationId
    || invitation.data.productionId !== address.productionId || invitation.data.accountId !== person.accountId
    || invitation.data.email !== email || invitation.data.role !== entry.role
    || invitation.data.invitedBy.accountId !== address.accountId) return null;
  const grant = policy.value.memberships.find((membership) => membership.scope === "production"
    && membership.scopeId === address.productionId && membership.principal.kind === "person"
    && membership.principal.accountId === person.accountId && membership.role === entry.role
    && membership.revokedAt === undefined && membership.grantedAt === invitation.data.createdAt
    && membership.grantedBy.kind === "person" && membership.grantedBy.accountId === address.accountId);
  return grant === undefined ? null : { address, person, viewer: { kind: "member", role: entry.role }, ownerEmail };
}

/** The session is supplied by the authenticated server, not by request data. */
export async function studioAccessOf(db: StateDatabase, session: { readonly accountId: string; readonly email: string },
  productionId: string): Promise<StudioAccess> {
  if (!opaqueAccountIdSchema.safeParse(session.accountId).success || !normalizedEmailSchema.safeParse(session.email).success
    || !productionIdSchema.safeParse(productionId).success) throw new StudioAccessRefused();
  return db.transaction(async (tx) => {
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    if (await accountEmail(tx, session.accountId) !== session.email) throw new StudioAccessRefused();
    const ownAddress = { accountId: session.accountId, productionId };
    const own = await tx.get<Production>(hostedProductionPath(session.accountId, productionId));
    if (studioOrImported(own, productionId)) return { address: ownAddress, person, viewer: { kind: "owner" }, ownerEmail: session.email };
    const entries = studioMemberEntries(await tx.get<unknown>(studioMemberIndexPath(session.accountId)))
      .filter((entry) => entry.productionId === productionId);
    const matches: StudioAccess[] = [];
    for (const entry of entries) {
      const access = await memberAccess(tx, person, session.email, entry);
      if (access !== null) matches.push(access);
    }
    if (matches.length !== 1) throw new StudioAccessRefused();
    return matches[0]!;
  });
}

/** Lists only productions whose invitation and current membership still authorize the account. */
export async function studioMemberProductions(db: StateDatabase, accountId: string): Promise<readonly { readonly ownerAccountId: string; readonly productionId: string }[]> {
  if (!opaqueAccountIdSchema.safeParse(accountId).success) return [];
  return db.transaction(async (tx) => {
    const email = await accountEmail(tx, accountId);
    if (email === null) return [];
    const entries = studioMemberEntries(await tx.get<unknown>(studioMemberIndexPath(accountId)));
    const person: StudioPerson = { kind: "person", accountId };
    const result: { ownerAccountId: string; productionId: string }[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.ownerAccountId, entry.productionId]);
      if (seen.has(key) || await memberAccess(tx, person, email, entry) === null) continue;
      seen.add(key);
      result.push({ ownerAccountId: entry.ownerAccountId, productionId: entry.productionId });
    }
    return result;
  });
}
