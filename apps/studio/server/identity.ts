import { createHash, randomBytes } from "node:crypto";
import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { requiresStrictAdmission } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { studioPersonIdentityPath } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { passkeySummaryPath, type StoredPasskeySummary } from "./passkeys.ts";

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const ACCOUNT_SUFFIX_LENGTH = 26;

export interface StudioIdentityRecord {
  readonly format: "studio-identity-v1";
  readonly accountId: string;
  readonly email: string;
  readonly createdAt: number;
}

/** The operator proof marker (SR-1): only the operator route writes it, and only for the configured proof account. */
export const OPERATOR_PROOF_KIND = "operator-proof" as const;

export interface StudioProofMarker {
  readonly kind: typeof OPERATOR_PROOF_KIND;
  readonly email: string;
}

export interface StudioAccountRecord {
  readonly format: "studio-account-v1";
  readonly email: string;
  readonly createdAt: number;
  readonly admissionGeneration?: number;
  readonly proof?: StudioProofMarker;
}

/**
 * True when the account carries any proof marker, valid for the configured address or not. A marked account belongs to the
 * operator proof alone: the operator route is the only door that signs it in, and every other door refuses it, whether or
 * not the proof switch is on (SR1-PROOF-HUMAN-LOGIN, SR1-PROOF-MEMBERSHIP).
 */
export function isProofMarked(account: { readonly proof?: unknown } | null): boolean {
  return account !== null && account.proof !== undefined;
}

/** True for the configured proof account's address. While the proof is configured that address is the operator proof's alone: no code or passkey signs it in as a person. */
export function proofAddress(proof: { readonly accountEmail: string } | undefined, email: string): boolean {
  return proof !== undefined && normalizeEmail(proof.accountEmail) === normalizeEmail(email);
}

/**
 * True when the account carries the marker for the configured proof account: the marker names that address and the account
 * still holds it. Reads only. Without a proof configuration nothing verifies.
 */
export function operatorProofVerified(proof: { readonly accountEmail: string } | undefined, account: StudioAccountRecord): boolean {
  if (proof === undefined || account.proof === undefined) return false;
  const configured = normalizeEmail(proof.accountEmail);
  return account.format === "studio-account-v1" && account.proof.kind === OPERATOR_PROOF_KIND && account.proof.email === configured && normalizeEmail(account.email) === configured;
}

/**
 * True when the address's identity names an account that carries a proof marker. Reads only; call it before any write in
 * the transaction. It does not depend on the proof configuration: a marked account stays reserved while the switch is off.
 */
export async function proofIdentityReserved(reader: Pick<StateTransaction, "get">, email: string): Promise<boolean> {
  const accountId = await readIdentity(reader, email);
  return accountId !== null && isProofMarked(await reader.get<StudioAccountRecord>(accountPath(accountId)));
}

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Lowercase hex SHA-256 of the text. Records are keyed by it, so an address never appears as a key. */
export function digestOf(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function identityPath(email: string): string {
  return studioPersonIdentityPath(email);
}

export function accountPath(accountId: string): string {
  return `studioAccounts/${accountId}`;
}

/** `acct_` plus 26 RFC 4648 base32 characters from crypto.randomBytes (L70). */
export function mintAccountId(): string {
  return `acct_${base32(randomBytes(17), ACCOUNT_SUFFIX_LENGTH)}`;
}

function base32(bytes: Uint8Array, length: number): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < length) {
      bits -= 5;
      out += BASE32[(value >>> bits) & 31];
    }
  }
  return out;
}

/** The account already named for this address, or null. Reads only; call it before any write in the transaction. */
export async function readIdentity(tx: Pick<StateTransaction, "get">, email: string): Promise<string | null> {
  const record = await tx.get<StudioIdentityRecord>(identityPath(email));
  return record === null ? null : record.accountId;
}

/** Writes both identity records. Call it after every read in the transaction (the store refuses a read after a write). */
export function writeIdentity(tx: StateTransaction, email: string, accountId: string, now: number, enrolledPasskeys: number = 0, proof?: StudioProofMarker, requireGeneration = requiresStrictAdmission(tx)): void {
  const normalized = normalizeEmail(email);
  tx.create<StudioIdentityRecord>(identityPath(normalized), { format: "studio-identity-v1", accountId, email: normalized, createdAt: now });
  tx.create<StudioAccountRecord>(accountPath(accountId), { format: "studio-account-v1", email: normalized, createdAt: now,
    ...(proof === undefined ? (requireGeneration ? { admissionGeneration: 1 } : {}) : { proof }) });
  tx.create<StoredPasskeySummary>(passkeySummaryPath(accountId), { format: "studio-passkey-summary-v1", active: enrolledPasskeys, complete: true });
}

/**
 * The account for an address, minted on its first use. Both records are written in one transaction, so concurrent
 * first uses converge on the record the first transaction wrote.
 */
export async function resolveAccount(db: StateDatabase, email: string, now: number, authorize?: (tx: StateTransaction) => Promise<void>): Promise<string> {
  return db.transaction(async (tx) => {
    const existing = await readIdentity(tx, email);
    if (authorize !== undefined) await authorize(tx);
    if (existing !== null) return existing;
    const accountId = mintAccountId();
    writeIdentity(tx, email, accountId, now);
    return accountId;
  });
}
