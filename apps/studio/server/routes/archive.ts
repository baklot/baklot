import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import {
  archiveStudioProduction, readStudioArchivedView, restoreStudioProduction, StudioArchiveRefused,
} from "../../../../packages/pipeline/src/hosted/studio/production-archive.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";
const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;


function productionIdOf(ctx: StudioContext): string {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  return productionId;
}

function requireEmptyBody(ctx: StudioContext): void {
  const body = ctx.readJson();
  if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 0) {
    throw new HttpError(400, "invalid_body");
  }
}

export function archiveRoutes(rt: StudioRuntime): StudioRouteModule {
  return [
    {
      method: "GET", path: "/api/studio/archived", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        if (session.standing !== "owner") throw new HttpError(404, "not_found");
        ctx.json(200, await readStudioArchivedView(rt, session.accountId, { kind: "person", accountId: session.accountId }));
      },
    },
    ...(["archive", "restore"] as const).map((act) => ({
      method: "POST" as const,
      path: `/api/studio/productions/:id/${act}`,
      bearerRefusalStatus: 401 as const,
      handle: async (ctx: StudioContext) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        if (session.standing !== "owner") throw new HttpError(404, "not_found");
        const productionId = productionIdOf(ctx);
        requireEmptyBody(ctx);
        const address = { accountId: session.accountId, productionId };
        const person = { kind: "person" as const, accountId: session.accountId };
        try {
          if (act === "archive") await archiveStudioProduction(rt, address, person);
          else await restoreStudioProduction(rt, address, person);
          ctx.json(200, { productionId, archived: act === "archive" });
        } catch (error) {
          if (!(error instanceof StudioArchiveRefused)) throw error;
          if (error.code === "not_found") throw new HttpError(404, "not_found");
          // A refusal that names where to resolve it (a request whose answer was not saved) carries its links.
          ctx.json(409, { error: error.code, message: error.message, ...(error.links === undefined ? {} : { links: error.links }) });
        }
      },
    })),
  ];
}
