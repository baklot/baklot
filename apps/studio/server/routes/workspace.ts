import { StudioAccessRefused, studioAccessOf, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import type { StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { readStudioTeam } from "../../../../packages/pipeline/src/hosted/studio/team.ts";
import { StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { isStudioCheckpoint, readStudioCheckpoint, readStudioProductionSettings } from "../../../../packages/pipeline/src/hosted/studio/workspace.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { requireBrowserSession } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

/** A refused read answers `not_found` and nothing else: a page the person may not read is a page that does not exist. */
async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof StudioAccessRefused || (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio"))) {
      throw new HttpError(404, "not_found");
    }
    throw error;
  }
}

async function accessOf(rt: StudioRuntime, ctx: StudioContext, session: { readonly accountId: string; readonly email: string }): Promise<StudioAccess> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  return studioAccessOf(rt.db, session, productionId);
}

function timeZoneOf(ctx: StudioContext): string {
  const requested = ctx.url.searchParams.get("tz") ?? "";
  return TIME_ZONE.test(requested) ? requested : "UTC";
}

/**
 * Team, Production settings and the three Checkpoints (L-K 4.3 and 4.5). Every route is a read for the owner or a delegate:
 * any other member, and anyone outside the production, is answered 404. Removing someone and inviting them are the invitation
 * routes', and neither is repeated here, so this module writes nothing.
 */
export function studioWorkspaceRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: StudioRouteModule = [
    {
      method: "GET", path: "/api/studio/productions/:id/team",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          ctx.json(200, await readStudioTeam(rt.db, access, timeZoneOf(ctx)));
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/settings",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          ctx.json(200, await readStudioProductionSettings(rt.db, access));
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/checkpoints/:checkpoint",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const checkpoint = ctx.params["checkpoint"] ?? "";
          if (!isStudioCheckpoint(checkpoint)) throw new HttpError(404, "not_found");
          const access = await accessOf(rt, ctx, session);
          const agentGrants = await listAgentGrants({ db: rt.db }, access.address.accountId);
          const options: StudioStageViewOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: true, timeZone: timeZoneOf(ctx) };
          ctx.json(200, await readStudioCheckpoint(rt, access, checkpoint, options, (accountId) => listAgentGrants({ db: rt.db }, accountId)));
        });
      },
    },
  ];
  return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
