import { deserializeOtio } from "../../../../packages/assembly/src/otio/convert.ts";
import { validateCurrentDeliveryManifest } from "../../../../packages/core/src/studio/documents/delivery-manifest.ts";
import { validateStudioPointer } from "../../../../packages/core/src/studio/revision.ts";
import { StateConflict } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { assertStudioAccessCurrent, studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { studioArtifactPointerPath, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { studioMemberHandoffTimeline } from "../../../../packages/pipeline/src/hosted/studio/delivery/handoff.ts";
import { advanceStudioDeliveryWork } from "../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioWorkFence, StudioWorkStopped } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { readScopedStudioFrame, scopedStudioTimelineOptions } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";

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
            || (body["stageId"] !== "master-spec" && body["stageId"] !== "package")
            || typeof body["viewDigest"] !== "string" || body["viewDigest"].length === 0 || body["viewDigest"].length > 2000
            || typeof body["workId"] !== "string" || !/^dw_[0-9a-f]{64}$/.test(body["workId"])
            || (body["tz"] !== undefined && typeof body["tz"] !== "string")) throw new HttpError(400, "invalid_body");
          const requestedZone = body["tz"] ?? ctx.url.searchParams.get("tz") ?? "";
          const timeZone = typeof requestedZone === "string" && /^[A-Za-z0-9_+\-/]{1,64}$/.test(requestedZone) ? requestedZone : "";
          const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, session.accountId), hasStudioPasskey(rt.db, session.accountId)]);
          const options: StudioStageViewOptions = { reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants }, hasPasskey: passkey !== false, timeZone };
          const person = { kind: "person" as const, accountId: session.accountId };
          const stageId = body["stageId"];
          const view = await readStudioStageView(rt, address, person, stageId, options);
          if (view.viewDigest !== body["viewDigest"] || view.delivery?.again?.workId !== body["workId"]) throw new HttpError(409, "view_changed");
          const [workId] = await advanceStudioDeliveryWork(rt, address, { kind: "again", person, stageId }, { expectedEpoch: fence.epoch, expectedWorkId: body["workId"] });
          if (workId === undefined) throw new HttpError(409, "view_changed");
          ctx.json(200, { workId });
        } catch (error) {
          if (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio")) throw new HttpError(404, "not_found");
          if ((error instanceof StudioStageCallRefused && error.code === "view_changed") || (error instanceof StateConflict && error.message === "view_changed")) throw new HttpError(409, "view_changed");
          throw error;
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
