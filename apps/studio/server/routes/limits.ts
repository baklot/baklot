import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { limitsStatus, limitsWebAuthnChallenge, prepareLimits, readStudioLimitsView, recordLimits } from "../limits.ts";
import { relyingPartyOf } from "../passkeys.ts";
import { requireBrowserSession, sessionCookieName, sessionTokenOf } from "../session.ts";
import { readBrowserSession, refusals, writeBrowserSession } from "./browser-act.ts";
import type { PasskeyBrowserSession, PasskeySessionOf } from "./passkeys.ts";

async function ownerSession(ctx: StudioContext, sessionOf: PasskeySessionOf, write: boolean): Promise<PasskeyBrowserSession> {
 try {
  const session = write ? await writeBrowserSession(ctx, sessionOf) : await readBrowserSession(ctx, sessionOf);
  if ("standing" in session && session.standing !== "owner") throw new HttpError(404, "not_found");
  return session;
 } catch (error) {
  if (error instanceof HttpError && error.code === "not_an_owner") throw new HttpError(404, "not_found");
  throw error;
 }
}

async function limitsRefusals<T>(action: () => Promise<T>): Promise<T> {
 try {
  return await refusals(action);
 } catch (error) {
  if (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio")) throw new HttpError(404, "not_found");
  if (error instanceof HttpError && error.code === "not_owner") throw new HttpError(404, "not_found");
  throw error;
 }
}

/** P14 replaces the existing studio route with this one; P13 does not mount it. */
export const studioLimitsViewRoute: StudioRoute = {
 method: "GET",
 path: "/api/studio/account/limits",
 bearerRefusalStatus: 401,
 handle: async (ctx) => {
  const session = await requireBrowserSession(ctx, { members: true });
  if (session.standing !== "owner") throw new HttpError(404, "not_found");
  await limitsRefusals(async () => ctx.json(200, await readStudioLimitsView(ctx.deps.db, session.accountId, ctx.url.searchParams.get("productionId"))));
 },
};

function personOf(accountId: string): StudioPerson {
 return { kind: "person", accountId };
}

/** The old status route remains mounted until P14; writes prepare and record one owner act. */
export function limitsRoutes(sessionOf: PasskeySessionOf): StudioRouteModule {
 return [
  {
   method: "GET",
   path: "/account/limits",
   handle: async (ctx) => {
    const session = await ownerSession(ctx, sessionOf, false);
    const productionId = ctx.url.searchParams.get("productionId");
    if (productionId === null || productionId === "") throw new HttpError(400, "invalid_payload");
    await limitsRefusals(async () => ctx.json(200, await limitsStatus(ctx.deps, session.accountId, productionId)));
   },
  },
  {
   method: "POST",
   path: "/account/limits/options",
   handle: async (ctx) => {
    const session = await ownerSession(ctx, sessionOf, true);
    const prepared = await limitsRefusals(() => prepareLimits(ctx.deps, personOf(session.accountId), ctx.readJson(), sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
    ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
   },
  },
  {
   method: "POST",
   path: "/account/limits",
   handle: async (ctx) => {
    const session = await ownerSession(ctx, sessionOf, true);
    const record = await limitsRefusals(() => recordLimits(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson(), sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
    ctx.json(200, { kind: record.kind, at: record.at, after: record.after });
   },
  },
 ];
}
