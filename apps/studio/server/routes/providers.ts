import { loadStudioPack } from "../../../../packages/pipeline/src/hosted/studio/pack/load.ts";
import { PROVIDER_CATEGORIES, type StudioCategoryId } from "../../../../packages/core/src/provider-records.ts";
import type { Json } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioActivity } from "../../../../packages/pipeline/src/hosted/studio/activity.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { ownerActChallengePath } from "../../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { prepareOwnerAct, recordOwnerAct, type OwnerActChallengeRecord } from "../../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import { studioCapabilityMatrix, studioCoverage } from "../../../../packages/pipeline/src/hosted/studio/provider-coverage.ts";
import { studioUseFromQuery, type StudioUse } from "../../../../packages/pipeline/src/hosted/studio/provider-use.ts";
import { studioModelPageView, studioProviderPageView, studioProvidersView } from "../../../../packages/pipeline/src/hosted/studio/provider-pages.ts";
import { prepareStudioProviderFailure } from "../../../../packages/pipeline/src/hosted/studio/settlement.ts";
import { studioSpendPage } from "../../../../packages/pipeline/src/hosted/studio/spend.ts";
import { StudioViewRefused, studioProductionOf } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import type { StudioServerDeps } from "../deps.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { limitsWebAuthnChallenge, studioOwnerActOptions } from "../limits.ts";
import { createStudioAssertionVerifier, relyingPartyOf } from "../passkeys.ts";
import { PROVIDER_STANDING, studioRouteHoldOf } from "../route-holds.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";
import { ownerRefusals } from "./browser-act.ts";
import { studioReferenceQuotes } from "../reference-quotes.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;

async function owner(ctx: StudioContext, write = false): Promise<StudioPerson> {
 const session = write ? await requireSignedInWrite(ctx, { members: true }) : await requireBrowserSession(ctx, { members: true });
 if (session.standing !== "owner") throw new HttpError(404, "not_found");
 return { kind: "person", accountId: session.accountId };
}

async function addressOf(ctx: StudioContext, accountId: string): Promise<StudioAddress> {
 const productionId = ctx.params.id ?? "";
 if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
 const address = { accountId, productionId };
 try {
  await studioProductionOf(ctx.deps.db, address);
 } catch (error) {
  if (error instanceof StudioViewRefused && (error.code === "not_found" || error.code === "not_studio")) throw new HttpError(404, "not_found");
  throw error;
 }
 return address;
}

function timeZoneOf(ctx: StudioContext): string {
 const requested = ctx.url.searchParams.get("tz") ?? "";
 if (!TIME_ZONE.test(requested)) return "UTC";
 try { new Intl.DateTimeFormat("en-GB", { timeZone: requested }); return requested; } catch { return "UTC"; }
}
function useOf(ctx: StudioContext): StudioUse {
 const value = ctx.url.searchParams.get("use");
 if (value === null) return "commercial";
 const use = studioUseFromQuery(value);
 if (use === null) throw new HttpError(400, "invalid_payload");
 return use;
}


function bodyOf(ctx: StudioContext): Record<string, unknown> {
 const value = ctx.readJson();
 if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "invalid_payload");
 return value as Record<string, unknown>;
}

/** The line a settle answer shows: the number of runs it settled. */
function settledLineOf(after: Json): string {
 if (!Array.isArray(after)) throw new Error("write-off-many result is not a list of settled operations");
 const runs = after.length;
 return runs === 1 ? "Settled 1 run." : `Settled ${runs} runs.`;
}

/** The account and production provider routes. App wiring mounts this module (app.ts). */
export function providerRoutes(deps: StudioServerDeps): StudioRouteModule {
 const mediaStore = deps.media?.store;
 const providerFailure = mediaStore === undefined ? undefined : (address: StudioAddress, operationId: string) =>
  prepareStudioProviderFailure(deps.db, mediaStore, address, operationId);
 return [
  {
   method: "GET", path: "/api/studio/account/providers", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const person = await owner(ctx);
    const category = ctx.url.searchParams.get("category") ?? "video";
    if (!PROVIDER_CATEGORIES.some((item) => item.id === category)) throw new HttpError(400, "invalid_payload");
    const use = useOf(ctx);
    const options = { use, now: deps.clock.now(), holdOf: studioRouteHoldOf, standingOf: PROVIDER_STANDING, quotes: studioReferenceQuotes(deps, person.accountId) };
    const [view, matrix] = await Promise.all([
     studioProvidersView(deps.db, person.accountId, category as StudioCategoryId, { now: options.now, timeZone: timeZoneOf(ctx), use, quotes: options.quotes, holdOf: studioRouteHoldOf }),
     studioCapabilityMatrix(deps.db, person.accountId, options),
    ]);
    const coverage = await studioCoverage(deps.db, person.accountId, { ...options, matrix });
    ctx.json(200, { ...view, matrix, coverage });
   },
  },
  {
   method: "GET", path: "/api/studio/account/coverage", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const person = await owner(ctx);
    ctx.json(200, await studioCoverage(deps.db, person.accountId, { use: useOf(ctx), now: deps.clock.now(), holdOf: studioRouteHoldOf, standingOf: PROVIDER_STANDING, quotes: studioReferenceQuotes(deps, person.accountId) }));
   },
  },
  {
   method: "GET", path: "/api/studio/account/providers/:provider", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const person = await owner(ctx);
    if (!Object.hasOwn(loadStudioPack().code.providerData.records, ctx.params.provider ?? "")) throw new HttpError(404, "not_found");
    const view = await studioProviderPageView(deps.db, person.accountId, ctx.params.provider ?? "", { now: deps.clock.now(), timeZone: timeZoneOf(ctx), quotes: studioReferenceQuotes(deps, person.accountId), holdOf: studioRouteHoldOf, ...(deps.providerAffiliates === undefined ? {} : { affiliates: deps.providerAffiliates }) });
    if (view === null) throw new HttpError(404, "not_found");
    ctx.json(200, view);
   },
  },
  {
   method: "GET", path: "/api/studio/account/providers/:provider/models/:model", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const person = await owner(ctx);
    if (!Object.hasOwn(loadStudioPack().code.providerData.records, ctx.params.provider ?? "")) throw new HttpError(404, "not_found");
    const view = await studioModelPageView(deps.db, person.accountId, ctx.params.provider ?? "", ctx.params.model ?? "", { now: deps.clock.now(), timeZone: timeZoneOf(ctx), quotes: studioReferenceQuotes(deps, person.accountId), holdOf: studioRouteHoldOf });
    if (view === null) throw new HttpError(404, "not_found");
    ctx.json(200, view);
   },
  },
  {
   method: "GET", path: "/api/studio/productions/:id/spend", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const person = await owner(ctx);
    const address = await addressOf(ctx, person.accountId);
    ctx.json(200, await studioSpendPage(deps.db, address, { ...(providerFailure === undefined ? {} : { providerFailure }), now: deps.clock.now() }));
   },
  },
  {
   method: "GET", path: "/api/studio/productions/:id/activity", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const person = await owner(ctx);
    const address = await addressOf(ctx, person.accountId);
    ctx.json(200, await studioActivity(deps.db, address, { now: deps.clock.now(), timeZone: timeZoneOf(ctx) }));
   },
  },
  {
   method: "POST", path: "/api/studio/productions/:id/spend/settle/options", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx, { members: true });
    if (session.standing !== "owner") throw new HttpError(404, "not_found");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const address = await addressOf(ctx, person.accountId);
    const body = bodyOf(ctx);
    const operationIds = body.operationIds;
    if (Object.keys(body).some((key) => key !== "operationIds") || !Array.isArray(operationIds) || operationIds.length < 1 || operationIds.length > 50 ||
     operationIds.some((id) => typeof id !== "string" || id.length === 0 || Buffer.byteLength(id, "utf8") > 500) ||
     new Set(operationIds).size !== operationIds.length) throw new HttpError(400, "invalid_payload");
    const options = await studioOwnerActOptions(deps, session);
    const prepared = await ownerRefusals(() => prepareOwnerAct(deps.db, person.accountId, {
     actor: person, act: { kind: "write_off_many", productionId: address.productionId, operationIds },
    }, { ...options, ...(providerFailure === undefined ? {} : { providerFailure }) }));
    ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
   },
  },
  {
   method: "POST", path: "/api/studio/productions/:id/spend/settle", bearerRefusalStatus: 401,
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx, { members: true });
    if (session.standing !== "owner") throw new HttpError(404, "not_found");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const address = await addressOf(ctx, person.accountId);
    const body = bodyOf(ctx);
    if (Object.keys(body).some((key) => key !== "challengeId" && key !== "response") || typeof body.challengeId !== "string" || body.challengeId.length === 0 || body.response === undefined) throw new HttpError(400, "invalid_payload");
    const challenge = await deps.db.get<OwnerActChallengeRecord>(ownerActChallengePath(person.accountId, body.challengeId));
    if (challenge === null || challenge.act.kind !== "write_off_many" || challenge.act.productionId !== address.productionId) throw new HttpError(404, "not_found");
    const options = await studioOwnerActOptions(deps, session);
    const result = await ownerRefusals(() => recordOwnerAct(deps.db, person.accountId, { challengeId: body.challengeId as string, actor: person, response: body.response as Json }, {
     ...options, ...(providerFailure === undefined ? {} : { providerFailure }), verifier: createStudioAssertionVerifier({ db: deps.db, rp: relyingPartyOf(deps.config), person }),
    }));
    ctx.json(200, { kind: result.kind, at: result.at, after: result.after, line: settledLineOf(result.after) });
   },
  },
 ];
}
