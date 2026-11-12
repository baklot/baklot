import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { createStudioProduction, studioHomeList, studioNewView, studioPagesView, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { StudioViewRefused, type StudioViewRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";

/** A production id is `studio-` and base32 (front-door.ts). Anything else is not an id and never reaches a store path. */
const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;

const REFUSAL_STATUS: Record<StudioViewRefusalCode, number> = {
  invalid_input: 400,
  forbidden: 403,
  not_found: 404,
  not_studio: 404,
  conflict: 409,
  unsupported_in_m1: 409,
};

/**
 * The studio routes of Phase D, milestone M1. The account is the session's and is never read from the request: every read
 * and write is addressed to it, so a production of another account answers 404 exactly as a miss does. A state-changing
 * route checks the Origin and the CSRF token before it reads its body or writes (L69).
 */
export function studioRoutes(rt: StudioRuntime): StudioRouteModule {
  return [
    {
      method: "GET",
      path: "/api/studio/home",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx);
        ctx.json(200, await studioHomeList(rt, session.accountId));
      },
    },
    {
      method: "GET",
      path: "/api/studio/new",
      handle: async (ctx) => {
        await requireBrowserSession(ctx);
        ctx.json(200, studioNewView());
      },
    },
    {
      method: "POST",
      path: "/api/studio/productions",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        const body = createBodyOf(ctx);
        const person: StudioPerson = { kind: "person", accountId: session.accountId };
        const created = await refusals(() => createStudioProduction(rt, { accountId: session.accountId, person, title: body.title, createToken: body.createToken }));
        ctx.json(200, { productionId: created.productionId });
      },
    },
    {
      method: "GET",
      path: "/api/studio/productions/:id/pages",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx);
        const productionId = ctx.params["id"] ?? "";
        if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
        const address: StudioAddress = { accountId: session.accountId, productionId };
        const person: StudioPerson = { kind: "person", accountId: session.accountId };
        ctx.json(200, await refusals(() => studioPagesView(rt, address, person)));
      },
    },
  ];
}

function createBodyOf(ctx: StudioContext): { readonly title: string; readonly createToken: string } {
  const body: unknown = ctx.readJson();
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "invalid_body");
  const title: unknown = Reflect.get(body, "title");
  const createToken: unknown = Reflect.get(body, "createToken");
  if (typeof title !== "string" || typeof createToken !== "string") throw new HttpError(400, "invalid_body");
  return { title, createToken };
}

/** Maps a view refusal to its status. A production that is not a studio one answers as a miss, so nothing is disclosed. */
async function refusals<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof StudioViewRefused) {
      throw new HttpError(REFUSAL_STATUS[error.code], error.code === "not_studio" ? "not_found" : error.code);
    }
    throw error;
  }
}
