import { HttpError, type StudioRouteModule } from "../http.ts";
import { limitsStatus, limitsWebAuthnChallenge, prepareLimits, recordLimits } from "../limits.ts";
import { relyingPartyOf } from "../passkeys.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { readBrowserSession, refusals, writeBrowserSession } from "./browser-act.ts";
import type { PasskeySessionOf } from "./passkeys.ts";

function personOf(accountId: string): StudioPerson {
 return { kind: "person", accountId };
}

/**
 * Limits routes (L81). The form is one owner act with four targets: the options route prepares it and returns the WebAuthn
 * challenge, the record route verifies the owner's passkey and applies all four or none. Each state-changing route is a
 * browser act and refuses an MCP bearer token first.
 */
export function limitsRoutes(sessionOf: PasskeySessionOf): StudioRouteModule {
 return [
  {
   method: "GET",
   path: "/account/limits",
   handle: async (ctx) => {
    const session = await readBrowserSession(ctx, sessionOf);
    const productionId = ctx.url.searchParams.get("productionId");
    if (productionId === null || productionId === "") throw new HttpError(400, "invalid_payload");
    ctx.json(200, await limitsStatus(ctx.deps, session.accountId, productionId));
   },
  },
  {
   method: "POST",
   path: "/account/limits/options",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const prepared = await refusals(() => prepareLimits(ctx.deps, personOf(session.accountId), ctx.readJson()));
    ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
   },
  },
  {
   method: "POST",
   path: "/account/limits",
   handle: async (ctx) => {
    const session = await writeBrowserSession(ctx, sessionOf);
    const record = await refusals(() => recordLimits(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson()));
    ctx.json(200, { kind: record.kind, at: record.at, after: record.after });
   },
  },
 ];
}
