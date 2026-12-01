import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioConfig } from "./config.ts";
import type { StudioServerDeps } from "./deps.ts";
import { HttpError, type SetCookieOptions, type StudioContext } from "./http.ts";
import { accountPath, digestOf, isProofMarked, operatorProofVerified, type StudioAccountRecord } from "./identity.ts";
import { studioStandingOf } from "./standing.ts";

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

export type SessionOrigin = "email_code" | "operator";

export interface StudioSessionRecord {
  readonly format: "studio-session-v1";
  readonly accountId: string;
  readonly email: string;
  readonly origin: SessionOrigin;
  readonly createdAt: number;
  readonly expiresAt: number;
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
  input: { readonly accountId: string; readonly email: string; readonly origin: SessionOrigin; readonly now: number; readonly fresh: boolean },
): string {
  const token = randomBytes(32).toString("hex");
  const record: StudioSessionRecord = {
    format: "studio-session-v1",
    accountId: input.accountId,
    email: input.email,
    origin: input.origin,
    createdAt: input.now,
    expiresAt: input.origin === "operator" ? input.now + BASE_SESSION_TTL_MS : personExpiry(input.now, input.now),
    ...(input.fresh ? { freshUntil: input.now + FRESH_WINDOW_MS } : {}),
  };
  tx.create<StudioSessionRecord>(sessionPath(token), record);
  return token;
}

/** When a person's session opened at `createdAt` and used at `now` ends: the idle limit from now, never past the hard stop. */
function personExpiry(createdAt: number, now: number): number {
  return Math.min(now + PERSON_IDLE_TTL_MS, createdAt + PERSON_HARD_TTL_MS);
}

/**
 * Renews a person's session on a load of the studio and returns its new end, or null when nothing was written. This is the
 * only place a read writes the session record. A record that is signed out, expired or an operator's is left alone, and a
 * renewal is written only when it adds at least RENEWAL_STEP_MS, so a session is written at most once a day. A session
 * opened under the 12 hour rule renews on its first load. The record is read again in the writing transaction, so a
 * sign-out that lands first is never undone.
 */
export async function renewSession(deps: StudioServerDeps, token: string, now: number): Promise<number | null> {
  return deps.db.transaction(async (tx) => {
    const record = await tx.get<StudioSessionRecord | RevokedSessionRecord>(sessionPath(token));
    if (record === null || !("accountId" in record) || record.origin === "operator" || now >= record.expiresAt) return null;
    const next = personExpiry(record.createdAt, now);
    if (next - record.expiresAt < RENEWAL_STEP_MS) return null;
    tx.set<StudioSessionRecord>(sessionPath(token), { ...record, expiresAt: next });
    return next;
  });
}

/**
 * The session for a token, or null when it is unknown, signed out, expired or its account no longer exists. An operator
 * session is honoured only while its account holds the proof marker for the configured proof account (SR-1). The marker
 * is read on every request, so a session cannot outlive the marker or the configuration that named its account. An
 * ordinary session (an email-code one, however it was opened) is never honoured on a marked account: a marked account
 * belongs to the operator proof alone, so a code redeemed before the switch was turned on or after it was turned off
 * opens nothing (SR1-PROOF-HUMAN-LOGIN).
 */
export async function loadSession(deps: StudioServerDeps, token: string, now: number): Promise<LiveSession | null> {
  const record = await deps.db.get<StudioSessionRecord | RevokedSessionRecord>(sessionPath(token));
  if (record === null || !("accountId" in record) || now >= record.expiresAt) return null;
  const account = await deps.db.get<StudioAccountRecord>(accountPath(record.accountId));
  if (account === null) return null;
  const operator = record.origin === "operator";
  const proofAccount = operator && operatorProofVerified(deps.proof, account);
  if (operator && !proofAccount) return null;
  if (!operator && isProofMarked(account)) return null;
  return {
    token,
    accountId: record.accountId,
    email: account.email,
    standing: await studioStandingOf(deps.config, deps.db, account.email),
    fresh: record.freshUntil !== undefined && now < record.freshUntil,
    freshUntil: record.freshUntil ?? 0,
    operatorIssued: operator,
    proofAccount,
  };
}

/** The browser session a route acts for: its account, its fresh window, whether an operator issued it, and its CSRF token (D-L61). */
export interface BrowserSession {
  readonly accountId: string;
  readonly email: string;
  readonly standing: "owner" | "member";
  /** Epoch milliseconds the fresh window closes; 0 when the sign-in was never fresh. */
  readonly freshUntil: number;
  readonly operatorIssued: boolean;
  readonly csrfToken: string;
}

/** The browser session of the request, or null. The one reader the passkey and studio routes share (SV1's session). */
export async function browserSessionOf(ctx: StudioContext, options?: { readonly members?: boolean }): Promise<BrowserSession | null> {
  const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
  const session = token === undefined ? null : await loadSession(ctx.deps, token, ctx.deps.clock.now());
  if (session === null) return null;
  if (session.standing === "member" && !options?.members) throw new HttpError(403, "not_an_owner");
  return { accountId: session.accountId, email: session.email, standing: session.standing, freshUntil: session.freshUntil, operatorIssued: session.operatorIssued, csrfToken: csrfTokenFor(session.token) };
}

/** The browser session a read acts for: 401 when there is none. */
export async function requireBrowserSession(ctx: StudioContext, options?: { readonly members?: boolean }): Promise<BrowserSession> {
  const session = await browserSessionOf(ctx, options);
  if (session === null) throw new HttpError(401, "unauthenticated");
  return session;
}

export async function revokeSession(deps: StudioServerDeps, token: string, now: number): Promise<void> {
  await deps.db.transaction(async (tx) => {
    tx.set<RevokedSessionRecord>(sessionPath(token), { format: "studio-session-v1", revokedAt: now });
  });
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

function sameText(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
