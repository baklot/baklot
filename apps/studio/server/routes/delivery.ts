import { validateCurrentDeliveryManifest } from "../../../../packages/core/src/studio/documents/delivery-manifest.ts";
import { studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readScopedStudioFrame, scopedStudioTimelineOptions } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import type { StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireBrowserSession } from "../session.ts";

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

/** The delivery routes. The handoff's timeline file is the only one built here: the owner and a member who sees the Handoff stage read it. */
export function studioDeliveryRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: StudioRouteModule = [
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
          const options: StudioStageViewOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants }, hasPasskey: passkey !== false, timeZone: "UTC" };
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
        ctx.send(200, { "content-type": "application/json", "cache-control": "private, no-store" }, bytes);
      },
    },
  ];
  return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
