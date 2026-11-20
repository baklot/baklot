import { createHash } from "node:crypto";
import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import { hasArtifactProductionGrant } from "../../../../packages/pipeline/src/hosted/artifact-grants.ts";
import { StudioAccessRefused, studioAccessOf, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_MEDIA_TYPES } from "../../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaStore } from "../../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioViewMediaDigests } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { readScopedStudioFrame, readScopedStudioStageView } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { StudioStageCallRefused, type StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import type { StudioStageView, StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { parseMediaRange } from "../media-range.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireBrowserSession } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const MEDIA_HEX = /^[a-f0-9]{64}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const WHOLE_BODY_LIMIT = 16 * 1024 * 1024;
const CACHE_TTL_MS = 30_000;
const CACHE_LIMIT = 256;

type MediaRuntime = StudioRuntime & { readonly media?: { readonly store: StudioMediaStore } };
type CacheEntry = { readonly fingerprint: string; readonly expires: number; readonly digests: ReadonlySet<string> };

function notFound(): never {
  throw new HttpError(404, "not_found");
}

async function accessOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<StudioAccess> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) return notFound();
  const account = await rt.db.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${accountId}`);
  if (account?.format !== "studio-account-v1" || typeof account.email !== "string") return notFound();
  return studioAccessOf(rt.db, { accountId, email: account.email }, productionId);
}

async function optionsOf(rt: StudioRuntime, access: StudioAccess, ctx: StudioContext): Promise<StudioStageViewOptions> {
  const [agentGrants, passkey] = await Promise.all([
    listAgentGrants({ db: rt.db }, access.address.accountId), hasStudioPasskey(rt.db, access.person.accountId),
  ]);
  const requested = ctx.url.searchParams.get("tz") ?? "";
  return { reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants }, hasPasskey: passkey !== false,
    timeZone: TIME_ZONE.test(requested) ? requested : "UTC" };
}

/** Mount with the same runtime and media store as the stage routes. */
export function studioMediaRoutes(rt: MediaRuntime): StudioRouteModule {
  const cache = new Map<string, CacheEntry>();
  const ownerAgentGrants = (accountId: string) => listAgentGrants({ db: rt.db }, accountId);
  function digestsOf(access: StudioAccess, stageId: StageId, view: Pick<StudioStageView, "made">): ReadonlySet<string> {
    const key = JSON.stringify([access.person.accountId, access.address.accountId, access.address.productionId, stageId]);
    const fingerprint = createHash("sha256").update(JSON.stringify(view.made)).digest("hex");
    const now = (rt.clock ?? Date.now)();
    const cached = cache.get(key);
    if (cached !== undefined && cached.expires > now && cached.fingerprint === fingerprint) {
      cache.delete(key);
      cache.set(key, cached);
      return cached.digests;
    }
    const digests = studioViewMediaDigests(view);
    cache.delete(key);
    cache.set(key, { fingerprint, expires: now + CACHE_TTL_MS, digests });
    if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    return digests;
  }

  return [{
    method: "GET", path: "/api/studio/productions/:id/stages/:stageId/media/:hex", bearerRefusalStatus: 401,
    handle: async (ctx) => {
      if (ctx.signal.aborted) return;
      const disconnected = Promise.withResolvers<void>();
      const onDisconnect = () => disconnected.resolve();
      ctx.signal.addEventListener("abort", onDisconnect, { once: true });
      const work = (async () => {
        const session = await requireBrowserSession(ctx, { members: true });
        if (ctx.signal.aborted) return;
        try {
          const stage = creativeStationSchema.safeParse(ctx.params["stageId"]);
          const hex = ctx.params["hex"] ?? "";
          if (!stage.success || !MEDIA_HEX.test(hex)) return notFound();
          const stageId = stage.data;
          const access = await accessOf(rt, ctx, session.accountId);
          if (ctx.signal.aborted) return;
          const options = await optionsOf(rt, access, ctx);
          if (ctx.signal.aborted) return;
          if (access.viewer.kind === "member") {
            const frame = await readScopedStudioFrame(rt, access, options, ownerAgentGrants);
            if (ctx.signal.aborted) return;
            if (!frame.phases.some((phase) => phase.stages.some((item) => item.id === stageId))) return notFound();
          }
          const view = await readScopedStudioStageView(rt, access, stageId, options, ownerAgentGrants);
          if (ctx.signal.aborted) return;
          const digest = `sha256:${hex}`;
          if (!digestsOf(access, stageId, view).has(digest)) return notFound();
          const store = rt.media?.store;
          if (store === undefined) return notFound();
          const requireMemberGrant = async () => {
            if (access.viewer.kind === "member" && !await rt.db.transaction((tx) =>
              hasArtifactProductionGrant(tx, access.address.accountId, digest, access.address.productionId))) return notFound();
          };
          await requireMemberGrant();
          const media = await store.stat(access.address, digest);
          if (ctx.signal.aborted) return;
          if (media === null || !STUDIO_MEDIA_TYPES.some((type) => type === media.mediaType)) return notFound();
          const assertCurrent = async () => {
            const current = await readScopedStudioStageView(rt, access, stageId, options, ownerAgentGrants);
            if (!digestsOf(access, stageId, current).has(digest)) return notFound();
            const currentSession = await requireBrowserSession(ctx, { members: true });
            if (currentSession.accountId !== session.accountId) throw new HttpError(401, "unauthenticated");
            await requireMemberGrant();
            const stored = await store.stat(access.address, digest);
            if (stored === null || stored.bytes !== media.bytes || stored.mediaType !== media.mediaType) return notFound();
          };
          if (ctx.signal.aborted) return;
          const header = ctx.headers.range;
          const range = Array.isArray(header) ? "invalid" : parseMediaRange(header, media.bytes);
          if (range === "invalid") {
            await assertCurrent();
            if (ctx.signal.aborted) return;
            ctx.send(416, { "content-range": `bytes */${media.bytes}`, "cache-control": "private, no-store" }, "");
            return;
          }
          if (range === null && media.bytes > WHOLE_BODY_LIMIT) {
            await assertCurrent();
            if (ctx.signal.aborted) return;
            ctx.json(416, { error: "range_required" }, { "content-range": `bytes */${media.bytes}` });
            return;
          }
          const selected = range ?? { start: 0, end: media.bytes - 1 };
          const bytes = await store.readRange(access.address, digest, selected, ctx.signal);
          if (ctx.signal.aborted) return;
          if (bytes === null || bytes.byteLength !== selected.end - selected.start + 1) return notFound();
          await assertCurrent();
          if (ctx.signal.aborted) return;
          ctx.send(range === null ? 200 : 206, {
            "content-type": media.mediaType,
            "content-length": String(bytes.byteLength),
            "accept-ranges": "bytes",
            "cache-control": "private, no-store",
            ...(range === null ? {} : { "content-range": `bytes ${selected.start}-${selected.end}/${media.bytes}` }),
          }, bytes);
        } catch (error) {
          if (error instanceof StudioAccessRefused
            || (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio"))
            || (error instanceof StudioStageCallRefused && (error.code === "not_found" || error.code === "not_eligible"))) return notFound();
          if (error instanceof StudioStageCallRefused && error.code === "view_changed") throw new HttpError(409, "view_changed");
          throw error;
        }
      })();
      try { await Promise.race([work, disconnected.promise]); }
      finally { ctx.signal.removeEventListener("abort", onDisconnect); }
    },
  }];
}
