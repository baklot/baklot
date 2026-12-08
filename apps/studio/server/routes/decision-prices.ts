import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import { confirmStudioDecisionPrice, type StudioDecisionCall } from "../../../../packages/pipeline/src/hosted/studio/decision-price.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import type { StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireSignedInWrite } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const DIGEST_MAX_LENGTH = 2000;
const CHOICE_MAX_LENGTH = 300;

/** Status and code only: engine messages never reach a refusal body. */
const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  invalid_body: 400, not_eligible: 403, not_found: 404, not_studio: 404, not_a_decision: 409, not_open: 409, price_changed: 409, view_changed: 409,
};

/**
 * The owner's confirmation of the price of what a member's decision starts (decision-price.ts). Owner session only, signed in, no
 * passkey: confirming a price spends nothing, and the member's passkey decision is what records. The body names the page the owner read
 * and the starts lines it printed, so a page or a price that moved since is refused as `view_changed` or `price_changed`.
 */
export function decisionPriceRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: readonly StudioRoute[] = [{
    method: "POST", path: "/api/studio/productions/:id/stages/:stageId/price",
    // Every studio route refuses an Authorization header with 401 before its handler, body or session check runs (SR-1 N7).
    bearerRefusalStatus: 401,
    handle: async (ctx) => {
      const stage = creativeStationSchema.safeParse(ctx.params["stageId"]);
      if (!stage.success) throw new HttpError(404, "not_found");
      const session = await requireSignedInWrite(ctx);
      try {
        const productionId = ctx.params["id"] ?? "";
        if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
        const address: StudioAddress = { accountId: session.accountId, productionId };
        await studioProductionOf(rt.db, address);
        const fence = await readStudioWorkFence(rt.db, address);
        if (fence.state === "archived") throw new HttpError(404, "not_found");
        const expectedEpoch = (await assertStudioWorkActive(rt.db, address)).epoch;
        const body = bodyOf(ctx);
        const person: StudioPerson = { kind: "person", accountId: session.accountId };
        const options = await optionsOf(rt, session.accountId, body.timeZone);
        ctx.json(200, await confirmStudioDecisionPrice(rt, address, { person, stageId: stage.data, call: body.call, choice: body.choice, viewDigest: body.viewDigest, startsDigest: body.startsDigest, options, expectedEpoch }));
      } catch (error) {
        if (error instanceof StudioStageCallRefused || error instanceof StudioViewRefused) {
          const status = REFUSAL_STATUS[error.code];
          if (status !== undefined) throw new HttpError(status, error.code === "not_studio" ? "not_found" : error.code);
        }
        throw error;
      }
    },
  }];
  return routes;
}

interface Body { readonly viewDigest: string; readonly startsDigest: string; readonly call: StudioDecisionCall; readonly choice: string | null; readonly timeZone: string }

function bodyOf(ctx: StudioContext): Body {
  const value = ctx.readJson();
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "invalid_body");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !["viewDigest", "startsDigest", "call", "choice", "tz"].includes(key))) throw new HttpError(400, "invalid_body");
  const { viewDigest, startsDigest, call, choice, tz } = body;
  if (typeof viewDigest !== "string" || viewDigest.length === 0 || viewDigest.length > DIGEST_MAX_LENGTH) throw new HttpError(400, "invalid_body");
  if (typeof startsDigest !== "string" || startsDigest.length > DIGEST_MAX_LENGTH) throw new HttpError(400, "invalid_body");
  if (call !== "accept" && call !== "send_back" && call !== "choose") throw new HttpError(400, "invalid_body");
  if ((call === "choose") !== (choice !== undefined && choice !== null)) throw new HttpError(400, "invalid_body");
  if (choice !== undefined && choice !== null && (typeof choice !== "string" || choice.length === 0 || choice.length > CHOICE_MAX_LENGTH)) throw new HttpError(400, "invalid_body");
  return { viewDigest, startsDigest, call, choice: typeof choice === "string" ? choice : null, timeZone: typeof tz === "string" && TIME_ZONE.test(tz) ? tz : "" };
}

async function optionsOf(rt: StudioRuntime, accountId: string, timeZone: string): Promise<StudioStageViewOptions> {
  const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, accountId), hasStudioPasskey(rt.db, accountId)]);
  return { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone };
}
