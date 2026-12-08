import { BlockList, isIP } from "node:net";
import type { StudioConfig } from "../config.ts";
import { takeAuthIngress } from "../auth-ingress.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { cookieMaxAgeSeconds, csrfTokenFor, loadRenewedSession, requireOrigin, revokeSession, sessionCookieName, sessionCookieOptions, sessionTokenOf, signOutToken } from "../session.ts";
import { passkeySignInOptions, verifyPasskeySignIn } from "../passkey-sign-in.ts";
import { requestSignInCode, verifySignInCode } from "../sign-in.ts";

/** The browser sign-in routes (SV1). The owner of app.ts mounts this module. */
export const authRoutes: StudioRouteModule = [
  { method: "POST", path: "/auth/code", handle: requestCode },
  { method: "POST", path: "/auth/verify", handle: verify },
  { method: "POST", path: "/auth/passkey/options", handle: passkeyOptions },
  { method: "POST", path: "/auth/passkey/verify", handle: passkeyVerify },
  { method: "GET", path: "/auth/session", handle: currentSession },
  { method: "POST", path: "/auth/sign-out", handle: signOut },
];

const proxyLists = new WeakMap<StudioConfig, BlockList>();
const UNANCHORED_CLIENT = "unanchored";

function trustedProxyList(config: StudioConfig): BlockList {
  const cached = proxyLists.get(config);
  if (cached !== undefined) return cached;
  const list = new BlockList();
  for (const range of config.trustedProxies) {
    const slash = range.lastIndexOf("/");
    const address = range.slice(0, slash);
    const family = isIP(address);
    list.addSubnet(address, Number(range.slice(slash + 1)), family === 4 ? "ipv4" : "ipv6");
  }
  proxyLists.set(config, list);
  return list;
}

function addressForLog(value: string): string {
  return isIP(value) === 0 ? "invalid" : value;
}

/**
 * With a configured load balancer address, count the client only when the chain ends with
 * client, load balancer, and one hop. An App Hosting witness can veto but never select that client.
 * Configure addresses only on a service where every request reaches the load balancer.
 * Without addresses, use the last forwarded entry or the socket address as on direct Cloud Run.
 */
export function clientOf(ctx: StudioContext): string {
  const config = ctx.deps.config;
  if (!config.https) return ctx.remoteAddress ?? "direct";

  const header = ctx.headers["x-forwarded-for"];
  const forwarded = typeof header === "string" ? header.split(",").map((entry) => entry.trim()) : [];
  const fahClientIp = ctx.headers["x-fah-client-ip"];
  let client = ctx.remoteAddress ?? "direct";
  let fromForwarded = false;
  let anchored: boolean | null = null;
  if (config.trustedProxies.length === 0) {
    const last = forwarded.at(-1);
    if (last !== undefined && last !== "") {
      client = last;
      fromForwarded = true;
    }
  } else {
    const candidate = forwarded.at(-3);
    const anchor = forwarded.at(-2);
    const hop = forwarded.at(-1);
    const family = anchor === undefined ? 0 : isIP(anchor);
    anchored = candidate !== undefined && anchor !== undefined && hop !== undefined &&
      isIP(hop) !== 0 && family !== 0 && trustedProxyList(config).check(anchor, family === 4 ? "ipv4" : "ipv6") &&
      isIP(candidate) !== 0 && (fahClientIp === undefined || (typeof fahClientIp === "string" && fahClientIp.trim() === candidate));
    client = anchored ? candidate! : UNANCHORED_CLIENT;
  }

  console.log(JSON.stringify({
    severity: "INFO",
    event: "client_address",
    route: ctx.url.pathname,
    forwarded: forwarded.length,
    tail: forwarded.slice(-4).map(addressForLog),
    fahClientIp: fahClientIp === undefined ? null : typeof fahClientIp === "string" ? addressForLog(fahClientIp) : "invalid",
    socket: ctx.remoteAddress === undefined ? null : addressForLog(ctx.remoteAddress),
    client: anchored === false ? UNANCHORED_CLIENT : anchored === true ? client :
      !fromForwarded && ctx.remoteAddress === undefined ? "direct" : addressForLog(client),
    anchored,
  }));
  return client;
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

async function refuseGlobalIngress(ctx: StudioContext, kind: "start" | "verify"): Promise<boolean> {
  const retryAfterSeconds = await takeAuthIngress(ctx.deps, kind);
  if (retryAfterSeconds === null) return false;
  ctx.json(429, { error: "rate_limited", retryAfterSeconds }, { "retry-after": String(retryAfterSeconds) });
  return true;
}

async function requestCode(ctx: StudioContext): Promise<void> {
  requireOrigin(ctx);
  if (await refuseGlobalIngress(ctx, "start")) return;
  const outcome = await requestSignInCode(ctx.deps, textField(jsonBody(ctx), "email"), clientOf(ctx));
  if (outcome.kind === "invalid_email") return ctx.json(400, { error: "invalid_email" });
  if (outcome.kind === "unavailable") return ctx.json(503, { error: "sign_in_unavailable" });
  if (outcome.kind === "rate_limited") {
    return ctx.json(429, { error: "rate_limited", retryAfterSeconds: outcome.retryAfterSeconds }, { "retry-after": String(outcome.retryAfterSeconds) });
  }
  ctx.json(202, { status: "sent" });
}

async function verify(ctx: StudioContext): Promise<void> {
  requireOrigin(ctx);
  if (await refuseGlobalIngress(ctx, "verify")) return;
  const body = jsonBody(ctx);
  const outcome = await verifySignInCode(ctx.deps, textField(body, "email"), textField(body, "code"), clientOf(ctx));
  if (outcome.kind === "rate_limited") {
    return ctx.json(429, { error: "rate_limited", retryAfterSeconds: outcome.retryAfterSeconds }, { "retry-after": String(outcome.retryAfterSeconds) });
  }
  if (outcome.kind === "refused") return ctx.json(400, { error: "invalid_or_expired_code" });
  const config = ctx.deps.config;
  ctx.setCookie(sessionCookieName(config), outcome.token, sessionCookieOptions(config, cookieMaxAgeSeconds(outcome.expiresAt, ctx.deps.clock.now())));
  ctx.json(200, { status: "signed_in", accountId: outcome.accountId });
}

async function passkeyOptions(ctx: StudioContext): Promise<void> {
  requireOrigin(ctx);
  if (await refuseGlobalIngress(ctx, "start")) return;
  const outcome = await passkeySignInOptions(ctx.deps, clientOf(ctx));
  if (outcome.kind === "rate_limited") {
    return ctx.json(429, { error: "rate_limited", retryAfterSeconds: outcome.retryAfterSeconds }, { "retry-after": String(outcome.retryAfterSeconds) });
  }
  ctx.json(200, { options: outcome.options });
}

async function passkeyVerify(ctx: StudioContext): Promise<void> {
  requireOrigin(ctx);
  if (await refuseGlobalIngress(ctx, "verify")) return;
  // A body that is not JSON is a refusal like any malformed attempt, never an error: it still counts against the window.
  let body: unknown;
  try {
    body = ctx.readJson();
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
  }
  const outcome = await verifyPasskeySignIn(ctx.deps, body, clientOf(ctx));
  if (outcome.kind === "rate_limited") {
    return ctx.json(429, { error: "rate_limited", retryAfterSeconds: outcome.retryAfterSeconds }, { "retry-after": String(outcome.retryAfterSeconds) });
  }
  if (outcome.kind === "refused") return ctx.json(400, { error: "invalid_passkey" });
  const config = ctx.deps.config;
  ctx.setCookie(sessionCookieName(config), outcome.token, sessionCookieOptions(config, cookieMaxAgeSeconds(outcome.expiresAt, ctx.deps.clock.now())));
  ctx.json(200, { status: "signed_in", accountId: outcome.accountId });
}

async function currentSession(ctx: StudioContext): Promise<void> {
  const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
  // The one place a read writes the session: one transaction decides that the session is usable and whether it renews (S-04). It
  // renews only for a request the browser marked same-origin (RENEW-CSRF); any other request is answered as before and writes nothing.
  // When revocation, expiry or a withdrawn admission wins, nothing is answered from an earlier read and no cookie is set.
  const loaded = token === undefined ? null : await loadRenewedSession(ctx.deps, token, { renew: ctx.headers["sec-fetch-site"] === "same-origin" });
  if (token === undefined || loaded === null) throw new HttpError(401, "unauthenticated");
  const { session, renewal } = loaded;
  const checks = ctx.deps.checks;
  const canCheck = checks === undefined ? false : await ctx.deps.db.transaction((tx) =>
    checks.store.sources.allowed({ kind: "person", accountId: session.accountId }, tx));
  // The cookie's Max-Age is computed here, just before the response is sent, from the expiry the store committed.
  if (renewal !== null) ctx.setCookie(sessionCookieName(ctx.deps.config), token, sessionCookieOptions(ctx.deps.config, cookieMaxAgeSeconds(renewal.expiresAt, ctx.deps.clock.now())));
  ctx.json(200, { accountId: session.accountId, email: session.email, standing: session.standing, fresh: session.fresh, proofAccount: session.proofAccount, csrfToken: csrfTokenFor(session.token), canCheck });
}

async function signOut(ctx: StudioContext): Promise<void> {
  const token = signOutToken(ctx);
  // A session that is no longer live (expired, or its account lost its admission) is signed out too; a token the store has never
  // seen writes nothing and is answered as unauthenticated.
  if (!(await revokeSession(ctx.deps, token, ctx.deps.clock.now()))) throw new HttpError(401, "unauthenticated");
  ctx.setCookie(sessionCookieName(ctx.deps.config), token, sessionCookieOptions(ctx.deps.config, 0));
  ctx.json(200, { status: "signed_out" });
}
