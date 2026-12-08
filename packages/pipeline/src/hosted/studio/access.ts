import { normalizedEmailSchema, opaqueAccountIdSchema, productionIdSchema } from "../../../../core/src/studio/common.ts";
import { invitationSchema, type StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
import { validateStudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { hostedProductionPath, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { requiresStrictAdmission } from "./admission-reader.ts";
import { studioOwnerAdmissionFrom, type StudioOwnerAdmissionStamp } from "./person-admission-state.ts";
import { studioPolicyPath, type StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isImportedState } from "./imported-kind.ts";
import { isStudioState } from "./kind.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import type { StudioViewer } from "./stage-view.ts";

export type { StudioViewer } from "./stage-view.ts";

export interface StudioAccess {
  readonly address: StudioAddress;
  readonly person: StudioPerson;
  readonly viewer: StudioViewer;
  readonly ownerEmail: string;
  /** The mode observed at resolution is carried into every later transactional recheck. */
  readonly ownerAdmissionRequired?: true;
  /** The authorization observed in the same snapshot as the access decision. */
  readonly authorization:
    | { readonly kind: "owner"; readonly email: string; readonly ownerStamp?: StudioOwnerAdmissionStamp }
    | { readonly kind: "member"; readonly email: string; readonly invitationId: string; readonly policyVersion: number };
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
  return isStudioState(production.state) || isImportedState(production.state);
}

/** The account record's address and whether it holds a proof marker, or null when it is missing or malformed. */
async function accountOf(reader: Pick<StateTransaction, "get">, accountId: string): Promise<{ readonly email: string; readonly proof: boolean } | null> {
  const record = await reader.get<{ readonly format?: unknown; readonly email?: unknown; readonly proof?: unknown }>(`studioAccounts/${accountId}`);
  return record?.format === "studio-account-v1" && normalizedEmailSchema.safeParse(record.email).success
    ? { email: record.email as string, proof: record.proof !== undefined } : null;
}

/** Resolve an index entry against the invitation, withdrawal and current policy in the same snapshot. */
async function memberAccess(reader: Pick<StateTransaction, "get">, person: StudioPerson, email: string,
  entry: StudioMemberEntry): Promise<StudioAccess | null> {
  const address = { accountId: entry.ownerAccountId, productionId: entry.productionId };
  const production = await reader.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  // An imported production is read by its owner alone: the scoped member readers project a studio-v1 production, so a member
  // of an import would meet a refusal at every read. Until member reads of an import are built, a grant on one opens nothing.
  if (production === null || production.id !== address.productionId || !isStudioState(production.state)) return null;
  if (await isStudioProductionArchived(reader, address)) return null;
  const state = production.state;
  if (state === null || typeof state !== "object" || Array.isArray(state)
    || !Number.isSafeInteger(state.policyVersion) || (state.policyVersion as number) < 1) return null;
  const [rawPolicy, rawInvitation, withdrawal, ownerEmail] = await Promise.all([
    reader.get<unknown>(studioPolicyPath(address.accountId, address.productionId, state.policyVersion as number)),
    reader.get<unknown>(studioInvitationPath(address, entry.invitationId)),
    reader.get<unknown>(studioInvitationWithdrawalPath(address, entry.invitationId)),
    accountOf(reader, address.accountId).then((account) => account?.email ?? null),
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
  return grant === undefined ? null : {
    address, person, viewer: { kind: "member", role: entry.role }, ownerEmail,
    authorization: { kind: "member", email, invitationId: entry.invitationId, policyVersion: state.policyVersion as number },
  };
}

/** Resolve access using the caller's snapshot or write transaction. */
export async function studioAccessFrom(reader: Pick<StateTransaction, "get">,
  session: { readonly accountId: string; readonly email: string; readonly ownerAdmissionRequired?: true }, productionId: string): Promise<StudioAccess> {
  if (!opaqueAccountIdSchema.safeParse(session.accountId).success || !normalizedEmailSchema.safeParse(session.email).success
    || !productionIdSchema.safeParse(productionId).success) throw new StudioAccessRefused();
  const person: StudioPerson = { kind: "person", accountId: session.accountId };
  const account = await accountOf(reader, session.accountId);
  if (account?.email !== session.email) throw new StudioAccessRefused();
  const strict = session.ownerAdmissionRequired === true || requiresStrictAdmission(reader);
  const ownAddress = { accountId: session.accountId, productionId };
  const own = await reader.get<Production>(hostedProductionPath(session.accountId, productionId));
  if (studioOrImported(own, productionId)) {
    const ownerStamp = strict && !account.proof ? await studioOwnerAdmissionFrom(reader, session) : null;
    if (!strict || account.proof || ownerStamp !== null) {
      if (await isStudioProductionArchived(reader, ownAddress)) throw new StudioAccessRefused();
      return { address: ownAddress, person, viewer: { kind: "owner" }, ownerEmail: session.email,
        ...(strict ? { ownerAdmissionRequired: true as const } : {}),
        authorization: { kind: "owner", email: session.email, ...(ownerStamp === null ? {} : { ownerStamp }) } };
    }
  }
  // A proof account resolves only its own productions, never a member invitation.
  if (account.proof) throw new StudioAccessRefused();
  const entries = studioMemberEntries(await reader.get<unknown>(studioMemberIndexPath(session.accountId)))
    .filter((entry) => entry.productionId === productionId);
  const matches: StudioAccess[] = [];
  for (const entry of entries) {
    const access = await memberAccess(reader, person, session.email, entry);
    if (access !== null) matches.push(access);
  }
  if (matches.length !== 1) throw new StudioAccessRefused();
  return strict ? { ...matches[0]!, ownerAdmissionRequired: true } : matches[0]!;
}

/** The session is supplied by the authenticated server, not by request data. */
export async function studioAccessOf(db: StateDatabase, session: { readonly accountId: string; readonly email: string },
  productionId: string): Promise<StudioAccess> {
  return db.transaction((tx) => studioAccessFrom(tx, session, productionId));
}

/** Call before every read result or write in its own transaction, not in a preceding transaction. */
export async function assertStudioAccessCurrent(reader: Pick<StateTransaction, "get">, access: StudioAccess): Promise<void> {
  const authorization = access.authorization;
  if (authorization === undefined) throw new StudioAccessRefused();
  const current = await studioAccessFrom(reader, { accountId: access.person.accountId, email: authorization.email,
    ...(access.ownerAdmissionRequired ? { ownerAdmissionRequired: true as const } : {}) }, access.address.productionId);
  if (current.address.accountId !== access.address.accountId || current.ownerEmail !== access.ownerEmail
    || current.viewer.kind !== access.viewer.kind || current.authorization.kind !== authorization.kind) throw new StudioAccessRefused();
  if (authorization.kind === "owner" && current.authorization.kind === "owner" && access.ownerAdmissionRequired) {
    const before = authorization.ownerStamp, after = current.authorization.ownerStamp;
    if ((before === undefined) !== (after === undefined) || (before !== undefined && after !== undefined
      && (before.ownerTerm !== after.ownerTerm || before.admissionGeneration !== after.admissionGeneration))) throw new StudioAccessRefused();
  }
  if (authorization.kind === "member") {
    if (current.authorization.kind !== "member" || access.viewer.kind !== "member" || current.viewer.kind !== "member"
      || current.viewer.role !== access.viewer.role || current.authorization.invitationId !== authorization.invitationId
      || current.authorization.policyVersion !== authorization.policyVersion) throw new StudioAccessRefused();
  }
}

/** Lists only productions whose invitation and current membership still authorize the account. */
export async function studioMemberProductions(db: StateDatabase, accountId: string): Promise<readonly { readonly ownerAccountId: string; readonly productionId: string }[]> {
  if (!opaqueAccountIdSchema.safeParse(accountId).success) return [];
  return db.transaction(async (tx) => {
    const account = await accountOf(tx, accountId);
    if (account === null || account.proof) return [];
    const entries = studioMemberEntries(await tx.get<unknown>(studioMemberIndexPath(accountId)));
    const person: StudioPerson = { kind: "person", accountId };
    const result: { ownerAccountId: string; productionId: string }[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      const key = JSON.stringify([entry.ownerAccountId, entry.productionId]);
      if (seen.has(key) || await memberAccess(tx, person, account.email, entry) === null) continue;
      seen.add(key);
      result.push({ ownerAccountId: entry.ownerAccountId, productionId: entry.productionId });
    }
    return result;
  });
}
