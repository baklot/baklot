import { randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { studioInvitationAdmitsFrom } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";
import { requiresStrictAdmission } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioOwnerTermFrom, studioPersonGeneration } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { authDatabaseUidMatches } from "./auth-database-uid.ts";
import type { StudioMail, StudioServerDeps } from "./deps.ts";
import { createResendSender, ResendRefusal } from "./mail.ts";
import { accountPath, digestOf, mintAccountId, normalizeEmail, proofAddress, proofIdentityReserved, readIdentity, type StudioAccountRecord, writeIdentity } from "./identity.ts";
import { openSession, personAdmitted, sessionExpiryFor } from "./session.ts";
import { registrationKeyOf } from "./oauth.ts";
import { signInMail } from "./sign-in-mail.ts";
import { enqueueSignIn } from "./sign-in-outbox.ts";

/** cld's rules, email-auth.ts:1-40 (L69). */
export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_ATTEMPTS = 3;
export const MIN_SEND_INTERVAL_MS = 60 * 1000;
export const MAX_SENDS_PER_ADDRESS_PER_HOUR = 5;
export const MAX_SENDS_PER_CLIENT = 10;
export const MAX_VERIFY_PER_CLIENT = 15;
export const CLIENT_WINDOW_MS = 15 * 60 * 1000;
export const HOUR_MS = 60 * 60 * 1000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const CODE = /^[0-9]{8}$/;
const DUMMY_SALT = "0".repeat(32);
const DUMMY_CODE = "00000000";

export interface StudioEmailCodeRecord {
  readonly salt: string;
  readonly hash: string;
  readonly expiresAt: number;
  readonly attempts: number;
  readonly databaseUid?: string;
  readonly admission?: StudioCodeAdmission;
  readonly consumedAt?: number;
}

export type StudioCodeAdmission =
  | { readonly kind: "person"; readonly accountId: string; readonly generation: number }
  | { readonly kind: "unclaimed_owner"; readonly ownerTerm: number };

/** The admission that authorizes issuance, read in the same transaction as the code. */
export async function codeAdmissionFrom(deps: StudioServerDeps, tx: Pick<StateTransaction, "get">, email: string): Promise<StudioCodeAdmission | null> {
  const accountId = await readIdentity(tx, email);
  const account = accountId === null ? null : await tx.get<StudioAccountRecord>(accountPath(accountId));
  if (!await personAdmitted(deps, tx, { email, accountId, account })) return null;
  if (accountId !== null) return { kind: "person", accountId, generation: studioPersonGeneration(account) };
  const ownerTerm = await studioOwnerTermFrom(tx, email);
  return ownerTerm === null ? null : { kind: "unclaimed_owner", ownerTerm };
}

export function sameCodeAdmission(stored: StudioCodeAdmission | undefined, current: StudioCodeAdmission | null): boolean {
  if (stored === undefined || current === null || stored === null || typeof stored !== "object") return false;
  if (stored.kind === "person" && current.kind === "person") return stored.accountId === current.accountId && stored.generation === current.generation;
  return stored.kind === "unclaimed_owner" && current.kind === "unclaimed_owner" && stored.ownerTerm === current.ownerTerm;
}

export type CodeRequestOutcome =
  | { readonly kind: "sent" }
  | { readonly kind: "invalid_email" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number };

/**
 * A verify refusal carries no detail. A wrong code, an expired one, a spent one and an address with no code all answer
 * with this one shape, so a reply never reveals whether an address is admitted (SR1-SERVER-006).
 */
export type VerifyOutcome =
  | { readonly kind: "signed_in"; readonly accountId: string; readonly token: string; readonly expiresAt: number }
  | { readonly kind: "refused" }
  | { readonly kind: "rate_limited"; readonly retryAfterSeconds: number };

interface Window {
  count: number;
  resetsAt: number;
}

interface Limits {
  readonly sendsByClient: Map<string, Window>;
  readonly sendsByAddress: Map<string, Window>;
  readonly verifyByClient: Map<string, Window>;
  readonly passkeyVerifyByClient: Map<string, Window>;
  readonly passkeyOptionsByClient: Map<string, Window>;
  readonly lastSendAt: Map<string, number>;
}

/** A limiter map holds expired entries only up to this many keys; at it, the next new key sweeps them out. */
const SWEEP_AT_KEYS = 256;
/** The most keys a limiter map holds: when sweeping expired entries is not enough, the oldest go. */
const MAX_TRACKED_KEYS = 10_000;

/** Per-process limits, one set for each server instance (R20: scale to zero resets them). */
const limitsByDeps = new WeakMap<StudioServerDeps, Limits>();

function limitsFor(deps: StudioServerDeps): Limits {
  const existing = limitsByDeps.get(deps);
  if (existing !== undefined) return existing;
  const created: Limits = { sendsByClient: new Map(), sendsByAddress: new Map(), verifyByClient: new Map(), passkeyVerifyByClient: new Map(), passkeyOptionsByClient: new Map(), lastSendAt: new Map() };
  limitsByDeps.set(deps, created);
  return created;
}

/**
 * The key a client is limited under: an IPv6 client by its /64, as the OAuth registration limiter does, so one host cannot spread
 * attempts across the addresses it owns. Code and passkey sign-in share it.
 */
function clientKey(client: string): string {
  return registrationKeyOf(client);
}

/** Drops expired entries, and the oldest when the map is still full, so a limiter map stays bounded. */
function evict<V>(entries: Map<string, V>, expired: (value: V) => boolean): void {
  if (entries.size < SWEEP_AT_KEYS) return;
  for (const [key, value] of entries) if (expired(value)) entries.delete(key);
  for (const key of entries.keys()) {
    if (entries.size < MAX_TRACKED_KEYS) break;
    entries.delete(key);
  }
}

/** How many keys each limiter map holds. A test reads it to see that expired windows are dropped. */
export function limiterSizes(deps: StudioServerDeps): Readonly<Record<keyof Limits, number>> {
  const limits = limitsFor(deps);
  return { sendsByClient: limits.sendsByClient.size, sendsByAddress: limits.sendsByAddress.size, verifyByClient: limits.verifyByClient.size, passkeyVerifyByClient: limits.passkeyVerifyByClient.size, passkeyOptionsByClient: limits.passkeyOptionsByClient.size, lastSendAt: limits.lastSendAt.size };
}

/** Null when the key may act now; otherwise the seconds until its window resets. */
function takeWindow(windows: Map<string, Window>, key: string, max: number, windowMs: number, now: number): number | null {
  let window = windows.get(key);
  if (window === undefined || now >= window.resetsAt) {
    evict(windows, (entry) => now >= entry.resetsAt);
    window = { count: 0, resetsAt: now + windowMs };
    windows.set(key, window);
  }
  if (window.count >= max) return Math.max(1, Math.ceil((window.resetsAt - now) / 1000));
  window.count++;
  return null;
}

/** An attempt to redeem an emailed code: null when it may go on, otherwise the seconds to wait. */
export function takeVerifyAttempt(deps: StudioServerDeps, client: string, now: number): number | null {
  return takeWindow(limitsFor(deps).verifyByClient, clientKey(client), MAX_VERIFY_PER_CLIENT, CLIENT_WINDOW_MS, now);
}

/** An attempt to sign in with a passkey: its own budget, the same numbers, so failures of one method never lock out the other (P-01-LIMIT). */
export function takePasskeyVerifyAttempt(deps: StudioServerDeps, client: string, now: number): number | null {
  return takeWindow(limitsFor(deps).passkeyVerifyByClient, clientKey(client), MAX_VERIFY_PER_CLIENT, CLIENT_WINDOW_MS, now);
}

/** A request for passkey sign-in options: null when it may go on, otherwise the seconds to wait. The same budget a code request has. */
export function takePasskeyOptions(deps: StudioServerDeps, client: string, now: number): number | null {
  return takeWindow(limitsFor(deps).passkeyOptionsByClient, clientKey(client), MAX_SENDS_PER_CLIENT, CLIENT_WINDOW_MS, now);
}

export function codePath(email: string): string {
  return `studioEmailCodes/${digestOf(normalizeEmail(email))}`;
}

/** SHA-256 of salt, address and code, as cld stores it. The code itself is never persisted. */
export function codeHash(salt: string, email: string, code: string): string {
  return digestOf(`${salt}:${email}:${code}`);
}

/** Eight decimal digits, 10000000 to 99999999 (cld generateCode). */
function generateCode(): string {
  return randomInt(10_000_000, 100_000_000).toString();
}

/** Work identical to a real comparison, so a miss takes the same time as a hit (L69). */
function dummyCompare(email: string, code: string): void {
  const stored = Buffer.from(codeHash(DUMMY_SALT, "dummy@example.com", DUMMY_CODE), "hex");
  const candidate = Buffer.from(codeHash(DUMMY_SALT, email, code), "hex");
  timingSafeEqual(stored, candidate);
}

function sameHash(stored: string, candidate: string): boolean {
  const left = Buffer.from(stored, "hex");
  const right = Buffer.from(candidate, "hex");
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Mail is off without its configuration, and the proof account never receives a code. */
function deliveryFor(deps: StudioServerDeps, email: string): StudioMail | null {
  const mail = deps.mail;
  if (mail === undefined) return null;
  if (proofAddress(deps.proof, email)) return null;
  return mail;
}

function refusalReason(error: unknown): string {
  if (error instanceof ResendRefusal) return error.resendName;
  return error instanceof Error ? error.name : "unknown";
}

/** A record that can never be used: it is expired and spent. A refusal for a missing record writes one, so the store sees the same write (SR1-SERVER-006). */
function decoyRecord(now: number): StudioEmailCodeRecord {
  const salt = randomBytes(16).toString("hex");
  return { salt, hash: codeHash(salt, "", DUMMY_CODE), expiresAt: now, attempts: MAX_ATTEMPTS };
}

/** Sends the code mail. Runs after the response is determined; a failure is logged as an event and never thrown into the response. */
async function sendCodeMail(deps: StudioServerDeps, mail: StudioMail, email: string, code: string, address: string): Promise<void> {
  try {
    const sender = createResendSender({ apiKey: mail.apiKey, fetch: deps.vendorFetch });
    const sent = await sender.send({ from: mail.from, to: email, ...signInMail(code) });
    logLine("sign_in_mail_sent", { id: sent.id, address });
  } catch (error) {
    logLine("sign_in_mail_refused", { reason: refusalReason(error), address });
  }
}

/**
 * One structured line per event. A line never carries a code, a cookie or an address: an address appears only as the
 * first 16 hex characters of its SHA-256.
 */
function logLine(event: string, fields: Readonly<Record<string, string>>): void {
  console.log(JSON.stringify({ event, ...fields }));
}

/** Admission and issuance share one transaction; an invitation lookup never reaches the public response path. */
async function issueCode(deps: StudioServerDeps, mail: StudioMail, email: string, now: number, invited: boolean): Promise<void> {
  const code = generateCode();
  const salt = randomBytes(16).toString("hex");
  const record: StudioEmailCodeRecord = { salt, hash: codeHash(salt, email, code), expiresAt: now + CODE_TTL_MS, attempts: 0,
    ...(deps.databaseUid === undefined ? {} : { databaseUid: deps.databaseUid }) };
  const issued = await deps.db.transaction(async (tx) => {
    // SR1-PROOF-HUMAN-LOGIN: an identity that names a marked account is reserved whether or not the switch is on, so no code
    // is issued for it after the switch is turned off. The caller answers as it does for every address that gets no code.
    if (await proofIdentityReserved(tx, email)) return false;
    if (deps.databaseUid !== undefined || requiresStrictAdmission(tx)) {
      if (await studioOwnerTermFrom(tx, email) === null && !(await studioInvitationAdmitsFrom(tx, email))) return false;
    } else if (invited && !(await studioInvitationAdmitsFrom(tx, email))) return false;
    tx.set<StudioEmailCodeRecord>(codePath(email), record);
    return true;
  });
  if (!issued) {
    dummyCompare(email, DUMMY_CODE);
    return;
  }
  void sendCodeMail(deps, mail, email, code, digestOf(email).slice(0, 16));
}

/**
 * Issues a sign-in code. The answer is the same for every address that does not get a code, so the response reveals
 * nothing about the account list. Limits apply to every address alike, listed or not.
 */
export async function requestSignInCode(deps: StudioServerDeps, rawEmail: string, client: string): Promise<CodeRequestOutcome> {
  const email = normalizeEmail(rawEmail);
  if (!EMAIL.test(email)) return { kind: "invalid_email" };
  const now = deps.clock.now();
  if (deps.databaseUid !== undefined) return enqueueSignIn(deps, email, client, now);
  const limits = limitsFor(deps);
  const clientWait = takeWindow(limits.sendsByClient, clientKey(client), MAX_SENDS_PER_CLIENT, CLIENT_WINDOW_MS, now);
  if (clientWait !== null) return { kind: "rate_limited", retryAfterSeconds: clientWait };
  const last = limits.lastSendAt.get(email);
  if (last !== undefined && now - last < MIN_SEND_INTERVAL_MS) {
    return { kind: "rate_limited", retryAfterSeconds: Math.ceil((MIN_SEND_INTERVAL_MS - (now - last)) / 1000) };
  }
  const hourWait = takeWindow(limits.sendsByAddress, email, MAX_SENDS_PER_ADDRESS_PER_HOUR, HOUR_MS, now);
  if (hourWait !== null) return { kind: "rate_limited", retryAfterSeconds: hourWait };
  evict(limits.lastSendAt, (at) => now - at >= MIN_SEND_INTERVAL_MS);
  limits.lastSendAt.set(email, now);

  const mail = deliveryFor(deps, email);
  if (mail === null) {
    dummyCompare(email, DUMMY_CODE);
    return { kind: "sent" };
  }
  if (!deps.config.accounts.includes(email)) {
    // The handler writes its 202 before this callback can inspect an invitation.
    setImmediate(() => {
      void issueCode(deps, mail, email, deps.clock.now(), true).catch((error: unknown) => {
        logLine("sign_in_issue_refused", { reason: refusalReason(error), address: digestOf(email).slice(0, 16) });
      });
    });
    return { kind: "sent" };
  }
  await issueCode(deps, mail, email, now, false);
  return { kind: "sent" };
}

/**
 * Checks a code and, when it is right, signs the address in: the code is consumed, the account is minted on first
 * use and the session is created in one transaction. Every read happens before the first write. A wrong code against a
 * real record counts an attempt; every refusal, real record or not, returns the same { kind: "refused" }.
 */
export async function verifySignInCode(deps: StudioServerDeps, rawEmail: string, rawCode: string, client: string): Promise<VerifyOutcome> {
  const now = deps.clock.now();
  const wait = takeVerifyAttempt(deps, client, now);
  if (wait !== null) return { kind: "rate_limited", retryAfterSeconds: wait };
  const email = normalizeEmail(rawEmail);
  const code = rawCode.replace(/[\s-]/g, "");
  if (!EMAIL.test(email) || !CODE.test(code)) {
    dummyCompare(email, code);
    return { kind: "refused" };
  }
  return deps.db.transaction(async (tx): Promise<VerifyOutcome> => {
    const record = await tx.get<StudioEmailCodeRecord>(codePath(email));
    const attemptNow = deps.clock.now();

    const usable = record !== null && record.consumedAt === undefined && record.attempts < MAX_ATTEMPTS && attemptNow < record.expiresAt
      && authDatabaseUidMatches(deps.databaseUid, record.databaseUid);
    if (record === null || !usable) {
      // One record write, as a wrong code makes, so a missing record and a listed one take the same store path (SR1-SERVER-006).
      const next = record ?? decoyRecord(attemptNow);
      tx.set<StudioEmailCodeRecord>(codePath(email), { ...next, attempts: next.attempts + 1 });
      dummyCompare(email, code);
      return { kind: "refused" };
    }
    if (!sameHash(record.hash, codeHash(record.salt, email, code))) {
      tx.set<StudioEmailCodeRecord>(codePath(email), { ...record, attempts: record.attempts + 1 });
      return { kind: "refused" };
    }
    const existing = await readIdentity(tx, email);
    const account = existing === null ? null : await tx.get<StudioAccountRecord>(accountPath(existing));
    // SR1-PROOF-HUMAN-LOGIN and admission: the one predicate a session and a passkey sign-in apply (session.ts personAdmitted): the
    // proof identity and address are reserved, the identity round trip holds, and the address is on the owner list or has a live
    // invitation for this account. A right code that fails it opens no session, however early it was issued.
    if (!(await personAdmitted(deps, tx, { email, accountId: existing, account }))) {
      tx.set<StudioEmailCodeRecord>(codePath(email), { ...record, attempts: record.attempts + 1 });
      return { kind: "refused" };
    }
    const strict = deps.databaseUid !== undefined || requiresStrictAdmission(tx);
    const admissionGeneration = strict ? (existing === null ? 1 : studioPersonGeneration(account)) : undefined;
    if (strict) {
      const current: StudioCodeAdmission | null = existing === null
        ? await studioOwnerTermFrom(tx, email).then((ownerTerm) => ownerTerm === null ? null : { kind: "unclaimed_owner", ownerTerm })
        : { kind: "person", accountId: existing, generation: admissionGeneration! };
      if (!sameCodeAdmission(record.admission, current)) return { kind: "refused" };
    }
    const commitNow = deps.clock.now();
    if (commitNow >= record.expiresAt) return { kind: "refused" };
    tx.set<StudioEmailCodeRecord>(codePath(email), { ...record, consumedAt: commitNow });
    const accountId = existing ?? mintAccountId();
    if (existing === null) writeIdentity(tx, email, accountId, commitNow, 0, undefined, strict);
    const token = openSession(tx, { accountId, email, origin: "email_code", now: commitNow, fresh: true,
      ...(deps.databaseUid === undefined ? {} : { databaseUid: deps.databaseUid }),
      ...(admissionGeneration === undefined ? {} : { admissionGeneration }) });
    return { kind: "signed_in", accountId, token, expiresAt: sessionExpiryFor("email_code", commitNow) };
  });
}
