import { studioKind } from "../../../../packages/core/src/kinds-of-work.ts";
import { studioPriceIndexView, type StudioPriceIndexOptions } from "../../../../packages/pipeline/src/hosted/studio/price-index.ts";
import { studioUseFromQuery } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import type { StudioServerDeps } from "../deps.ts";
import { HttpError, type StudioRouteModule } from "../http.ts";
import { studioReferenceQuotes } from "../reference-quotes.ts";
import { studioRouteHoldOf } from "../route-holds.ts";
import { requireBrowserSession } from "../session.ts";

/** Price facts and credentials are visible only to an account owner. */
export function priceRoutes(deps: StudioServerDeps, overrides: Partial<StudioPriceIndexOptions> = {}): StudioRouteModule {
 return [{ method: "GET", path: "/api/studio/account/prices", bearerRefusalStatus: 401, handle: async (ctx) => {
  const session = await requireBrowserSession(ctx, { members: true });
  if (session.standing !== "owner") throw new HttpError(404, "not_found");
  const kind = studioKind(ctx.url.searchParams.get("kind") ?? "");
  const rawUse = ctx.url.searchParams.get("use");
  const use = rawUse === null ? "commercial" : studioUseFromQuery(rawUse);
  if (kind === null || use === null) throw new HttpError(400, "invalid_payload");
  ctx.json(200, await studioPriceIndexView(deps.db, session.accountId, kind.id, use, {
   quotes: studioReferenceQuotes(deps, session.accountId), holdOf: studioRouteHoldOf, now: deps.clock.now(), ...overrides,
  }));
 } }];
}
