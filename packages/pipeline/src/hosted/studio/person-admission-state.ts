import { createHash } from "node:crypto";
import { normalizedEmailSchema, opaqueAccountIdSchema } from "../../../../core/src/studio/common.ts";
import type { StateDatabase, StateTransaction } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";

export const STUDIO_OWNER_ROSTER_PATH = "studioAdmission/owners";

export interface StudioOwnerTerm {
  readonly email: string;
  readonly active: boolean;
  readonly term: number;
}

/** Inactive entries retain their last term, so removing and re-adding an owner cannot revive an old grant. */
export interface StudioOwnerRoster {
  readonly format: "studio-owner-roster-v1";
  readonly revision: number;
  readonly owners: readonly StudioOwnerTerm[];
}

export interface StudioPersonAdmissionStamp {
  readonly admissionGeneration: number;
}

export interface StudioOwnerAdmissionStamp extends StudioPersonAdmissionStamp {
  readonly ownerTerm: number;
}

export interface StudioOwnerIdentity {
  readonly accountId: string;
  readonly email: string;
}

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function normalizedEmail(email: unknown): email is string {
  return typeof email === "string" && normalizedEmailSchema.safeParse(email).success && email === email.trim().toLowerCase();
}

/** A missing or corrupt roster is unknown authority, never an empty roster or a config fallback. */
export function parseStudioOwnerRoster(value: unknown): StudioOwnerRoster {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new StateValueIntegrityError("missing or invalid studio owner roster");
  const roster = value as Record<string, unknown>;
  if (Object.keys(roster).length !== 3 || roster.format !== "studio-owner-roster-v1"
    || !positiveInteger(roster.revision) || !Array.isArray(roster.owners)) {
    throw new StateValueIntegrityError("missing or invalid studio owner roster");
  }
  const owners: StudioOwnerTerm[] = [];
  const seen = new Set<string>();
  for (const raw of roster.owners) {
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new StateValueIntegrityError("invalid studio owner term");
    const entry = raw as Record<string, unknown>;
    if (Object.keys(entry).length !== 3 || !normalizedEmail(entry.email) || typeof entry.active !== "boolean"
      || !positiveInteger(entry.term) || seen.has(entry.email)) throw new StateValueIntegrityError("invalid studio owner term");
    seen.add(entry.email);
    owners.push({ email: entry.email, active: entry.active, term: entry.term });
  }
  return { format: "studio-owner-roster-v1", revision: roster.revision, owners };
}

/** Only the migration seeds a new roster, after establishing the roster currently serving traffic. */
export function initialStudioOwnerRoster(emails: readonly string[]): StudioOwnerRoster {
  const seen = new Set<string>();
  const owners = emails.map((email): StudioOwnerTerm => {
    if (!normalizedEmail(email) || seen.has(email)) throw new StateValueIntegrityError("invalid studio owner roster input");
    seen.add(email);
    return { email, active: true, term: 1 };
  });
  owners.sort((a, b) => a.email < b.email ? -1 : a.email > b.email ? 1 : 0);
  return { format: "studio-owner-roster-v1", revision: 1, owners };
}

/**
 * Plan the roster's next value. The caller compares the revision and writes it in the same transaction as every resulting
 * person-admission loss; this function never writes. Unchanged owners retain their terms, including across unrelated changes.
 */
export function nextStudioOwnerRoster(current: StudioOwnerRoster, emails: readonly string[]): StudioOwnerRoster {
  const roster = parseStudioOwnerRoster(current);
  const requested = new Set<string>();
  for (const email of emails) {
    if (!normalizedEmail(email) || requested.has(email)) throw new StateValueIntegrityError("invalid studio owner roster input");
    requested.add(email);
  }
  let changed = false;
  const owners = roster.owners.map((entry): StudioOwnerTerm => {
    const active = requested.delete(entry.email);
    if (entry.active === active) return entry;
    changed = true;
    if (active && entry.term === Number.MAX_SAFE_INTEGER) throw new StateValueIntegrityError("studio owner term exhausted");
    return { email: entry.email, active, term: active ? entry.term + 1 : entry.term };
  });
  for (const email of requested) {
    changed = true;
    owners.push({ email, active: true, term: 1 });
  }
  if (!changed) return roster;
  if (roster.revision === Number.MAX_SAFE_INTEGER) throw new StateValueIntegrityError("studio owner roster revision exhausted");
  owners.sort((a, b) => a.email < b.email ? -1 : a.email > b.email ? 1 : 0);
  return { format: "studio-owner-roster-v1", revision: roster.revision + 1, owners };
}

export async function studioOwnerTermFrom(reader: Pick<StateTransaction, "get">, email: string): Promise<number | null> {
  if (!normalizedEmail(email)) return null;
  const roster = parseStudioOwnerRoster(await reader.get<unknown>(STUDIO_OWNER_ROSTER_PATH));
  const owner = roster.owners.find((entry) => entry.email === email);
  return owner?.active ? owner.term : null;
}

/** Missing generation is legacy or corrupt state, not a valid generation. Migration must stamp it deliberately. */
export function studioPersonGeneration(account: unknown): number {
  if (account === null || typeof account !== "object" || Array.isArray(account)) throw new StateValueIntegrityError("missing studio admission generation");
  const record = account as Record<string, unknown>;
  if (record.format !== "studio-account-v1" || !positiveInteger(record.admissionGeneration)) {
    throw new StateValueIntegrityError("missing studio admission generation");
  }
  return record.admissionGeneration;
}

/** Advance only when the last admission basis disappears, in that same transaction. */
export function nextStudioPersonGeneration(generation: number, wasAdmitted: boolean, isAdmitted: boolean): number {
  if (!positiveInteger(generation)) throw new StateValueIntegrityError("invalid studio admission generation");
  if (!wasAdmitted || isAdmitted) return generation;
  if (generation === Number.MAX_SAFE_INTEGER) throw new StateValueIntegrityError("studio admission generation exhausted");
  return generation + 1;
}

/** The identity key is shared with sign-in; it never exposes the address in a document path. */
export function studioPersonIdentityPath(email: string): string {
  const normalized = email.trim().toLowerCase();
  return `studioIdentities/${createHash("sha256").update(normalized).digest("hex")}`;
}

/**
 * Read owner authority in the same snapshot that protects the operation. Unknown stored state throws; absent or mismatched
 * authority grants nothing. Operator proof uses its separate session-bound authority and never uses this person-only check.
 */
export async function studioOwnerAdmissionFrom(
  reader: Pick<StateTransaction, "get">,
  person: StudioOwnerIdentity,
): Promise<StudioOwnerAdmissionStamp | null> {
  if (!opaqueAccountIdSchema.safeParse(person.accountId).success || !normalizedEmail(person.email)) return null;
  const [ownerTerm, account, identity] = await Promise.all([
    studioOwnerTermFrom(reader, person.email),
    reader.get<unknown>(`studioAccounts/${person.accountId}`),
    reader.get<unknown>(studioPersonIdentityPath(person.email)),
  ]);
  if (ownerTerm === null || account === null || identity === null) return null;
  if (typeof account !== "object" || Array.isArray(account) || (account as Record<string, unknown>).format !== "studio-account-v1") {
    throw new StateValueIntegrityError("invalid studio account");
  }
  const accountRecord = account as Record<string, unknown>;
  if (!normalizedEmail(accountRecord.email)) throw new StateValueIntegrityError("invalid studio account");
  if (typeof identity !== "object" || Array.isArray(identity) || (identity as Record<string, unknown>).format !== "studio-identity-v1") {
    throw new StateValueIntegrityError("invalid studio identity");
  }
  const identityRecord = identity as Record<string, unknown>;
  if (!normalizedEmail(identityRecord.email) || !opaqueAccountIdSchema.safeParse(identityRecord.accountId).success) {
    throw new StateValueIntegrityError("invalid studio identity");
  }
  if (accountRecord.proof !== undefined || accountRecord.email !== person.email
    || identityRecord.email !== person.email || identityRecord.accountId !== person.accountId) return null;
  return { ownerTerm, admissionGeneration: studioPersonGeneration(account) };
}

/** A credential is current only in the owner term and person admission generation that authorized it. */
export async function studioOwnerAdmissionMatches(
  reader: StateTransaction,
  person: StudioOwnerIdentity,
  stamp: unknown,
): Promise<boolean> {
  if (stamp === null || typeof stamp !== "object" || Array.isArray(stamp)) return false;
  const recorded = stamp as Record<string, unknown>;
  if (!positiveInteger(recorded.ownerTerm) || !positiveInteger(recorded.admissionGeneration)) return false;
  const current = await studioOwnerAdmissionFrom(reader, person);
  return current !== null && current.ownerTerm === recorded.ownerTerm && current.admissionGeneration === recorded.admissionGeneration;
}

/** A standalone authority read uses one transaction, so roster, identity and account share a snapshot. */
export function studioOwnerAdmissionOf(db: StateDatabase, person: StudioOwnerIdentity): Promise<StudioOwnerAdmissionStamp | null> {
  return db.transaction((tx) => studioOwnerAdmissionFrom(tx, person));
}

/** A standalone credential check uses the same snapshot rule as a protected write. */
export function studioOwnerAdmissionCurrent(db: StateDatabase, person: StudioOwnerIdentity, stamp: unknown): Promise<boolean> {
  return db.transaction((tx) => studioOwnerAdmissionMatches(tx, person, stamp));
}
