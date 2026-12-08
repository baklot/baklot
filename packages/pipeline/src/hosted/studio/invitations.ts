import { createHash, randomBytes } from "node:crypto";
import { normalizedEmailSchema, opaqueAccountIdSchema, productionIdSchema } from "../../../../core/src/studio/common.ts";
import { invitationSchema, type StudioInvitation, type StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
import { validateStudioPolicySnapshot, type StudioPolicySnapshot } from "../../../../core/src/studio/policy.ts";
import { hostedProductionPath, StateConflict, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { bufferedTransaction, canonicalStateJson } from "../state-values.ts";
import { requiresStrictAdmission, strictAdmissionDatabase } from "./admission-reader.ts";
import { nextStudioOwnerRoster, nextStudioPersonGeneration, parseStudioOwnerRoster, STUDIO_OWNER_ROSTER_PATH, studioOwnerTermFrom, studioPersonGeneration, studioPersonIdentityPath, type StudioOwnerRoster } from "./person-admission-state.ts";
import {
  StudioAccessRefused, studioAccessFrom, studioInvitationPath, studioInvitationWithdrawalPath,
  studioMemberEntries, studioMemberIndexPath, type StudioMemberEntry
} from "./access.ts";
import { studioPolicyPath, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isImportedState } from "./imported-kind.ts";
import { isStudioState } from "./kind.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { amendStudioMemberships } from "./production.ts";

export type { StudioInvitedRole } from "../../../../core/src/studio/invitation.ts";
export type StudioInvitationRefusalCode = "not_found" | "invalid_email" | "own_address" | "invalid_role"
  | "too_many_invitations" | "already_member" | "screener_conflict" | "policy_busy" | "reserved_address" | "read_only";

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

function checkInvitation(input: {
  readonly address: StudioAddress; readonly owner: StudioPerson; readonly ownerEmail: string;
  readonly email: string; readonly role: StudioInvitedRole; readonly policy: StudioPolicySnapshot;
  readonly invitations: readonly StudioListedInvitation[]; readonly accountId: string | null;
}): string {
  const { address, owner, ownerEmail, policy } = input;
  requireOwner(address, owner, ownerEmail, policy);
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!normalizedEmailSchema.safeParse(email).success) throw new StudioInvitationRefused("invalid_email");
  if (email === ownerEmail || input.accountId === owner.accountId) throw new StudioInvitationRefused("own_address");
  if (input.role !== "approver" && input.role !== "screener" && input.role !== "delegate") throw new StudioInvitationRefused("invalid_role");
  if (input.accountId !== null && !opaqueAccountIdSchema.safeParse(input.accountId).success) throw new StudioInvitationRefused("not_found");
  if (input.invitations.length >= 100 || input.invitations.filter((invitation) => !invitation.withdrawn).length >= 20) {
    throw new StudioInvitationRefused("too_many_invitations");
  }
  const activeRoles = [
    ...input.invitations.filter((invitation) => invitation.email === email && !invitation.withdrawn).map((invitation) => invitation.role),
    ...policy.memberships.filter((grant) => grant.scope === "production" && grant.scopeId === address.productionId
      && grant.revokedAt === undefined && grant.principal.kind === "person" && grant.principal.accountId === input.accountId)
      .map((grant) => grant.role),
  ];
  if (activeRoles.some((role) => (role === "screener" && input.role === "approver")
    || (role === "approver" && input.role === "screener"))) throw new StudioInvitationRefused("screener_conflict");
  if (activeRoles.length > 0) throw new StudioInvitationRefused("already_member");
  return email;
}

export interface PlanStudioInvitationInput {
  readonly address: StudioAddress;
  readonly owner: StudioPerson;
  readonly ownerEmail: string;
  readonly email: string;
  readonly role: StudioInvitedRole;
  readonly accountId: string;
  readonly invitationId: string;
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
  const { address, owner, policy } = input;
  const email = checkInvitation(input);
  const candidate = invitationSchema.safeParse({
    schemaVersion: 1, id: input.invitationId, productionId: address.productionId,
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

type InvitationReader = Pick<StateTransaction, "get">;
type InvitationValues = ReadonlyMap<string, Json | null>;

interface InvitationSnapshot {
  readonly policy: StudioPolicySnapshot;
  readonly ownerEmail: string;
  readonly invitations: readonly StudioListedInvitation[];
  readonly invitees: readonly StudioInviteeEntry[];
  readonly members: readonly StudioMemberEntry[];
  readonly accountId: string | null;
  /** True when the invitee's account holds a proof marker: that identity is reserved for the operator proof and takes no grant (SR1-PROOF-MEMBERSHIP). */
  readonly reserved: boolean;
  /** True for an imported production: its owner reads it alone, so it takes no new grant. Grants it already holds can still be withdrawn. */
  readonly imported: boolean;
  readonly values: InvitationValues;
}

function requiredInvitees(value: Json | null): readonly StudioInviteeEntry[] {
  if (value === null) return [];
  const entries = inviteeEntries(value);
  if (typeof value !== "object" || Array.isArray(value) || value.format !== "studio-invitee-v1" || !Array.isArray(value.entries)
    || entries.length !== value.entries.length) throw new StudioInvitationRefused("not_found");
  return entries;
}

function requiredMembers(value: Json | null): readonly StudioMemberEntry[] {
  if (value === null) return [];
  const entries = studioMemberEntries(value);
  if (typeof value !== "object" || Array.isArray(value) || value.format !== "studio-member-v1" || !Array.isArray(value.productions)
    || entries.length !== value.productions.length) throw new StudioInvitationRefused("not_found");
  return entries;
}

function invitationSnapshot(values: InvitationValues, address: StudioAddress, email: string, accountId: string | null): InvitationSnapshot {
  const production = values.get(hostedProductionPath(address.accountId, address.productionId)) as Production | null | undefined;
  const state = production?.state;
  const imported = isImportedState(state);
  if (production === null || production === undefined || production.id !== address.productionId
    || (!isStudioState(production.state) && !imported) || state === null || typeof state !== "object" || Array.isArray(state)
    || !Number.isSafeInteger(state.policyVersion) || (state.policyVersion as number) < 1) throw new StudioInvitationRefused("not_found");
  const parsedPolicy = validateStudioPolicySnapshot(values.get(studioPolicyPath(address.accountId, address.productionId, state.policyVersion as number)));
  if (!parsedPolicy.valid || parsedPolicy.value.productionId !== address.productionId || parsedPolicy.value.version !== state.policyVersion) {
    throw new StudioInvitationRefused("not_found");
  }
  const owner = values.get(`studioAccounts/${address.accountId}`);
  if (owner === null || owner === undefined || typeof owner !== "object" || Array.isArray(owner)
    || owner.format !== "studio-account-v1" || !normalizedEmailSchema.safeParse(owner.email).success) throw new StudioInvitationRefused("not_found");
  const ids = invitationIds(values.get(studioInvitationIndexPath(address)) ?? null);
  const invitations = ids.map((id): StudioListedInvitation => {
    const parsed = invitationSchema.safeParse(values.get(studioInvitationPath(address, id)));
    const withdrawalPath = studioInvitationWithdrawalPath(address, id);
    if (!values.has(withdrawalPath) || !parsed.success || parsed.data.id !== id || parsed.data.productionId !== address.productionId
      || parsed.data.invitedBy.accountId !== address.accountId) throw new StudioInvitationRefused("not_found");
    return { ...parsed.data, withdrawn: values.get(withdrawalPath) !== null };
  });
  const invitees = requiredInvitees(values.get(studioInviteeIndexPath(email)) ?? null);
  const members = accountId === null ? [] : requiredMembers(values.get(studioMemberIndexPath(accountId)) ?? null);
  const invitee = accountId === null ? null : values.get(`studioAccounts/${accountId}`);
  const reserved = invitee !== null && invitee !== undefined && typeof invitee === "object" && !Array.isArray(invitee) && invitee.proof !== undefined;
  return { policy: parsedPolicy.value, ownerEmail: owner.email as string, invitations, invitees, members, accountId, reserved, imported, values };
}

/** Collect all dynamic paths before the membership primitive enters its write transaction. */
async function readInvitationSnapshot(reader: InvitationReader, address: StudioAddress, email: string,
  resolvedAccountId?: string): Promise<InvitationSnapshot> {
  if (await isStudioProductionArchived(reader, address)) throw new StudioInvitationRefused("not_found");
  const values = new Map<string, Json | null>();
  const get = async (path: string): Promise<Json | null> => {
    const value = await reader.get<Json>(path);
    values.set(path, value);
    return value;
  };
  const production = await get(hostedProductionPath(address.accountId, address.productionId));
  const state = production !== null && typeof production === "object" && !Array.isArray(production) ? production.state : null;
  if (state === null || typeof state !== "object" || Array.isArray(state)
    || !Number.isSafeInteger(state.policyVersion) || (state.policyVersion as number) < 1) throw new StudioInvitationRefused("not_found");
  await get(studioPolicyPath(address.accountId, address.productionId, state.policyVersion as number));
  await get(`studioAccounts/${address.accountId}`);
  const index = await get(studioInvitationIndexPath(address));
  for (const id of invitationIds(index)) {
    await get(studioInvitationPath(address, id));
    await get(studioInvitationWithdrawalPath(address, id));
  }
  await get(studioInviteeIndexPath(email));
  const identity = await get(`studioIdentities/${createHash("sha256").update(email, "utf8").digest("hex")}`);
  let accountId: string | null = null;
  if (identity !== null) {
    if (typeof identity !== "object" || Array.isArray(identity) || identity.format !== "studio-identity-v1"
      || identity.email !== email || !opaqueAccountIdSchema.safeParse(identity.accountId).success) throw new StudioInvitationRefused("not_found");
    accountId = identity.accountId as string;
  }
  if (resolvedAccountId !== undefined && accountId !== resolvedAccountId) throw new StudioInvitationRefused("not_found");
  if (accountId !== null) {
    const account = await get(`studioAccounts/${accountId}`);
    if (account === null || typeof account !== "object" || Array.isArray(account)
      || account.format !== "studio-account-v1" || account.email !== email) throw new StudioInvitationRefused("not_found");
    await get(studioMemberIndexPath(accountId));
  }
  return invitationSnapshot(values, address, email, accountId);
}

function assertSnapshotUnchanged(before: InvitationValues, current: InvitationValues): void {
  for (const [path, value] of before) {
    if (!current.has(path) || canonicalStateJson(current.get(path) ?? null) !== canonicalStateJson(value)) {
      throw new StateConflict("invitation state changed");
    }
  }
}

function checkSnapshot(snapshot: InvitationSnapshot, address: StudioAddress, owner: StudioPerson,
  email: string, role: StudioInvitedRole): void {
  // An import is read by its owner alone (access.ts): a grant on it would open nothing, so none is made and no mail is sent.
  if (snapshot.imported) throw new StudioInvitationRefused("read_only");
  if (snapshot.reserved) throw new StudioInvitationRefused("reserved_address");
  checkInvitation({
    address, owner, ownerEmail: snapshot.ownerEmail, email, role, policy: snapshot.policy,
    invitations: snapshot.invitations, accountId: snapshot.accountId
  });
  if (snapshot.invitees.length >= 100 || snapshot.members.length >= 200) throw new StudioInvitationRefused("too_many_invitations");
}

function subjectHistory(snapshot: InvitationSnapshot, email: string): string {
  return JSON.stringify(snapshot.invitations.filter((invitation) => invitation.email === email)
    .map((invitation) => [invitation.id, invitation.withdrawn]));
}

/** Compare admission in the same transaction as an invitation mutation, including ambiguous production matches. */
function prepareInvitationAdmission(email: string, accountId: string) {
  return async (reader: StateTransaction): Promise<(staged: StateTransaction) => Promise<void>> => {
    const account = await reader.get<Record<string, unknown>>(`studioAccounts/${accountId}`);
    if (account === null || account.format !== "studio-account-v1" || account.email !== email || account.proof !== undefined) {
      throw new StudioInvitationRefused("not_found");
    }
    const generation = studioPersonGeneration(account);
    const admitted = async (source: StateTransaction) =>
      await studioOwnerTermFrom(source, email) !== null || await studioInvitationAdmitsFrom(source, email, accountId);
    const before = await admitted(reader);
    return async (staged) => {
      const next = nextStudioPersonGeneration(generation, before, await admitted(staged));
      if (next !== generation) staged.set(`studioAccounts/${accountId}`, { ...account, admissionGeneration: next });
    };
  };
}

/** Archive and Restore may change admission for every live invitee, including by introducing an ambiguous match. */
export async function prepareStudioProductionAdmissions(reader: StateTransaction, address: StudioAddress): Promise<((staged: StateTransaction) => Promise<void>) & { readonly maxWrites: number }> {
  const subjects = new Map<string, string>();
  for (const invitation of await readStudioInvitationRecords(reader, address)) {
    if (invitation.withdrawn) continue;
    const previous = subjects.get(invitation.accountId);
    if (previous !== undefined && previous !== invitation.email) throw new StudioInvitationRefused("not_found");
    subjects.set(invitation.accountId, invitation.email);
  }
  const finishers: Array<(staged: StateTransaction) => Promise<void>> = [];
  for (const [accountId, email] of subjects) finishers.push(await prepareInvitationAdmission(email, accountId)(reader));
  return Object.assign(async (staged: StateTransaction) => {
    for (const finish of finishers) await finish(staged);
  }, { maxWrites: finishers.length });
}

/** The reviewed owner list and every resulting loss of person admission commit together. */
export async function changeStudioOwnerRoster(db: StateDatabase, input: { readonly expectedRevision: number; readonly owners: readonly string[] }): Promise<StudioOwnerRoster> {
  return strictAdmissionDatabase(db).transaction(async (raw) => {
    const staged = bufferedTransaction(raw);
    const tx = staged.tx;
    const before = parseStudioOwnerRoster(await tx.get(STUDIO_OWNER_ROSTER_PATH));
    if (before.revision !== input.expectedRevision) throw new StateConflict("studio owner roster changed");
    const next = nextStudioOwnerRoster(before, input.owners);
    if (next.revision === before.revision) return before;
    const active = new Set(next.owners.filter((owner) => owner.active).map((owner) => owner.email));
    tx.set(STUDIO_OWNER_ROSTER_PATH, next);
    for (const owner of before.owners) {
      if (!owner.active || active.has(owner.email)) continue;
      const identity = await tx.get<Record<string, unknown>>(studioPersonIdentityPath(owner.email));
      if (identity === null) continue;
      if (identity.format !== "studio-identity-v1" || identity.email !== owner.email || !opaqueAccountIdSchema.safeParse(identity.accountId).success) {
        throw new StudioInvitationRefused("not_found");
      }
      const accountId = identity.accountId as string;
      const account = await tx.get<Record<string, unknown>>(`studioAccounts/${accountId}`);
      if (account === null || account.format !== "studio-account-v1" || account.email !== owner.email) throw new StudioInvitationRefused("not_found");
      if (account.proof !== undefined) continue;
      const generation = studioPersonGeneration(account);
      if (!await studioInvitationAdmitsFrom(tx, owner.email, accountId)) {
        tx.set(`studioAccounts/${accountId}`, { ...account, admissionGeneration: nextStudioPersonGeneration(generation, true, false) });
      }
    }
    staged.flush(raw);
    return next;
  });
}

function invitationClock(rt: Pick<StudioRuntime, "clock">): { readonly now: number; readonly at: string } {
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime())) throw new Error("invalid server clock");
  return { now, at: new Date(now).toISOString() };
}

/** The grant, invitation and all discovery indexes commit together; minting occurs only after preflight. */
export async function inviteToStudioProduction(rt: Pick<StudioRuntime, "db" | "clock">, address: StudioAddress,
  input: {
    readonly owner: StudioPerson; readonly email: string; readonly role: StudioInvitedRole;
    readonly mintAccount: (email: string) => Promise<string>;
    readonly authorize?: (tx: StateTransaction) => Promise<void>;
  }): Promise<StudioInvitation> {
  const email = typeof input.email === "string" ? input.email.trim().toLowerCase() : "";
  if (!normalizedEmailSchema.safeParse(email).success) throw new StudioInvitationRefused("invalid_email");
  const before = await rt.db.transaction((tx) => readInvitationSnapshot(tx, address, email));
  checkSnapshot(before, address, input.owner, email, input.role);
  const accountId = await input.mintAccount(email);
  if (!opaqueAccountIdSchema.safeParse(accountId).success) throw new StudioInvitationRefused("not_found");
  const snapshot = await rt.db.transaction((tx) => readInvitationSnapshot(tx, address, email, accountId));
  checkSnapshot(snapshot, address, input.owner, email, input.role);
  if (subjectHistory(before, email) !== subjectHistory(snapshot, email)) throw new StudioInvitationRefused("policy_busy");
  const clock = invitationClock(rt);
  const plan = planStudioInvitation({
    address, owner: input.owner, ownerEmail: snapshot.ownerEmail, email, role: input.role,
    accountId, invitationId: `inv_${randomBytes(18).toString("base64url")}`, policy: snapshot.policy,
    invitations: snapshot.invitations, createdAt: clock.at
  });
  const invitationPath = studioInvitationPath(address, plan.invitation.id);
  const productionIndexPath = studioInvitationIndexPath(address);
  const inviteePath = studioInviteeIndexPath(email);
  const memberPath = studioMemberIndexPath(accountId);
  const reads = [...snapshot.values.keys(), invitationPath, studioInvitationWithdrawalPath(address, plan.invitation.id)];
  try {
    const result = await amendStudioMemberships(rt.db, {
      ...(input.authorize === undefined ? {} : { authorize: input.authorize }),
      address, expectedVersion: snapshot.policy.version, actor: input.owner, memberships: plan.memberships, reads,
      ...(requiresStrictAdmission(rt.db) ? { prepareAdmission: prepareInvitationAdmission(email, accountId) } : {}),
      writes: (tx, current) => {
        assertSnapshotUnchanged(snapshot.values, current);
        const again = invitationSnapshot(current, address, email, accountId);
        checkSnapshot(again, address, input.owner, email, input.role);
        if (current.get(invitationPath) !== null || current.get(studioInvitationWithdrawalPath(address, plan.invitation.id)) !== null) {
          throw new StateConflict("invitation id already exists");
        }
        tx.create(invitationPath, plan.invitation);
        tx.set(productionIndexPath, { ids: [...again.invitations.map((invitation) => invitation.id), plan.invitation.id] });
        tx.set(inviteePath, {
          format: "studio-invitee-v1", entries: [...again.invitees, {
            ownerAccountId: address.accountId, productionId: address.productionId, invitationId: plan.invitation.id,
          }]
        });
        tx.set(memberPath, {
          format: "studio-member-v1", productions: [...again.members, {
            ownerAccountId: address.accountId, productionId: address.productionId, invitationId: plan.invitation.id, role: input.role,
          }]
        });
      },
    }, { clock: () => clock.now });
    if (result.replayed) throw new StudioInvitationRefused("already_member");
    return plan.invitation;
  } catch (error) {
    if (!(error instanceof StateConflict)) throw error;
    if (error.message !== "work_running") {
      const current = await rt.db.transaction((tx) => readInvitationSnapshot(tx, address, email, accountId));
      checkSnapshot(current, address, input.owner, email, input.role);
    }
    throw new StudioInvitationRefused("policy_busy");
  }
}

/** The withdrawal and the exact grant it issued are revoked in the same membership transaction. */
export async function withdrawStudioInvitation(rt: Pick<StudioRuntime, "db" | "clock">, address: StudioAddress,
  input: { readonly by: StudioPerson; readonly invitationId: string; readonly authorize?: (tx: StateTransaction) => Promise<void> }): Promise<void> {
  let path: string;
  try { path = studioInvitationPath(address, input.invitationId); } catch { throw new StudioInvitationRefused("not_found"); }
  const raw = await rt.db.get<unknown>(path);
  const parsed = invitationSchema.safeParse(raw);
  if (!parsed.success) throw new StudioInvitationRefused("not_found");
  const snapshot = await rt.db.transaction((tx) => readInvitationSnapshot(tx, address, parsed.data.email, parsed.data.accountId));
  const invitation = snapshot.invitations.find((item) => item.id === input.invitationId);
  if (invitation === undefined) throw new StudioInvitationRefused("not_found");
  const clock = invitationClock(rt);
  const plan = planStudioInvitationWithdrawal({
    address, by: input.by, ownerEmail: snapshot.ownerEmail,
    policy: snapshot.policy, invitation, at: clock.at
  });
  const withdrawalPath = studioInvitationWithdrawalPath(address, invitation.id);
  try {
    const result = await amendStudioMemberships(rt.db, {
      address, expectedVersion: snapshot.policy.version, actor: input.by, memberships: plan.memberships,
      ...(input.authorize === undefined ? {} : { authorize: input.authorize }),
      reads: [...snapshot.values.keys()],
      ...(requiresStrictAdmission(rt.db) ? { prepareAdmission: prepareInvitationAdmission(parsed.data.email, parsed.data.accountId) } : {}),
      writes: (tx, current) => {
        assertSnapshotUnchanged(snapshot.values, current);
        const again = invitationSnapshot(current, address, parsed.data.email, parsed.data.accountId);
        const currentInvitation = again.invitations.find((item) => item.id === invitation.id);
        if (currentInvitation === undefined) throw new StudioInvitationRefused("not_found");
        planStudioInvitationWithdrawal({
          address, by: input.by, ownerEmail: again.ownerEmail,
          policy: again.policy, invitation: currentInvitation, at: clock.at
        });
        tx.create(withdrawalPath, plan.withdrawal);
      },
    }, { clock: () => clock.now });
    if (result.replayed) throw new StudioInvitationRefused("not_found");
  } catch (error) {
    if (error instanceof StateConflict) throw new StudioInvitationRefused(error.message === "work_running" ? "policy_busy" : "not_found");
    throw error;
  }
}

/** A listed invitation with who withdrew it and when, or null while it stands. */
export type StudioInvitationRecord = StudioListedInvitation & { readonly withdrawal: { readonly by: StudioPerson; readonly at: string } | null };

function withdrawalOf(value: unknown): { readonly by: StudioPerson; readonly at: string } | null {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new StudioInvitationRefused("not_found");
  const record = value as Record<string, unknown>;
  const by = record["by"];
  if (typeof record["at"] !== "string" || !Number.isFinite(Date.parse(record["at"])) || by === null || typeof by !== "object" || Array.isArray(by)
    || (by as Record<string, unknown>)["kind"] !== "person" || !opaqueAccountIdSchema.safeParse((by as Record<string, unknown>)["accountId"]).success) {
    throw new StudioInvitationRefused("not_found");
  }
  return { by: { kind: "person", accountId: (by as Record<string, unknown>)["accountId"] as string }, at: record["at"] };
}

/** Reads the bounded production index with every invitation and its withdrawal through one reader, so a snapshot sees all of them together. */
export async function readStudioInvitationRecords(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<readonly StudioInvitationRecord[]> {
  const ids = invitationIds(await reader.get<unknown>(studioInvitationIndexPath(address)));
  const records: StudioInvitationRecord[] = [];
  for (const id of ids) {
    const [raw, withdrawal] = await Promise.all([
      reader.get<unknown>(studioInvitationPath(address, id)), reader.get<unknown>(studioInvitationWithdrawalPath(address, id)),
    ]);
    const parsed = invitationSchema.safeParse(raw);
    if (!parsed.success || parsed.data.id !== id || parsed.data.productionId !== address.productionId
      || parsed.data.invitedBy.accountId !== address.accountId) throw new StudioInvitationRefused("not_found");
    records.push({ ...parsed.data, withdrawn: withdrawal !== null, withdrawal: withdrawalOf(withdrawal) });
  }
  return records;
}

/** Reads the bounded production index and every withdrawal in one snapshot. */
export async function listStudioInvitations(db: StateDatabase, address: StudioAddress): Promise<readonly StudioListedInvitation[]> {
  return db.transaction(async (tx) => (await readStudioInvitationRecords(tx, address)).map(({ withdrawal: _withdrawal, ...listed }) => listed));
}

/** Resolve admission using the same transaction that issues or verifies a sign-in code. */
export async function studioInvitationAdmitsFrom(reader: Pick<StateTransaction, "get">, email: string, accountId?: string): Promise<boolean> {
  if (typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  if (!normalizedEmailSchema.safeParse(normalized).success) return false;
  const entries = inviteeEntries(await reader.get<unknown>(studioInviteeIndexPath(normalized)));
  for (const entry of entries) {
    const address = { accountId: entry.ownerAccountId, productionId: entry.productionId };
    const invitation = invitationSchema.safeParse(await reader.get<unknown>(studioInvitationPath(address, entry.invitationId)));
    if (!invitation.success || invitation.data.email !== normalized
      || (accountId !== undefined && invitation.data.accountId !== accountId)) continue;
    try {
      const access = await studioAccessFrom(reader, { accountId: invitation.data.accountId, email: normalized }, entry.productionId);
      if (access.viewer.kind === "member" && access.address.accountId === entry.ownerAccountId
        && access.authorization.kind === "member" && access.authorization.invitationId === entry.invitationId) return true;
    } catch (error) {
      if (!(error instanceof StudioAccessRefused)) throw error;
    }
  }
  return false;
}

/** A stale invitee index never admits sign-in: the invitation and current membership are rechecked. */
export async function studioInvitationAdmits(db: StateDatabase, email: string): Promise<boolean> {
  return db.transaction((tx) => studioInvitationAdmitsFrom(tx, email));
}
