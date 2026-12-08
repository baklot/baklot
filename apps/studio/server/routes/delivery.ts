import { deserializeOtio } from "../../../../packages/assembly/src/otio/convert.ts";
import { validateCurrentDeliveryManifest } from "../../../../packages/core/src/studio/documents/delivery-manifest.ts";
import { validateStudioPointer } from "../../../../packages/core/src/studio/revision.ts";
import { StateConflict } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { assertStudioAccessCurrent, studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioArtifactPointerPath, studioDigest, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioMemberHandoffTimeline } from "../../../../packages/pipeline/src/hosted/studio/delivery/handoff.ts";
import { mintStudioDeliveryLink, openStudioDeliveryLink, stopStudioDeliveryLink, StudioDeliveryRefused, type StudioDeliveryRefusal } from "../../../../packages/pipeline/src/hosted/studio/delivery/links.ts";
import { advanceStudioDeliveryWork, readLatestStudioDeliveryWork } from "../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioWorkFence, StudioWorkStopped, type StudioWorkFence } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { readScopedStudioFrame, scopedStudioTimelineOptions } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireBrowserSession, requireSignedInWrite, type LiveSession } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const REVISION = /^[1-9][0-9]{0,8}$/;
/** The handoff's timeline file is read whole; a larger one is not served. */
const TIMELINE_MAX_BYTES = 16 * 1024 * 1024;

async function accessOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<StudioAccess> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  const account = await rt.db.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${accountId}`);
  if (account?.format !== "studio-account-v1" || typeof account.email !== "string") throw new HttpError(404, "not_found");
  try {
    return await studioAccessOf(rt.db, { accountId, email: account.email }, productionId);
  } catch (error) {
    if (error instanceof StudioAccessRefused && error.code === "not_found") throw new HttpError(404, "not_found");
    throw error;
  }
}

const LINK_ID = /^link_[0-9a-f]{24}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
/** The longest address a signer may hand back. A signed storage address is a few hundred characters; anything longer is not one. */
const LOCATION_MAX = 8192;
const LINK_STOPPED = "This link has stopped working. Make a new one.";
/** What the studio answers for each refusal of the links engine. A link that stopped or expired is gone (410); a studio with no signer is unavailable (503), not the caller's fault. */
const REFUSAL_STATUS: Readonly<Record<StudioDeliveryRefusal, number>> = {
  not_found: 404, not_released: 409, release_moved: 409, file_not_released: 409, file_unverified: 409, signer_unavailable: 503,
  link_limit: 409, link_stopped: 410, export_running: 409, nothing_to_make_again: 409,
};

/** The production the session's own account holds, and its fence. Another account's production and an archived one are not found. */
async function ownedProduction(rt: StudioRuntime, address: StudioAddress): Promise<StudioWorkFence> {
  try {
    await studioProductionOf(rt.db, address);
  } catch (error) {
    if (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio")) throw new HttpError(404, "not_found");
    throw error;
  }
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state === "archived") throw new HttpError(404, "not_found");
  return fence;
}

function productionIdOf(ctx: StudioContext): string {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  return productionId;
}

function bodyOf(ctx: StudioContext, keys: readonly string[]): Record<string, unknown> {
  const value = ctx.readJson();
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).some((key) => !keys.includes(key))) throw new HttpError(400, "invalid_body");
  return value as Record<string, unknown>;
}

function textOf(value: unknown, limit: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > limit) throw new HttpError(400, "invalid_body");
  return value;
}

/** The person's zone, which the lines use only for the day and the time. A zone the studio does not know reads as UTC. */
function timeZoneOf(ctx: StudioContext, body: Readonly<Record<string, unknown>>): string {
  const requested = body["tz"] ?? ctx.url.searchParams.get("tz") ?? "";
  return typeof requested === "string" && TIME_ZONE.test(requested) ? requested : "";
}

function personOf(session: LiveSession): { readonly kind: "person"; readonly accountId: string } {
  return { kind: "person", accountId: session.accountId };
}

/** The stage's view as this person reads it now, which is what a `viewDigest` in a request names. */
async function viewOf(rt: StudioRuntime, session: LiveSession, address: StudioAddress, stageId: "destinations" | "archive", timeZone: string) {
  const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, session.accountId), hasStudioPasskey(rt.db, session.accountId)]);
  const options: StudioStageViewOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone };
  return readStudioStageView(rt, address, personOf(session), stageId, options);
}

/** A refusal of the links engine, the work engine or a stage view as the HttpError its caller reads. Anything else is not a refusal and comes back as it is. */
function refusal(error: unknown): unknown {
  if (error instanceof HttpError) return error;
  if (error instanceof StudioDeliveryRefused) return new HttpError(REFUSAL_STATUS[error.code], error.code);
  if (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio")) return new HttpError(404, "not_found");
  if ((error instanceof StudioStageCallRefused && error.code === "view_changed") || (error instanceof StateConflict && error.message === "view_changed")) return new HttpError(409, "view_changed");
  if (error instanceof StateConflict && error.message === "export_running") return new HttpError(409, "export_running");
  return error;
}

function zoned(options: Intl.DateTimeFormatOptions, timeZone: string): Intl.DateTimeFormat {
  try { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: timeZone || "UTC" }); }
  catch { return new Intl.DateTimeFormat("en-GB", { ...options, timeZone: "UTC" }); }
}

/** The words after a link is made (3.7): until when it works, and for whom. */
function madeLine(expiresAt: string, timeZone: string): string {
  const end = new Date(expiresAt);
  return `This link works until ${zoned({ hour: "2-digit", minute: "2-digit", hourCycle: "h23" }, timeZone).format(end)} on ${zoned({ day: "numeric", month: "long" }, timeZone).format(end)}. It opens only for you, signed in to the studio.`;
}

/** The anchor a browser follows (Accept: text/html) gets a page; a script's fetch gets the JSON refusal. */
function wantsPage(ctx: StudioContext): boolean {
  return String(ctx.headers.accept ?? "").includes("text/html");
}

/** What a stopped, expired or unknown link shows a browser that followed its Download anchor: the sentence, and the way back to Destinations. No script, no style. */
function stoppedPage(productionId: string): string {
  const back = PRODUCTION_ID.test(productionId) ? `/studio/${productionId}/destinations` : "/";
  return `<!doctype html>\n<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${LINK_STOPPED}</title></head><body><main><p>${LINK_STOPPED}</p><p><a href="${back}">Back to Destinations</a></p></main></body></html>\n`;
}

/** The signer's address is the only place a download redirects to. It must be a plain web address; anything else is a signer that is not working. */
function downloadLocation(url: unknown): string {
  if (typeof url !== "string" || url.length === 0 || url.length > LOCATION_MAX || /[\u0000-\u0020\u007f-\u009f]/.test(url)) throw new HttpError(503, "signer_unavailable");
  let parsed: URL;
  try { parsed = new URL(url); } catch { throw new HttpError(503, "signer_unavailable"); }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new HttpError(503, "signer_unavailable");
  return url;
}

/** The delivery routes: Make again, the handoff's timeline file, the owner's download links and their audit exports. */
export function studioDeliveryRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: StudioRouteModule = [
    {
      method: "POST", path: "/api/studio/productions/:id/delivery/again",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        const productionId = ctx.params["id"] ?? "";
        if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
        const address = { accountId: session.accountId, productionId };
        try {
          await studioProductionOf(rt.db, address);
          const fence = await readStudioWorkFence(rt.db, address);
          if (fence.state === "archived") throw new HttpError(404, "not_found");
          if (fence.state === "paused") throw new StudioWorkStopped(fence);
          const value = ctx.readJson();
          if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "invalid_body");
          const body = value as Record<string, unknown>;
          if (Object.keys(body).some((key) => !["stageId", "viewDigest", "workId", "tz"].includes(key))
            || (body["stageId"] !== "master-spec" && body["stageId"] !== "package" && body["stageId"] !== "archive")
            || typeof body["viewDigest"] !== "string" || body["viewDigest"].length === 0 || body["viewDigest"].length > 2000
            || typeof body["workId"] !== "string" || !/^dw_[0-9a-f]{64}$/.test(body["workId"])
            || (body["tz"] !== undefined && typeof body["tz"] !== "string")) throw new HttpError(400, "invalid_body");
          const requestedZone = body["tz"] ?? ctx.url.searchParams.get("tz") ?? "";
          const timeZone = typeof requestedZone === "string" && /^[A-Za-z0-9_+\-/]{1,64}$/.test(requestedZone) ? requestedZone : "";
          const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, session.accountId), hasStudioPasskey(rt.db, session.accountId)]);
          const options: StudioStageViewOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone };
          const person = { kind: "person" as const, accountId: session.accountId };
          const stageId = body["stageId"];
          const view = await readStudioStageView(rt, address, person, stageId, options);
          if (view.viewDigest !== body["viewDigest"] || view.delivery?.again?.workId !== body["workId"]) throw new HttpError(409, "view_changed");
          const [workId] = await advanceStudioDeliveryWork(rt, address, { kind: "again", person, stageId }, { expectedEpoch: fence.epoch, expectedWorkId: body["workId"] });
          if (workId === undefined) throw new HttpError(409, "view_changed");
          ctx.json(200, { workId });
        } catch (error) {
          throw refusal(error);
        }
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/delivery/links",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        const address = { accountId: session.accountId, productionId: productionIdOf(ctx) };
        try {
          await ownedProduction(rt, address);
          const body = bodyOf(ctx, ["stageId", "viewDigest", "file", "tz"]);
          const stageId = body["stageId"];
          if (stageId !== "destinations" && stageId !== "archive") throw new HttpError(400, "invalid_body");
          const viewDigest = textOf(body["viewDigest"], 2000), file = textOf(body["file"], 300), timeZone = timeZoneOf(ctx, body);
          if ((await viewOf(rt, session, address, stageId, timeZone)).viewDigest !== viewDigest) throw new HttpError(409, "view_changed");
          const { link, path } = await mintStudioDeliveryLink(rt, address, { person: personOf(session), fileKey: file });
          ctx.json(200, { linkId: link.linkId, path, expiresAt: link.expiresAt, line: madeLine(link.expiresAt, timeZone) });
        } catch (error) {
          throw refusal(error);
        }
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/delivery/links/:linkId",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx);
        const productionId = ctx.params["id"] ?? "";
        try {
          const linkId = ctx.params["linkId"] ?? "";
          if (!PRODUCTION_ID.test(productionId) || !LINK_ID.test(linkId)) throw new HttpError(404, "not_found");
          const address = { accountId: session.accountId, productionId };
          await ownedProduction(rt, address);
          const { url } = await openStudioDeliveryLink(rt, address, { linkId });
          ctx.send(302, { location: downloadLocation(url), "cache-control": "private, no-store", "referrer-policy": "no-referrer" }, "");
        } catch (error) {
          const refused = refusal(error);
          if (refused instanceof HttpError && (refused.status === 404 || refused.status === 410) && wantsPage(ctx)) {
            ctx.send(refused.status, { "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" }, stoppedPage(productionId));
            return;
          }
          throw refused;
        }
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/delivery/links/:linkId/stop",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        const address = { accountId: session.accountId, productionId: productionIdOf(ctx) };
        try {
          await ownedProduction(rt, address);
          bodyOf(ctx, []);
          const linkId = ctx.params["linkId"] ?? "";
          if (!LINK_ID.test(linkId)) throw new HttpError(404, "not_found");
          const stopped = await stopStudioDeliveryLink(rt, address, { person: personOf(session), linkId });
          if (stopped.revoked === null) throw new Error("a stopped link carries no stop");
          ctx.json(200, { linkId: stopped.linkId, stoppedAt: stopped.revoked.at });
        } catch (error) {
          throw refusal(error);
        }
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/delivery/exports",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        const address = { accountId: session.accountId, productionId: productionIdOf(ctx) };
        try {
          const fence = await ownedProduction(rt, address);
          if (fence.state === "paused") throw new StudioWorkStopped(fence);
          const body = bodyOf(ctx, ["viewDigest", "tz"]);
          const viewDigest = textOf(body["viewDigest"], 2000);
          if ((await viewOf(rt, session, address, "archive", timeZoneOf(ctx, body))).viewDigest !== viewDigest) throw new HttpError(409, "view_changed");
          // The request is named by the view it was made from: the same view asked twice is one export, and a changed view is a new request.
          const requestId = studioDigest({ auditExportOf: viewDigest });
          await advanceStudioDeliveryWork(rt, address, { kind: "request", person: personOf(session), exportOf: "archive", requestId }, { expectedEpoch: fence.epoch });
          const queued = await readLatestStudioDeliveryWork(rt.db, address, "export");
          if (queued === null || queued.startedBy.kind !== "request" || queued.startedBy.id !== requestId) throw new HttpError(409, "view_changed");
          ctx.json(200, { workId: queued.workId });
        } catch (error) {
          throw refusal(error);
        }
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/delivery/timeline/:revision",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        const revision = ctx.params["revision"] ?? "";
        if (!REVISION.test(revision)) throw new HttpError(404, "not_found");
        const access = await accessOf(rt, ctx, session.accountId);
        if (rt.media === undefined) throw new HttpError(404, "not_found");
        if (access.viewer.kind === "member") {
          const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, access.address.accountId), hasStudioPasskey(rt.db, access.person.accountId)]);
          const options: StudioStageViewOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone: "UTC" };
          const frame = await readScopedStudioFrame(rt, access, scopedStudioTimelineOptions(rt, access, options), (accountId) => listAgentGrants({ db: rt.db }, accountId));
          if (!frame.phases.some((phase) => phase.stages.some((stage) => stage.id === "package"))) throw new HttpError(404, "not_found");
        }
        const manifest = await readStudioArtifact(rt.db, { ...access.address, artifactId: "delivery-manifest", revision: Number(revision) });
        if (access.viewer.kind === "member" && manifest !== null && manifest.pointer.revision !== Number(revision)) throw new HttpError(404, "not_found");
        const checked = manifest?.content === null || manifest === null ? null : validateCurrentDeliveryManifest(manifest.content);
        if (checked === null || !checked.valid) throw new HttpError(404, "not_found");
        const stored = await rt.media.store.stat(access.address, checked.value.handoff.contentDigest);
        if (stored === null || stored.bytes < 1 || stored.bytes > TIMELINE_MAX_BYTES) throw new HttpError(404, "not_found");
        const bytes = await rt.media.store.readRange(access.address, stored.digest, { start: 0, end: stored.bytes - 1 }, ctx.signal);
        if (bytes === null || bytes.byteLength !== stored.bytes) throw new HttpError(404, "not_found");
        let response: string | Uint8Array = bytes;
        if (access.viewer.kind === "member") {
          try {
            response = JSON.stringify(studioMemberHandoffTimeline(deserializeOtio(new TextDecoder("utf-8", { fatal: true }).decode(bytes))));
          } catch {
            throw new HttpError(404, "not_found");
          }
          try {
            await rt.db.transaction(async (tx) => {
              await assertStudioAccessCurrent(tx, access);
              const pointer = validateStudioPointer(await tx.get(studioArtifactPointerPath(access.address.accountId, access.address.productionId, "delivery-manifest")));
              if (!pointer.valid || pointer.value.artifactId !== "delivery-manifest" || pointer.value.type !== "delivery-manifest"
                || pointer.value.revision !== Number(revision) || pointer.value.digest !== manifest!.pointer.digest) throw new HttpError(404, "not_found");
            });
          } catch (error) {
            if (error instanceof StudioAccessRefused) throw new HttpError(404, "not_found");
            throw error;
          }
        }
        ctx.send(200, { "content-type": "application/json", "cache-control": "private, no-store" }, response);
      },
    },
  ];
  return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
