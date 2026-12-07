import type { StudioGateRelease } from "../../../../packages/core/src/studio/gate-release.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { loadStudioStageRegistry } from "../../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { loadStudioTechniqueRegistry } from "../../../../packages/pipeline/src/hosted/studio/techniques.ts";
import { readStudioTechniqueControls, studioTechniqueView, studioToolsView, studioToolView } from "../../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import { HttpError, type StudioRouteModule } from "../http.ts";
import { requireBrowserSession } from "../session.ts";

/** A process captures the shipped registries once; reads never select an account from a request. */
export function toolsRoutes(release: StudioGateRelease = STUDIO_GATE_RELEASE()): StudioRouteModule {
  const registry = loadStudioTechniqueRegistry();
  const stages = loadStudioStageRegistry();
  const listing = studioToolsView(registry);
  return [
    {
      method: "GET", path: "/api/studio/tools", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        await requireBrowserSession(ctx);
        ctx.json(200, listing);
      },
    },
    {
      method: "GET", path: "/api/studio/tools/:tool", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        await requireBrowserSession(ctx);
        const view = studioToolView(ctx.params.tool ?? "", { registry, stages });
        if (view === null) throw new HttpError(404, "not_found");
        ctx.json(200, view);
      },
    },
    {
      method: "GET", path: "/api/studio/techniques/:technique", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        await requireBrowserSession(ctx);
        const id = ctx.params.technique ?? "";
        if (!Object.hasOwn(registry.byId, id)) throw new HttpError(404, "not_found");
        const controls = await readStudioTechniqueControls(ctx.deps.db, release);
        const view = studioTechniqueView(id, { registry, stages, controls });
        if (view === null) throw new HttpError(404, "not_found");
        ctx.json(200, view);
      },
    },
  ];
}
