import { timingSafeEqual } from "node:crypto";
import { HttpError, type StudioContext } from "../http.ts";
import { FormRefused, type FormRefusalCode } from "../forms.ts";
import { PasskeyRefused, type PasskeyRefusalCode } from "../passkeys.ts";
import { StudioOwnerActRefused, type StudioOwnerActRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import type { PasskeyBrowserSession, PasskeySessionOf } from "./passkeys.ts";

const PASSKEY_STATUS: Record<PasskeyRefusalCode, number> = {
 fresh_sign_in_required: 403,
 operator_session_may_not_enroll: 403,
 not_found: 404,
 already_consumed: 409,
 expired: 410,
 binding_mismatch: 409,
 invalid_registration: 403,
 invalid_assertion: 403,
 invalid_payload: 400,
 credential_exists: 409,
};

const OWNER_ACT_STATUS: Record<StudioOwnerActRefusalCode, number> = {
 rights_missing: 409,
 rights_withdrawn: 409,
 not_found: 404,
 not_owner: 403,
 expired: 410,
 consumed: 409,
 moved: 409,
 invalid_payload: 400,
 verifier_refused: 403,
 below_committed: 409,
 too_many_runs: 409,
};

const FORM_STATUS: Record<FormRefusalCode, number> = {
 invalid_payload: 400,
 unknown_provider: 400,
 key_missing: 404,
};

/**
 * Refuses an MCP bearer token (L76, L81). A browser act is made by a signed-in person with a session cookie; a request that
 * carries an Authorization header is an agent's and is refused before any session, body or store is read.
 */
export function refuseBearer(ctx: StudioContext): void {
 if (ctx.headers.authorization !== undefined) throw new HttpError(403, "bearer_refused");
}

/** The session a read acts for: a bearer token is refused first, then the session must exist. */
export async function readBrowserSession(ctx: StudioContext, sessionOf: PasskeySessionOf): Promise<PasskeyBrowserSession> {
 refuseBearer(ctx);
 const session = await sessionOf(ctx);
 if (session === null) throw new HttpError(401, "unauthenticated");
 return session;
}

/** The session a state-changing request acts for: the exact public Origin and the session's CSRF token (L69). */
export async function writeBrowserSession(ctx: StudioContext, sessionOf: PasskeySessionOf): Promise<PasskeyBrowserSession> {
 const session = await readBrowserSession(ctx, sessionOf);
 if (ctx.headers.origin !== ctx.deps.config.publicOrigin) throw new HttpError(403, "origin_refused");
 const token = ctx.headers["x-csrf-token"];
 if (typeof token !== "string" || !sameSecret(token, session.csrfToken)) throw new HttpError(403, "csrf_refused");
 return session;
}

/** Maps a refusal of the passkey, owner-act or form engines to its HTTP status and code. Any other error propagates. */
export async function refusals<T>(action: () => Promise<T>): Promise<T> {
 try {
  return await action();
 } catch (error) {
  if (error instanceof PasskeyRefused) throw new HttpError(PASSKEY_STATUS[error.code], error.code);
  if (error instanceof StudioOwnerActRefused) throw new HttpError(OWNER_ACT_STATUS[error.code], error.code);
  if (error instanceof FormRefused) throw new HttpError(FORM_STATUS[error.code], error.code);
  throw error;
 }
}

/** The owner-act refusals with `not_owner` answered as a miss, so a person who may not act learns nothing of the record. */
export async function ownerRefusals<T>(action: () => Promise<T>): Promise<T> {
 try { return await refusals(action); }
 catch (error) {
  if (error instanceof HttpError && error.code === "not_owner") throw new HttpError(404, "not_found");
  throw error;
 }
}

/** The reply of a prepared passkey step: the id to post back and the WebAuthn challenge the browser signs. */
export function stepReply(prepared: { readonly stepId: string; readonly webAuthnChallenge: string; readonly expiresAt: number }) {
 return { stepId: prepared.stepId, webAuthnChallenge: prepared.webAuthnChallenge, expiresAt: prepared.expiresAt };
}

function sameSecret(given: string, expected: string): boolean {
 const a = Buffer.from(given, "utf8");
 const b = Buffer.from(expected, "utf8");
 return a.length === b.length && timingSafeEqual(a, b);
}
