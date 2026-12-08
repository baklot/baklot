import type { StateTransaction } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import {
  archiveStudioProduction, pauseStudioProduction, readStudioArchivedView, restoreStudioProduction, StudioArchiveRefused,
} from "../../../../packages/pipeline/src/hosted/studio/production-archive.ts";
import { readStudioResumeView, resumeStudioProduction, StudioResumeRefused } from "../../../../packages/pipeline/src/hosted/studio/production-resume.ts";
import { studioExactMoney } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioResumePage, StudioResumeReply } from "../../web/api.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { accountPath, type StudioAccountRecord } from "../identity.ts";
import { studioOwnerActOptions } from "../limits.ts";
import { requireBrowserSession, requireSignedInWrite, sessionCookieName, sessionPath, sessionTokenOf, type StudioSessionRecord } from "../session.ts";
const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const HOLD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const PREVIEW_DIGEST = /^sha256:[0-9a-f]{64}$/;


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

/**
 * Resume takes exactly the hold and the preview the owner read: no account, price or anything else from the request. The one addition is
 * `deferPlanUpdate: true`, sent only when the owner chose to resume without updating a plan that does not compile.
 */
function resumeBody(ctx: StudioContext): { readonly holdId: string; readonly previewDigest: string; readonly deferPlanUpdate?: true } {
  const body = ctx.readJson();
  if (body === null || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "invalid_body");
  const fields = body as Readonly<Record<string, unknown>>;
  const keys = Object.keys(fields).sort();
  const holdId = fields["holdId"];
  const previewDigest = fields["previewDigest"];
  const deferring = keys.length === 3 && keys[0] === "deferPlanUpdate" && keys[1] === "holdId" && keys[2] === "previewDigest" && fields["deferPlanUpdate"] === true;
  const plain = keys.length === 2 && keys[0] === "holdId" && keys[1] === "previewDigest";
  if ((!deferring && !plain) || typeof holdId !== "string" || !HOLD_ID.test(holdId) || typeof previewDigest !== "string" || !PREVIEW_DIGEST.test(previewDigest)) {
    throw new HttpError(400, "invalid_body");
  }
  return deferring ? { holdId, previewDigest, deferPlanUpdate: true } : { holdId, previewDigest };
}

/** A refused Resume read or press: a production that is not the owner's is not found; the rest answer 409 with words and links. */
function resumeRefusal(ctx: StudioContext, error: unknown): void {
  if (!(error instanceof StudioResumeRefused)) throw error;
  if (error.code === "not_found") throw new HttpError(404, "not_found");
  ctx.json(409, { error: error.code, message: error.message, ...(error.links.length === 0 ? {} : { links: error.links }) });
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
    ...(["archive", "restore", "pause"] as const).map((act) => ({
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
        const checkOwner = (await studioOwnerActOptions(ctx.deps, session)).ownerFence;
        if (checkOwner === undefined) throw new Error("the owner fence is missing");
        const ownerFence = (tx: StateTransaction) => checkOwner(tx, session.accountId, person);
        try {
          if (act === "pause") {
            const result = await pauseStudioProduction(rt, address, person, ownerFence);
            ctx.json(200, { productionId, paused: true, changed: result.changed });
          } else {
            if (act === "archive") await archiveStudioProduction(rt, address, person, ownerFence);
            else await restoreStudioProduction(rt, address, person, ownerFence);
            ctx.json(200, { productionId, archived: act === "archive" });
          }
        } catch (error) {
          if (!(error instanceof StudioArchiveRefused)) throw error;
          if (error.code === "not_found") throw new HttpError(404, "not_found");
          // A refusal that names where to resolve it (a request whose answer was not saved) carries its links.
          const message = act !== "pause" || error.links !== undefined ? error.message
            : error.code === "busy" ? "The production isn't ready to pause."
              : "Pause is unavailable right now.";
          ctx.json(409, { error: error.code, message, ...(error.links === undefined ? {} : { links: error.links }) });
        }
      },
    })),
    // Review waiting work: the owner's read of a paused production's held work, its spend and what is left to reserve,
    // with the amounts in the studio's money words. A read never writes, and it never calls a provider or a dispatcher.
    {
      method: "GET", path: "/api/studio/productions/:id/resume", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        if (session.standing !== "owner") throw new HttpError(404, "not_found");
        const token = sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config));
        if (token === undefined) throw new HttpError(401, "unauthenticated");
        const productionId = productionIdOf(ctx);
        const address = { accountId: session.accountId, productionId };
        const person = { kind: "person" as const, accountId: session.accountId };
        const ownerFence = (await studioOwnerActOptions(ctx.deps, session.ownerBinding)).ownerFence;
        if (ownerFence === undefined) throw new Error("the owner fence is missing");
        try {
          const view = await readStudioResumeView(rt, address, person,
            (tx: StateTransaction) => ownerFence(tx, session.accountId, person));
          const page: StudioResumePage = {
            ...view,
            amounts: { spent: studioExactMoney(view.budget.spentMicros), reserved: studioExactMoney(view.budget.reservedMicros), remaining: studioExactMoney(view.budget.remainingMicros) },
          };
          // The snapshot can outlive the session that authorized it. Do not return its contents after revocation.
          const expiresAt = await rt.db.transaction(async (tx) => {
            if (!await ownerFence(tx, session.accountId, person)
              || (await tx.get<StudioAccountRecord>(accountPath(session.accountId)))?.email !== session.email) {
              throw new HttpError(401, "unauthenticated");
            }
            const current = await tx.get<StudioSessionRecord>(sessionPath(token));
            if (!current || !Number.isFinite(current.expiresAt)) throw new HttpError(401, "unauthenticated");
            return current.expiresAt;
          });
          if (ctx.deps.clock.now() >= expiresAt) throw new HttpError(401, "unauthenticated");
          ctx.json(200, page);
        } catch (error) {
          resumeRefusal(ctx, error);
        }
      },
    },
    // Resume: the owner's press, bound to the hold and preview they read. The session, standing and access are checked again
    // inside the committing transaction. The handler starts nothing: work waiting on the hold is picked up by the sweep.
    {
      method: "POST", path: "/api/studio/productions/:id/resume", bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        if (session.standing !== "owner") throw new HttpError(404, "not_found");
        const productionId = productionIdOf(ctx);
        const input = resumeBody(ctx);
        const person = { kind: "person" as const, accountId: session.accountId };
        // Session and standing only: resumeStudioProduction checks the listing and the archive in its own transaction, so
        // an archived production answers 409 archived, and one that is not the owner's answers 404.
        const ownerFence = (await studioOwnerActOptions(ctx.deps, session)).ownerFence;
        if (ownerFence === undefined) throw new Error("the owner fence is missing");
        try {
          const resumed = await resumeStudioProduction(rt, { accountId: session.accountId, productionId }, person, input,
            (tx: StateTransaction) => ownerFence(tx, session.accountId, person));
          const reply: StudioResumeReply = { productionId: resumed.productionId, holdId: resumed.holdId, changed: resumed.changed, ...(resumed.deferred === true ? { deferred: true as const } : {}) };
          ctx.json(200, reply);
        } catch (error) {
          resumeRefusal(ctx, error);
        }
      },
    },
  ];
}
