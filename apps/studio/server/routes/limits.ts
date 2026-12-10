import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { limitsWebAuthnChallenge, prepareLimits, recordLimits } from "../limits.ts";
import { readStudioLimitsView } from "../../../../packages/pipeline/src/hosted/studio/limits-view.ts";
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

/** The owner's limits view: the budgets, the selected production and the change caps. A member answers 404. */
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

/** The limits writes: each prepares or records one owner act. */
export function limitsRoutes(sessionOf: PasskeySessionOf): StudioRouteModule {
 return [
  {
   method: "POST",
   path: "/account/limits/options",
   handle: async (ctx) => {
    const session = await ownerSession(ctx, sessionOf, true);
    const prepared = await limitsRefusals(() => prepareLimits(ctx.deps, personOf(session.accountId), ctx.readJson(), session.ownerBinding ?? sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
    ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
   },
  },
  {
   method: "POST",
   path: "/account/limits",
   handle: async (ctx) => {
    const session = await ownerSession(ctx, sessionOf, true);
    const record = await limitsRefusals(() => recordLimits(ctx.deps, relyingPartyOf(ctx.deps.config), personOf(session.accountId), ctx.readJson(), session.ownerBinding ?? sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config))));
    ctx.json(200, { kind: record.kind, at: record.at, after: record.after });
   },
  },
 ];
}
