import { localIdSchema } from "../../../../packages/core/src/studio/common.ts";
import { assertStudioAccessCurrent, studioAccessOf, StudioAccessRefused } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioOwnerShots } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { requireBrowserSession } from "../session.ts";

/** No price, shot identity or existence is returned unless this session owns the production. */
export function studioShotsRoutes(rt: StudioRuntime): StudioRouteModule {
  const handle = async (ctx: StudioContext) => {
    const session = await requireBrowserSession(ctx, { members: true });
    const shotId = ctx.params["shotId"];
    if (shotId !== undefined && !localIdSchema.safeParse(shotId).success) throw new HttpError(404, "not_found");
    try {
      const access = await studioAccessOf(rt.db, session, ctx.params["id"] ?? "");
      if (access.viewer.kind !== "owner") throw new HttpError(404, "not_found");
      const agentGrants = await listAgentGrants({ db: rt.db }, access.address.accountId);
      const options = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: false, timeZone: "UTC" };
      const query = shotId === undefined ? { filter: ctx.url.searchParams.get("filter") === "waiting" ? "waiting" as const : "all" as const } : { shotId };
      const view = await readStudioOwnerShots(rt, access.address, access.person, options, query);
      await rt.db.transaction((tx) => assertStudioAccessCurrent(tx, access));
      if (!ctx.signal.aborted) ctx.json(200, view);
    } catch (error) {
      if (error instanceof StudioAccessRefused || error instanceof StudioViewRefused && ["not_found", "not_studio"].includes(error.code)) throw new HttpError(404, "not_found");
      if (error instanceof StudioStageCallRefused && error.code === "view_changed") throw new HttpError(409, "view_changed");
      throw error;
    }
  };
  return [
    { method: "GET", path: "/api/studio/productions/:id/shots", bearerRefusalStatus: 401, handle },
    { method: "GET", path: "/api/studio/productions/:id/shots/:shotId", bearerRefusalStatus: 401, handle },
  ];
}
