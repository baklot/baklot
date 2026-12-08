import { studioAccessOf, StudioAccessRefused } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioDigest, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { chooseProgramLoudness, StudioLoudnessRefused } from "../../../../packages/pipeline/src/hosted/studio/editorial/loudness.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readScopedStudioStageView, scopedStudioTimelineOptions } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { readStudioStageCallView } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireSignedInWrite } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const STATUS = { not_an_owner: 403, view_changed: 409, loudness_fixed: 409, invalid_standard: 400, policy_busy: 409 } as const;

/** The owner's policy choice, guarded by the same projection and work epoch as other stage writes. */
export function loudnessRoutes(rt: StudioRuntime): StudioRouteModule {
  return [{ method: "POST", path: "/api/studio/productions/:id/loudness", bearerRefusalStatus: 401, handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx, { members: true });
    try {
      const productionId = ctx.params["id"] ?? "";
      if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
      const account = await rt.db.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${session.accountId}`);
      if (account?.format !== "studio-account-v1" || typeof account.email !== "string") throw new HttpError(404, "not_found");
      const access = await studioAccessOf(rt.db, { accountId: session.accountId, email: account.email }, productionId);
      if (access.viewer.kind !== "owner") throw new HttpError(403, "not_an_owner");
      // An imported production is a frozen artifact: only a studio production takes a policy change. studioProductionOf is the choke point the
      // other studio write routes use (a miss and an import both answer 404, as work/again does), and it runs before any view is read.
      try { await studioProductionOf(rt.db, access.address); }
      catch (error) { if (error instanceof StudioViewRefused) throw new HttpError(404, "not_found"); throw error; }
      const raw = ctx.readJson();
      if (raw === null || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => key !== "viewDigest" && key !== "standard")) throw new HttpError(400, "invalid_body");
      const body = raw as Record<string, unknown>;
      if (typeof body.viewDigest !== "string" || body.viewDigest.length < 1 || body.viewDigest.length > 2000) throw new HttpError(400, "invalid_body");
      if (typeof body.standard !== "string" || body.standard.length === 0 || body.standard.length > 200) throw new HttpError(400, "invalid_standard");
      const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, access.address.accountId), hasStudioPasskey(rt.db, access.person.accountId)]);
      const requested = ctx.url.searchParams.get("tz") ?? "";
      const options = scopedStudioTimelineOptions(rt, access, { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone: TIME_ZONE.test(requested) ? requested : "UTC" });
      const before = await readStudioStageCallView(rt, access.address, access.person, "mix", options);
      const page = await readScopedStudioStageView(rt, access, "mix", options, (accountId) => listAgentGrants({ db: rt.db }, accountId));
      const after = await readStudioStageCallView(rt, access.address, access.person, "mix", options);
      if (before.viewDigest !== after.viewDigest || studioDigest(before.fence) !== studioDigest(after.fence) || page.viewDigest !== body.viewDigest || after.viewDigest !== body.viewDigest) throw new HttpError(409, "view_changed");
      const result = await chooseProgramLoudness(rt, access.address, { person: access.person, viewDigest: after.viewDigest, standard: body.standard, view: after, access });
      ctx.json(200, result);
    } catch (error) {
      if (error instanceof StudioAccessRefused) throw new HttpError(404, "not_found");
      if (error instanceof StudioLoudnessRefused) throw new HttpError(STATUS[error.code], error.code);
      throw error;
    }
  } }];
}
