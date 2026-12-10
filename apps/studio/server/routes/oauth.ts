import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import {
  authorizationServerMetadata,
  checkAuthorizeParams,
  CONSENT_PATH,
  consentView,
  decideConsent,
  OAuthRefused,
  OAUTH_STATUS,
  openAuthorizationRequest,
  protectedResourceMetadata,
  redirectWith,
  registerClient,
  resolveAuthorizeTarget,
  revokeAgentGrant,
  revokeToken,
  SIGN_IN_PATH,
  tokenRequest,
} from "../oauth.ts";
import { browserSessionOf, requireSignedInWrite, sessionCookieName, sessionTokenOf, type BrowserSession, type LiveSession } from "../session.ts";
import { digestOf } from "../identity.ts";
import { refuseBearer } from "./browser-act.ts";
import { clientOf } from "./auth.ts";

/** A browser read: no bearer token, and a live session. */
async function browserRead(ctx: StudioContext): Promise<BrowserSession> {
  refuseBearer(ctx);
  const session = await browserSessionOf(ctx);
  if (session === null) throw new HttpError(401, "unauthenticated");
  return session;
}

/** A browser write: no bearer token, the exact Origin, a live session and its CSRF token (L69). */
async function browserWrite(ctx: StudioContext): Promise<LiveSession> {
  refuseBearer(ctx);
  return requireSignedInWrite(ctx);
}

/** Maps an OAuth refusal to its status and code. Any other error propagates to the dispatcher. */
async function oauthGuard(ctx: StudioContext, run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    if (!(error instanceof OAuthRefused)) throw error;
    ctx.json(OAUTH_STATUS[error.code], { error: error.code });
  }
}

function redirect(ctx: StudioContext, location: string): void {
  ctx.send(302, { location, "cache-control": "no-store" }, "");
}

/** Token and revocation take form bodies (RFC 6749 section 4.1.3). Any other content type is refused. */
function formOf(ctx: StudioContext): URLSearchParams {
  const type = ctx.headers["content-type"];
  if (typeof type !== "string" || !type.startsWith("application/x-www-form-urlencoded")) throw new OAuthRefused("invalid_request");
  return new URLSearchParams(ctx.body.toString("utf8"));
}

function decisionOf(body: unknown): "allow" | "deny" {
  const decision: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "decision") : undefined;
  if (decision === "allow" || decision === "deny") return decision;
  throw new OAuthRefused("invalid_payload");
}

/**
 * The OAuth 2.1 surface for connected agents (L88). Only S256 PKCE, only the studio:work scope, and tokens stored as
 * digests. The discovery documents and the token and registration endpoints take no session. Every browser route here
 * refuses a bearer token first, so an agent's token cannot act as a person.
 */
export const oauthRoutes: StudioRouteModule = [
  {
    method: "GET",
    path: "/.well-known/oauth-protected-resource",
    handle: (ctx) => ctx.json(200, protectedResourceMetadata(ctx.deps.config.publicOrigin)),
  },
  {
    method: "GET",
    path: "/.well-known/oauth-authorization-server",
    handle: (ctx) => ctx.json(200, authorizationServerMetadata(ctx.deps.config.publicOrigin)),
  },
  {
    method: "POST",
    path: "/oauth/register",
    handle: (ctx) => oauthGuard(ctx, async () => ctx.json(201, await registerClient(ctx.deps, ctx.readJson(), clientOf(ctx)))),
  },
  {
    method: "GET",
    path: "/oauth/authorize",
    handle: async (ctx) => {
      refuseBearer(ctx);
      await oauthGuard(ctx, async () => {
        const origin = ctx.deps.config.publicOrigin;
        const target = await resolveAuthorizeTarget(ctx.deps, ctx.url.searchParams);
        const params = checkAuthorizeParams(ctx.url.searchParams);
        if ("error" in params) {
          redirect(ctx, redirectWith(target.redirectUri, { error: params.error }, params.state));
          return;
        }
        const session = await browserSessionOf(ctx);
        if (session === null) {
          // Nothing is issued here: the person signs in, then starts this request again.
          redirect(ctx, `${origin}${SIGN_IN_PATH}?next=${encodeURIComponent(ctx.url.pathname + ctx.url.search)}`);
          return;
        }
        const token = session.operatorIssued ? sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config)) : undefined;
        if (session.operatorIssued && token === undefined) throw new HttpError(401, "unauthenticated");
        const requestId = await openAuthorizationRequest(ctx.deps, target, params, session.accountId, token === undefined ? undefined : digestOf(token));
        redirect(ctx, `${origin}${CONSENT_PATH}?request=${encodeURIComponent(requestId)}`);
      });
    },
  },
  {
    method: "GET",
    path: "/oauth/consent/:requestId",
    handle: async (ctx) => {
      const session = await browserRead(ctx);
      await oauthGuard(ctx, async () => ctx.json(200, await consentView(ctx.deps, ctx.params["requestId"] ?? "", session.accountId, ctx.url.searchParams.get("tz") ?? "")));
    },
  },
  {
    method: "POST",
    path: "/oauth/consent/:requestId",
    handle: async (ctx) => {
      const session = await browserWrite(ctx);
      await oauthGuard(ctx, async () => {
        const decision = decisionOf(ctx.readJson());
        // S-02: connecting an agent hands out access that outlives this session, so it needs a fresh sign-in. Nothing was read or written yet. Denying needs none.
        if (decision === "allow" && !session.fresh && !session.operatorIssued) throw new HttpError(403, "fresh_sign_in_required");
        // SR1-PROOF-OAUTH: consent given from an operator session binds the code, and the grant it becomes, to that session.
        const location = await decideConsent(ctx.deps, ctx.params["requestId"] ?? "", session.accountId, decision, session.operatorIssued ? digestOf(session.token) : undefined, session);
        ctx.json(200, { redirect: location });
      });
    },
  },
  {
    method: "POST",
    path: "/oauth/token",
    handle: (ctx) => oauthGuard(ctx, async () => ctx.json(200, await tokenRequest(ctx.deps, formOf(ctx)))),
  },
  {
    method: "POST",
    path: "/oauth/revoke",
    handle: (ctx) =>
      oauthGuard(ctx, async () => {
        await revokeToken(ctx.deps, formOf(ctx));
        ctx.json(200, {});
      }),
  },
  {
    method: "POST",
    path: "/account/agents/:grantId/revoke",
    handle: async (ctx) => {
      const session = await browserWrite(ctx);
      await oauthGuard(ctx, async () => ctx.json(200, { status: await revokeAgentGrant(ctx.deps, session.accountId, ctx.params["grantId"] ?? "") }));
    },
  },
];
