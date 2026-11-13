import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { csrfTokenFor, loadSession, requireOrigin, requireSignedInWrite, revokeSession, sessionCookieName, sessionCookieOptions, sessionTokenOf, SESSION_TTL_SECONDS } from "../session.ts";
import { requestSignInCode, verifySignInCode } from "../sign-in.ts";

/** The browser sign-in routes (SV1). The owner of app.ts mounts this module. */
export const authRoutes: StudioRouteModule = [
  { method: "POST", path: "/auth/code", handle: requestCode },
  { method: "POST", path: "/auth/verify", handle: verify },
  { method: "GET", path: "/auth/session", handle: currentSession },
  { method: "POST", path: "/auth/sign-out", handle: signOut },
];

/**
 * The client a rate limit counts. A direct connection is keyed by its socket address, which a client cannot forge. Behind
 * the https origin the socket address is the platform's, so the last X-Forwarded-For entry (the address the platform
 * appended) names the client (L69). Dynamic registration counts the same client (routes/oauth.ts).
 */
export function clientOf(ctx: StudioContext): string {
  if (ctx.deps.config.https) {
    const forwarded = ctx.headers["x-forwarded-for"];
    const last = typeof forwarded === "string" ? forwarded.split(",").at(-1)?.trim() : undefined;
    if (last !== undefined && last !== "") return last;
  }
  return ctx.remoteAddress ?? "direct";
}

function jsonBody(ctx: StudioContext): unknown {
  const body = ctx.readJson();
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "invalid_body");
  return body;
}

function textField(body: unknown, name: string): string {
  if (typeof body !== "object" || body === null) return "";
  const value: unknown = Reflect.get(body, name);
  return typeof value === "string" ? value : "";
}

async function requestCode(ctx: StudioContext): Promise<void> {
  requireOrigin(ctx);
  const outcome = await requestSignInCode(ctx.deps, textField(jsonBody(ctx), "email"), clientOf(ctx));
  if (outcome.kind === "invalid_email") return ctx.json(400, { error: "invalid_email" });
  if (outcome.kind === "rate_limited") {
    return ctx.json(429, { error: "rate_limited", retryAfterSeconds: outcome.retryAfterSeconds }, { "retry-after": String(outcome.retryAfterSeconds) });
  }
  ctx.json(202, { status: "sent" });
}

async function verify(ctx: StudioContext): Promise<void> {
  requireOrigin(ctx);
  const body = jsonBody(ctx);
  const outcome = await verifySignInCode(ctx.deps, textField(body, "email"), textField(body, "code"), clientOf(ctx));
  if (outcome.kind === "rate_limited") {
    return ctx.json(429, { error: "rate_limited", retryAfterSeconds: outcome.retryAfterSeconds }, { "retry-after": String(outcome.retryAfterSeconds) });
  }
  if (outcome.kind === "refused") return ctx.json(400, { error: "invalid_or_expired_code" });
  const config = ctx.deps.config;
  ctx.setCookie(sessionCookieName(config), outcome.token, sessionCookieOptions(config, SESSION_TTL_SECONDS));
  ctx.json(200, { status: "signed_in", accountId: outcome.accountId });
}

async function currentSession(ctx: StudioContext): Promise<void> {
  const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
  const session = token === undefined ? null : await loadSession(ctx.deps, token, ctx.deps.clock.now());
  if (session === null) throw new HttpError(401, "unauthenticated");
  ctx.json(200, { accountId: session.accountId, fresh: session.fresh, csrfToken: csrfTokenFor(session.token) });
}

async function signOut(ctx: StudioContext): Promise<void> {
  const session = await requireSignedInWrite(ctx);
  await revokeSession(ctx.deps, session.token, ctx.deps.clock.now());
  ctx.setCookie(sessionCookieName(ctx.deps.config), session.token, sessionCookieOptions(ctx.deps.config, 0));
  ctx.json(200, { status: "signed_out" });
}
