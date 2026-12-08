import { timingSafeEqual } from "node:crypto";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { beginPasskeyEnrollment, completePasskeyEnrollment, PasskeyRefused, relyingPartyOf, type PasskeyRefusalCode, type PasskeySession } from "../passkeys.ts";
import type { LiveSession } from "../session.ts";

/** A browser session as the routes need it: the passkey facts plus the CSRF token it expects (L69). */
export interface PasskeyBrowserSession extends PasskeySession {
  /** HMAC-SHA256(session token, "backlot-studio-csrf-v1") (D-L61). */
  readonly csrfToken: string;
  readonly ownerBinding?: LiveSession;
}

/** Resolves the session of a request. SV1 supplies it; null means no session. */
export type PasskeySessionOf = (ctx: StudioContext) => PasskeyBrowserSession | null | Promise<PasskeyBrowserSession | null>;

const REFUSAL_STATUS: Record<PasskeyRefusalCode, number> = {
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

/**
 * Passkey enrollment (L71). Both routes are state-changing browser requests, so each checks the Origin and the CSRF
 * token before anything is read or written (L69).
 */
export function passkeyRoutes(sessionOf: PasskeySessionOf): StudioRouteModule {
  return [
    {
      method: "POST",
      path: "/account/passkeys/options",
      handle: async (ctx) => {
        const session = await browserSession(ctx, sessionOf);
        await refusals(async () => {
          ctx.json(200, await beginPasskeyEnrollment(ctx.deps.db, relyingPartyOf(ctx.deps.config), session, ctx.deps.clock));
        });
      },
    },
    {
      method: "POST",
      path: "/account/passkeys/verify",
      handle: async (ctx) => {
        const session = await browserSession(ctx, sessionOf);
        const body = ctx.readJson();
        if (typeof body !== "object" || body === null || !("challengeId" in body) || !("response" in body)) {
          throw new HttpError(400, "invalid_payload");
        }
        if (typeof body.challengeId !== "string") throw new HttpError(400, "invalid_payload");
        const challengeId = body.challengeId;
        const response = body.response;
        await refusals(async () => {
          ctx.json(200, await completePasskeyEnrollment(ctx.deps.db, relyingPartyOf(ctx.deps.config), session, { challengeId, response }, ctx.deps.clock));
        });
      },
    },
  ];
}

async function browserSession(ctx: StudioContext, sessionOf: PasskeySessionOf): Promise<PasskeyBrowserSession> {
  const session = await sessionOf(ctx);
  if (session === null) throw new HttpError(401, "unauthenticated");
  if (ctx.headers.origin !== ctx.deps.config.publicOrigin) throw new HttpError(403, "origin_refused");
  const token = ctx.headers["x-csrf-token"];
  if (typeof token !== "string" || !sameSecret(token, session.csrfToken)) throw new HttpError(403, "csrf_refused");
  return session;
}

/** Maps a passkey refusal to its HTTP status and code. Any other error propagates to the server's 500. */
async function refusals(action: () => Promise<void>): Promise<void> {
  try {
    await action();
  } catch (error) {
    if (error instanceof PasskeyRefused) throw new HttpError(REFUSAL_STATUS[error.code], error.code);
    throw error;
  }
}

function sameSecret(given: string, expected: string): boolean {
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}
