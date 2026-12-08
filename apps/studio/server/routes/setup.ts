import { loadStudioPack } from "../../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import { STUDIO_KEY_PROVIDERS } from "../../../../packages/core/src/provider-endpoints.ts";

import { studioSetupSkip, studioSetupView, type StudioReferencePrice } from "../../../../packages/pipeline/src/hosted/studio/provider-setup.ts";
import { studioUseFromQuery, type StudioUse } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { loadProviderCatalog } from "../../../../packages/pipeline/src/hosted/provider-catalog.ts";
import { studioKindReferencePrices } from "../../../../packages/pipeline/src/hosted/studio/price-index.ts";
import { studioReferenceQuotes } from "../reference-quotes.ts";
import type { StudioServerDeps } from "../deps.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { PROVIDER_STANDING, studioRouteHoldOf } from "../route-holds.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";

async function owner(ctx: StudioContext, write: boolean): Promise<string> {
 const session = write ? await requireSignedInWrite(ctx, { members: true }) : await requireBrowserSession(ctx, { members: true });
 if (session.standing !== "owner") throw new HttpError(404, "not_found");
 return session.accountId;
}
function useOf(ctx: StudioContext): StudioUse {
 const value = ctx.url.searchParams.get("use");
 if (value === null) return "commercial";
 const use = studioUseFromQuery(value);
 if (use === null) throw new HttpError(400, "invalid_payload");
 return use;
}

/** Account setup reads and writes are owner-only. The application mounts this route module. */
export function setupRoutes(deps: StudioServerDeps, options: { readonly priceOf?: StudioReferencePrice } = {}): StudioRouteModule {
 const view = async (accountId: string, use: StudioUse) => {
  const quotes = studioReferenceQuotes(deps, accountId);
  return studioSetupView(deps.db, accountId, {
   use, now: deps.clock.now(), holdOf: studioRouteHoldOf, standingOf: PROVIDER_STANDING, quotes,
   priceOf: options.priceOf ?? await studioKindReferencePrices(loadProviderCatalog(), quotes), ...(deps.providerAffiliates === undefined ? {} : { affiliates: deps.providerAffiliates }),
  });
 };
 return [
  {
   method: "GET", path: "/api/studio/account/setup", bearerRefusalStatus: 401,
   handle: async (ctx) => { const accountId = await owner(ctx, false); ctx.json(200, await view(accountId, useOf(ctx))); },
  },
  {
   method: "POST", path: "/api/studio/account/setup/skip", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const accountId = await owner(ctx, true);
    const use = useOf(ctx);
    const body = ctx.readJson();
    if (typeof body !== "object" || body === null || Array.isArray(body) || Object.keys(body).some((key) => key !== "provider" && key !== "skipped") || !("provider" in body) || typeof body.provider !== "string" || !("skipped" in body) || typeof body.skipped !== "boolean" || !Object.hasOwn(loadStudioPack().code.providerData.records, body.provider) || !STUDIO_KEY_PROVIDERS.includes(body.provider)) throw new HttpError(400, "invalid_payload");
    await studioSetupSkip(deps.db, accountId, body.provider, body.skipped);
    ctx.json(200, await view(accountId, use));
   },
  },
 ];
}
