import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { requiresStrictAdmission } from "../../../packages/pipeline/src/hosted/studio/admission-reader.ts";
import { studioOwnerAdmissionFrom, studioOwnerTermFrom, studioPersonGeneration, type StudioOwnerAdmissionStamp } from "../../../packages/pipeline/src/hosted/studio/person-admission-state.ts";
import { authDatabaseUidMatches } from "./auth-database-uid.ts";
import type { StudioConfig } from "./config.ts";
import type { StudioServerDeps } from "./deps.ts";
import { HttpError, type SetCookieOptions, type StudioContext } from "./http.ts";
import { accountPath, digestOf, isProofMarked, normalizeEmail, operatorProofVerified, proofAddress, readIdentity, type StudioAccountRecord } from "./identity.ts";
import { studioStandingOf } from "./standing.ts";
import { studioInvitationAdmitsFrom } from "../../../packages/pipeline/src/hosted/studio/invitations.ts";

/** The lifetime of a session an operator opens (the proofs), and of one opened before sessions were remembered. It never renews. */
export const BASE_SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
/** A session a person opened ends after this long without a load of the studio, and every load renews it. */
export const PERSON_IDLE_TTL_MS = 30 * DAY_MS;
/** A session a person opened ends this long after sign-in, however often it was used. */
export const PERSON_HARD_TTL_MS = 90 * DAY_MS;
/** A renewal is written only when it would add at least this much, so a session is written at most once a day. */
export const RENEWAL_STEP_MS = DAY_MS;
export const FRESH_WINDOW_MS = 10 * 60 * 1000;
const CSRF_LABEL = "backlot-studio-csrf-v1";
const SECURE_COOKIE = "__Host-baklot-studio";
const PLAIN_COOKIE = "baklot-studio";
/** A session token is 32 random bytes in lowercase hex. Anything else in the cookie is not a session. */
const SESSION_TOKEN = /^[0-9a-f]{64}$/;

export type SessionOrigin = "email_code" | "passkey" | "operator";

export interface StudioSessionRecord {
  readonly format: "studio-session-v1";
  readonly accountId: string;
  readonly email: string;
  readonly origin: SessionOrigin;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly databaseUid?: string;
  readonly admissionGeneration?: number;
  readonly freshUntil?: number;
}

/** A signed-out session keeps neither account nor address. The store has no delete, so sign-out overwrites the record. */
interface RevokedSessionRecord {
  readonly format: "studio-session-v1";
  readonly revokedAt: number;
}

export interface LiveSession {
  readonly token: string;
  readonly accountId: string;
  readonly email: string;
  readonly standing: "owner" | "member";
  readonly fresh: boolean;
  /** Epoch milliseconds the fresh window closes; 0 when the sign-in was never fresh. */
  readonly freshUntil: number;
  /** True when an operator issued the session (L75). */
  readonly operatorIssued: boolean;
  /** True when the session is an operator session whose account holds the verified proof marker (SR-1). */
  readonly proofAccount: boolean;
  /** Admission term captured with the session at request entry. */
  readonly ownerAdmission?: StudioOwnerAdmissionStamp;
}

export function sessionPath(token: string): string {
  return `studioSessions/${digestOf(token)}`;
}

/** The `__Host-` prefix follows the configured public origin, never the request's scheme (L101). */
export function sessionCookieName(config: StudioConfig): string {
  return config.https ? SECURE_COOKIE : PLAIN_COOKIE;
}

export function sessionCookieOptions(config: StudioConfig, maxAgeSeconds: number): SetCookieOptions {
  return { httpOnly: true, secure: config.https, sameSite: "Lax", maxAgeSeconds };
}

/** D-L61's value, carried in `x-csrf-token` on every state-changing request of a signed-in browser. */
export function csrfTokenFor(token: string): string {
  return createHmac("sha256", token).update(CSRF_LABEL).digest("hex");
}

export function sessionTokenOf(headers: IncomingHttpHeaders, cookieName: string): string | undefined {
  const raw = headers.cookie;
  if (typeof raw !== "string") return undefined;
  for (const part of raw.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0 || part.slice(0, separator).trim() !== cookieName) continue;
    const value = part.slice(separator + 1).trim();
    return SESSION_TOKEN.test(value) ? value : undefined;
  }
  return undefined;
}

/** Creates a session inside the caller's transaction and returns its token, which the caller sets as the cookie. */
export function openSession(
  tx: StateTransaction,
  input: { readonly accountId: string; readonly email: string; readonly origin: SessionOrigin; readonly now: number; readonly fresh: boolean; readonly databaseUid?: string; readonly admissionGeneration?: number },
): string {
  const token = randomBytes(32).toString("hex");
  const record: StudioSessionRecord = {
    format: "studio-session-v1",
    accountId: input.accountId,
    email: input.email,
    origin: input.origin,
    createdAt: input.now,
    expiresAt: sessionExpiryFor(input.origin, input.now),
    ...(input.databaseUid === undefined ? {} : { databaseUid: input.databaseUid }),
    ...(input.admissionGeneration === undefined ? {} : { admissionGeneration: input.admissionGeneration }),
    ...(input.fresh ? { freshUntil: input.now + FRESH_WINDOW_MS } : {}),
  };
  tx.create<StudioSessionRecord>(sessionPath(token), record);
  return token;
}

/** When a person's session opened at `createdAt` and used at `now` ends: the idle limit from now, never past the hard stop. */
function personExpiry(createdAt: number, now: number): number {
  return Math.min(now + PERSON_IDLE_TTL_MS, createdAt + PERSON_HARD_TTL_MS);
}

/** When a session of this origin opened at `now` ends: an operator's lives BASE_SESSION_TTL_MS, a person's PERSON_IDLE_TTL_MS. */
export function sessionExpiryFor(origin: SessionOrigin, now: number): number {
  return origin === "operator" ? now + BASE_SESSION_TTL_MS : personExpiry(now, now);
}

/**
 * The session for a token, or null when it is unknown, signed out, expired or its account is no longer admitted. An operator
 * session is honoured only while its account holds the proof marker for the configured proof account (SR-1). A person's session
 * (an email-code or passkey one) is honoured only while personAdmitted holds, which is read on every request, so a session cannot
 * outlive the admission that opened it. A session whose account is definitely no longer admitted is also signed out for good (see
 * revokeIfInadmissible), so readmission later does not bring an old cookie back.
 */
export async function loadSession(deps: StudioServerDeps, token: string, now: number): Promise<LiveSession | null> {
  const decided = deps.databaseUid === undefined && !requiresStrictAdmission(deps.db)
    ? await evaluate(deps, deps.db, token, () => now)
    : await deps.db.transaction((tx) => evaluate(deps, tx, token, () => now));
  if (decided.kind === "live") return decided.live;
  if (decided.kind === "inadmissible") await revokeIfInadmissible(deps, token, now);
  return null;
}

/**
 * Whether a person may hold a session, or sign in, now: the one admission predicate a session's liveness, a code sign-in and a
 * passkey sign-in all apply (S-01A). The address is not the configured proof address; when an account is named it is the valid
 * current account, carries no proof marker, and the address still maps to it (the identity round trip); and the address is on the
 * owner list or a live invitation names this same account (the invitation, the member index entry, the withdrawal and the policy are
 * all read again). A first sign-in has no account yet (`accountId` null): only the owner list admits it.
 */
export async function personAdmitted(
  deps: Pick<StudioServerDeps, "config" | "proof" | "databaseUid">,
  reader: Pick<StateTransaction, "get">,
  input: { readonly email: string; readonly accountId: string | null; readonly account: StudioAccountRecord | null },
): Promise<boolean> {
  const email = normalizeEmail(input.email);
  if (proofAddress(deps.proof, email)) return false;
  if (input.accountId !== null) {
    const account = input.account;
    if (account === null || account.format !== "studio-account-v1" || isProofMarked(account) || normalizeEmail(account.email) !== email) return false;
    if ((await readIdentity(reader, email)) !== input.accountId) return false;
  }
  const owner = deps.databaseUid !== undefined || requiresStrictAdmission(reader) ? await studioOwnerTermFrom(reader, email) !== null : deps.config.accounts.includes(email);
  return owner || (input.accountId !== null && await studioInvitationAdmitsFrom(reader, email, input.accountId));
}

type Evaluation =
  | { readonly kind: "live"; readonly record: StudioSessionRecord; readonly live: LiveSession; readonly at: number }
  /** A person's session that is definitely not admitted now: it is revoked for good, not just refused. */
  | { readonly kind: "inadmissible" }
  | { readonly kind: "dead" };

/**
 * The decision every session read makes, from one reader (the store, or the transaction that may renew). `readNow` is the clock:
 * it is read once before the reads, and again after the last awaited read, immediately before the caller stages any write, so a
 * session that expired while the store was being read is not honoured or extended (S-04). An operator session's branch is explicit
 * and unchanged. Only a definite negative of personAdmitted is `inadmissible`; a read that throws throws, and revokes nothing.
 */
async function evaluate(deps: StudioServerDeps, reader: Pick<StateTransaction, "get">, token: string, readNow: () => number): Promise<Evaluation> {
  const record = await reader.get<StudioSessionRecord | RevokedSessionRecord>(sessionPath(token));
  if (record === null || !("accountId" in record) || readNow() >= record.expiresAt) return { kind: "dead" };
  if (!authDatabaseUidMatches(deps.databaseUid, record.databaseUid)) return { kind: "dead" };
  const account = await reader.get<StudioAccountRecord>(accountPath(record.accountId));
  const operator = record.origin === "operator";
  let proofAccount = false;
  let standing: "owner" | "member";
  let ownerAdmission: StudioOwnerAdmissionStamp | undefined;
  if (operator) {
    if (account === null) return { kind: "dead" };
    proofAccount = operatorProofVerified(deps.proof, account);
    if (!proofAccount) return { kind: "dead" };
    standing = await studioStandingOf(deps.config, reader, account.email);
  } else {
    if (!(await personAdmitted(deps, reader, { email: account?.email ?? "", accountId: record.accountId, account }))) return { kind: "inadmissible" };
    if (deps.databaseUid !== undefined || requiresStrictAdmission(reader)) {
      if (!Number.isSafeInteger(record.admissionGeneration) || record.admissionGeneration !== studioPersonGeneration(account)) return { kind: "dead" };
    }
    const email = normalizeEmail(account?.email ?? "");
    const owner = deps.databaseUid !== undefined || requiresStrictAdmission(reader) ? await studioOwnerTermFrom(reader, email) !== null : deps.config.accounts.includes(email);
    if (owner && (deps.databaseUid !== undefined || requiresStrictAdmission(reader))) {
      const stamp = await studioOwnerAdmissionFrom(reader, { accountId: record.accountId, email });
      if (stamp === null) return { kind: "dead" };
      ownerAdmission = stamp;
    }
    standing = owner ? "owner" : "member";
  }
  const at = readNow();
  if (at >= record.expiresAt) return { kind: "dead" };
  return {
    kind: "live",
    record,
    at,
    live: {
      token,
      accountId: record.accountId,
      email: account?.email ?? "",
      standing,
      fresh: record.freshUntil !== undefined && at < record.freshUntil,
      freshUntil: record.freshUntil ?? 0,
      operatorIssued: operator,
      proofAccount,
      ...(ownerAdmission === undefined ? {} : { ownerAdmission }),
    },
  };
}

/** Recheck the exact session and owner term in the transaction committing a browser-authorized write. */
export async function readOwnerSessionFrom(
  deps: StudioServerDeps,
  reader: Pick<StateTransaction, "get">,
  expected: LiveSession,
  options: { readonly fresh?: boolean } = {},
): Promise<boolean> {
  const result = await evaluate(deps, reader, expected.token, () => deps.clock.now());
  if (result.kind !== "live") return false;
  const live = result.live;
  if (live.accountId !== expected.accountId || live.email !== expected.email || live.operatorIssued !== expected.operatorIssued
    || live.standing !== "owner" || (options.fresh === true && !live.operatorIssued && !live.fresh)) return false;
  if (deps.databaseUid === undefined && !requiresStrictAdmission(reader)) return true;
  if (live.operatorIssued) return live.proofAccount;
  return expected.ownerAdmission !== undefined && live.ownerAdmission !== undefined
    && expected.ownerAdmission.ownerTerm === live.ownerAdmission.ownerTerm
    && expected.ownerAdmission.admissionGeneration === live.ownerAdmission.admissionGeneration;
}

/** Writes the tombstone of a session whose account is definitely not admitted, in the same transaction that decides it. */
async function revokeIfInadmissible(deps: StudioServerDeps, token: string, now: number): Promise<void> {
  await deps.db.transaction(async (tx) => {
    const again = await evaluate(deps, tx, token, () => now);
    if (again.kind === "inadmissible") tx.set<RevokedSessionRecord>(sessionPath(token), { format: "studio-session-v1", revokedAt: now });
  });
}

/** A live session and, when this read renewed it, the new end the stored record now carries. */
export interface LoadedSession {
  readonly session: LiveSession;
  readonly renewal: { readonly expiresAt: number } | null;
}

/**
 * The session for the studio's boot call: one transaction decides that the session is usable now and, when `renew` is set, whether
 * it renews, with the clock read inside it on each attempt and again after the last awaited read (S-04). The hard stop is read from
 * the stored `createdAt`. A renewal writes the stored `expiresAt` only: `freshUntil` is never touched. A person's session is
 * written at most once a day (when the renewal adds RENEWAL_STEP_MS or more); an operator's session never renews. `renew` is set only
 * for a request the browser marked same-origin (RENEW-CSRF), so a page on another site cannot extend a session. A person's session
 * found definitely not admitted is tombstoned in this transaction. Null means the session is not usable: the caller answers 401 with
 * no cookie. This is the only read that writes a session.
 */
export async function loadRenewedSession(deps: StudioServerDeps, token: string, options: { readonly renew: boolean }): Promise<LoadedSession | null> {
  return deps.db.transaction(async (tx) => {
    const decided = await evaluate(deps, tx, token, () => deps.clock.now());
    if (decided.kind === "inadmissible") {
      tx.set<RevokedSessionRecord>(sessionPath(token), { format: "studio-session-v1", revokedAt: deps.clock.now() });
      return null;
    }
    if (decided.kind !== "live") return null;
    const { record, live, at } = decided;
    if (record.origin === "operator" || !options.renew) return { session: live, renewal: null };
    const next = personExpiry(record.createdAt, at);
    if (next - record.expiresAt < RENEWAL_STEP_MS) return { session: live, renewal: null };
    tx.set<StudioSessionRecord>(sessionPath(token), { ...record, expiresAt: next });
    return { session: live, renewal: { expiresAt: next } };
  });
}

/** The seconds a cookie set at `at` lives to reach the stored expiry. */
export function cookieMaxAgeSeconds(expiresAt: number, at: number): number {
  return Math.max(0, Math.ceil((expiresAt - at) / 1000));
}

/** The browser session a route acts for: its account, its fresh window, whether an operator issued it, and its CSRF token (D-L61). */
export interface BrowserSession {
  readonly accountId: string;
  readonly email: string;
  readonly standing: "owner" | "member";
  /** Epoch milliseconds the fresh window closes; 0 when the sign-in was never fresh. */
  readonly freshUntil: number;
  readonly operatorIssued: boolean;
  /** Request-local authority captured with this browser session; never returned to the browser. */
  readonly ownerBinding: LiveSession;
  readonly csrfToken: string;
}

/** The browser session of the request, or null. The one reader the passkey and studio routes share (SV1's session). */
export async function browserSessionOf(ctx: StudioContext, options?: { readonly members?: boolean }): Promise<BrowserSession | null> {
  const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
  const session = token === undefined ? null : await loadSession(ctx.deps, token, ctx.deps.clock.now());
  if (session === null) return null;
  if (session.standing === "member" && !options?.members) throw new HttpError(403, "not_an_owner");
  return { accountId: session.accountId, email: session.email, standing: session.standing, freshUntil: session.freshUntil, operatorIssued: session.operatorIssued, ownerBinding: session, csrfToken: csrfTokenFor(session.token) };
}

/** The browser session a read acts for: 401 when there is none. */
export async function requireBrowserSession(ctx: StudioContext, options?: { readonly members?: boolean }): Promise<BrowserSession> {
  const session = await browserSessionOf(ctx, options);
  if (session === null) throw new HttpError(401, "unauthenticated");
  return session;
}

/**
 * Signs out the session a token names, whether or not it is still live (a session that lost its admission or expired is revoked too,
 * so nothing brings it back). True when the token names a record, which a tombstone is as well; false, and nothing written, for a token
 * the store has never seen. An already signed-out record is not written again.
 */
export async function revokeSession(deps: StudioServerDeps, token: string, now: number): Promise<boolean> {
  return deps.db.transaction(async (tx) => {
    const record = await tx.get<StudioSessionRecord | RevokedSessionRecord>(sessionPath(token));
    if (record === null) return false;
    if ("accountId" in record) tx.set<RevokedSessionRecord>(sessionPath(token), { format: "studio-session-v1", revokedAt: now });
    return true;
  });
}

/**
 * The token a sign-out acts on: the exact Origin, a session cookie, and the CSRF value that token derives. The session is not loaded,
 * because signing out must also reach a session that is no longer live (revokeSession), and the CSRF value proves the caller holds
 * the token's own cookie, not only a guess at its shape.
 */
export function signOutToken(ctx: StudioContext): string {
  requireOrigin(ctx);
  const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
  if (token === undefined) throw new HttpError(401, "unauthenticated");
  const sent = ctx.headers["x-csrf-token"];
  if (typeof sent !== "string" || !sameText(sent, csrfTokenFor(token))) throw new HttpError(403, "csrf_refused");
  return token;
}

/** Every state-changing browser request passes this before it reads or writes: the exact public Origin (L69). */
export function requireOrigin(ctx: StudioContext): void {
  if (ctx.headers.origin !== ctx.deps.config.publicOrigin) throw new HttpError(403, "origin_refused");
}

/** A signed-in state-changing request: the exact Origin, a live session, and the CSRF token of that session. */
export async function requireSignedInWrite(ctx: StudioContext, options?: { readonly members?: boolean }): Promise<LiveSession> {
  requireOrigin(ctx);
  const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
  const session = token === undefined ? null : await loadSession(ctx.deps, token, ctx.deps.clock.now());
  if (session === null) throw new HttpError(401, "unauthenticated");
  const sent = ctx.headers["x-csrf-token"];
  if (typeof sent !== "string" || !sameText(sent, csrfTokenFor(session.token))) throw new HttpError(403, "csrf_refused");
  if (session.standing === "member" && !options?.members) throw new HttpError(403, "not_an_owner");
  return session;
}

/**
 * A signed-in write that hands out durable access (an agent's connection, an invitation): it needs a fresh sign-in as well. A
 * session whose sign-in is older than the fresh window is refused with the fresh-sign-in refusal before anything is read or
 * written, and the page sends the person through `/signin?...&fresh=1`. An operator session (the proofs) is not a person's
 * and is exempt, as it is everywhere else (S-02, S-03).
 */
export async function requireFreshSignedInWrite(ctx: StudioContext, options?: { readonly members?: boolean }): Promise<LiveSession> {
  const session = await requireSignedInWrite(ctx, options);
  if (!session.fresh && !session.operatorIssued) throw new HttpError(403, "fresh_sign_in_required");
  return session;
}

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
