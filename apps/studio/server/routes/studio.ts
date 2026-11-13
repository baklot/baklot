import type { Json } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { loadStudioProposal, StudioChangeRefused } from "../../../../packages/pipeline/src/hosted/studio/change.ts";
import {
 createStudioProduction,
 studioAcceptProposal,
 studioAgentsView,
 studioGreenlightView,
 studioHomeItem,
 studioHomeList,
 studioKeysView,
 studioLimitsView,
 studioNewView,
 studioPagesView,
 studioPrepareGreenlight,
 studioProposalView,
 studioRecordGreenlight,
 studioRejectProposal,
 studioRequestChange,
 type StudioRuntime,
} from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { StudioGreenlightRefused, type StudioGreenlightRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { StudioDecisionRefused, type StudioDecisionRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { StudioViewRefused, type StudioViewRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { createStudioAssertionVerifier, relyingPartyOf } from "../passkeys.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";
import { listAgentGrants, type AgentGrantView } from "../oauth.ts";
/** A production id is `studio-` and base32 (front-door.ts). Anything else is not an id and never reaches a store path. */
const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** A proposal id is `prop_` and hex (change.ts). The same bound keeps a path segment from reaching a store path. */
const PROPOSAL_ID = /^[A-Za-z0-9_-]{1,100}$/;
/** A change text and an artifact id are bounded before the interpreter sees them. */
const ARTIFACT_ID_MAX = 200;
const TEXT_MAX_BYTES = 2000;

const REFUSAL_STATUS: Record<StudioViewRefusalCode, number> = {
 invalid_input: 400,
 forbidden: 403,
 not_found: 404,
 not_studio: 404,
 conflict: 409,
 unsupported_in_m1: 409,
};

const GREENLIGHT_STATUS: Record<StudioGreenlightRefusalCode, number> = {
 invalid_payload: 400,
 not_eligible: 403,
 not_ready: 409,
 view_changed: 409,
};

const DECISION_STATUS: Record<StudioDecisionRefusalCode, number> = {
 invalid_payload: 400,
 invalid_assertion: 403,
 not_found: 404,
 version_superseded: 409,
 binding_moved: 409,
 challenge_consumed: 409,
 challenge_expired: 410,
};

/**
 * The studio routes of Phase D, milestones M1 to M4: the table routes, the Change routes (M2), the greenlight routes (M4) and their session. The
 * account is the session's and is never read from the request: every read and write is addressed to it, so a production
 * or a proposal of another account answers 404 exactly as a miss does. A state-changing route checks the Origin and the
 * CSRF token before it reads its body or writes (L69).
 */
export function studioRoutes(rt: StudioRuntime): StudioRouteModule {
 const routes: readonly StudioRoute[] = [
  {
   method: "GET",
   path: "/api/studio/account/keys",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    ctx.json(200, await studioKeysView(rt, { kind: "person", accountId: session.accountId }));
   },
  },
  {
   method: "GET",
   path: "/api/studio/account/limits",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    ctx.json(200, await studioLimitsView(rt, { kind: "person", accountId: session.accountId }));
   },
  },
  {
   method: "GET",
   path: "/api/studio/account/agents",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    ctx.json(200, studioAgentsView(person, await grantsOf(rt, session.accountId)));
   },
  },
  {
   method: "GET",
   path: "/api/studio/home",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    ctx.json(200, await studioHomeList(rt, session.accountId, { agentGrants: await grantsOf(rt, session.accountId) }));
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
    const agentGrants = await grantsOf(rt, session.accountId);
    ctx.json(200, await refusals(() => studioPagesView(rt, address, person, { agentGrants })));
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/changes",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const body = changeBodyOf(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    await changeCall(ctx, () => refusals(() => studioRequestChange(rt, address, { person, ...body })));
   },
  },
  {
   method: "GET",
   path: "/api/studio/productions/:id/proposals/:proposalId",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const proposalId = await proposalOf(rt, ctx, address);
    const readingId = optionalStringOf(ctx.url.searchParams.get("readingId") ?? undefined, "readingId");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    await changeCall(ctx, () => refusals(() => studioProposalView(rt, address, { person, proposalId, release: null, ...(readingId === undefined ? {} : { readingId }) })));
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/proposals/:proposalId/accept",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const proposalId = await proposalOf(rt, ctx, address);
    const body = ctx.body.length === 0 ? {} : objectBodyOf(ctx);
    const readingId = optionalStringOf(Reflect.get(body, "readingId"), "readingId");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    await changeCall(ctx, () => refusals(() => studioAcceptProposal(rt, address, { person, proposalId, ...(readingId === undefined ? {} : { readingId }) })));
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/proposals/:proposalId/reject",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const proposalId = await proposalOf(rt, ctx, address);
    const body = ctx.body.length === 0 ? {} : objectBodyOf(ctx);
    const reason = optionalStringOf(Reflect.get(body, "reason"), "reason");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    await changeCall(ctx, async () => {
     await refusals(() => studioRejectProposal(rt, address, { person, proposalId, ...(reason === undefined ? {} : { reason }) }));
     return { proposalId, outcome: "rejected" };
    });
   },
  },
  {
   method: "GET",
   path: "/api/studio/productions/:id/greenlight",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const productionId = ctx.params["id"] ?? "";
    if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
    const address: StudioAddress = { accountId: session.accountId, productionId };
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const agentGrants = await grantsOf(rt, session.accountId);
    ctx.json(200, await refusals(() => studioGreenlightView(rt, address, person, { agentGrants })));
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/greenlight/prepare",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const body = prepareGreenlightBodyOf(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const prepared = await greenlightCall(() => studioPrepareGreenlight(rt, address, { person, ...body }));
    ctx.json(200, { challengeId: prepared.challengeId, challenge: prepared.challenge, webAuthnChallenge: prepared.webAuthnChallenge });
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/greenlight/record",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const body = recordGreenlightBodyOf(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const verifier = createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person });
    const recorded = await greenlightCall(() => studioRecordGreenlight(rt, address, { person, ...body }, { verifier }));
    ctx.json(200, { decisionIds: recorded.decisionIds });
   },
  },
 ];
 // Every studio route refuses an Authorization header with 401 before its handler, body or session check runs (SR-1 N7).
 return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}

/** The production the path names, read for the session's account. A miss, or a production that is not a studio one, answers 404. */
async function studioAddressOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<StudioAddress> {
 const productionId = ctx.params["id"] ?? "";
 if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
 const address: StudioAddress = { accountId, productionId };
 const agentGrants = await grantsOf(rt, accountId);
 await refusals(() => studioHomeItem(rt, address, { agentGrants }));
 return address;
}

/** The account's agent grants, read for the views that show an intent gate's agent row and the Connected agents list. */
async function grantsOf(rt: StudioRuntime, accountId: string): Promise<AgentGrantView[]> {
 return listAgentGrants({ db: rt.db }, accountId);
}

/** The proposal the path names. A proposal of another account, or a missing one, answers 404 and nothing else. */
async function proposalOf(rt: StudioRuntime, ctx: StudioContext, address: StudioAddress): Promise<string> {
 const proposalId = ctx.params["proposalId"] ?? "";
 if (!PROPOSAL_ID.test(proposalId)) throw new HttpError(404, "not_found");
 if ((await loadStudioProposal(rt.db, address, proposalId)) === null) throw new HttpError(404, "not_found");
 return proposalId;
}

function changeBodyOf(ctx: StudioContext): { readonly artifactId: string; readonly baseRevision: number; readonly text: string } {
 const body = objectBodyOf(ctx);
 const artifactId: unknown = Reflect.get(body, "artifactId");
 const baseRevision: unknown = Reflect.get(body, "baseRevision");
 const text: unknown = Reflect.get(body, "text");
 if (typeof artifactId !== "string" || artifactId.length === 0 || artifactId.length > ARTIFACT_ID_MAX) throw new HttpError(400, "invalid_body");
 if (typeof baseRevision !== "number" || !Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new HttpError(400, "invalid_body");
 if (typeof text !== "string" || text.length === 0 || Buffer.byteLength(text, "utf8") > TEXT_MAX_BYTES) throw new HttpError(400, "invalid_body");
 return { artifactId, baseRevision, text };
}

/** A JSON object body. Anything else is refused before a store is read. */
function objectBodyOf(ctx: StudioContext): object {
 const body: unknown = ctx.readJson();
 if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "invalid_body");
 return body;
}

function optionalStringOf(value: unknown, name: string): string | undefined {
 if (value === undefined) return undefined;
 if (typeof value !== "string" || value.length > TEXT_MAX_BYTES) throw new HttpError(400, `invalid_${name}`);
 return value;
}

/**
 * The status a change refusal answers. The code is the whole reason given: the refusal's own message is not sent, so
 * nothing about another account's records or the vendor's answer reaches the client.
 */
function changeStatusOf(code: string): number {
 if (code === "not_permitted") return 403;
 if (code === "unsupported") return 422;
 return 409;
}

/** Runs a change call and answers its result. A refused change answers its code; a refused view answers as the views do. */
async function changeCall(ctx: StudioContext, action: () => Promise<unknown>): Promise<void> {
 try {
  ctx.json(200, await action());
 } catch (error) {
  if (error instanceof StudioChangeRefused) {
   ctx.json(changeStatusOf(error.code), error.operationId === undefined ? { error: error.code } : { error: error.code, operationId: error.operationId });
   return;
  }
  throw error;
 }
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

function greenlightObjectBodyOf(ctx: StudioContext): object {
 const body: unknown = ctx.readJson();
 if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "invalid_payload");
 return body;
}

function prepareGreenlightBodyOf(ctx: StudioContext): { readonly viewDigest: string; readonly decision?: { readonly value: "approve" | "reject"; readonly reason?: string } } {
 const body = greenlightObjectBodyOf(ctx);
 const viewDigest: unknown = Reflect.get(body, "viewDigest");
 if (typeof viewDigest !== "string" || viewDigest.length === 0 || viewDigest.length > TEXT_MAX_BYTES) throw new HttpError(400, "invalid_payload");
 const decision: unknown = Reflect.get(body, "decision");
 if (decision === undefined) return { viewDigest };
 if (typeof decision !== "object" || decision === null || Array.isArray(decision)) throw new HttpError(400, "invalid_payload");
 const value: unknown = Reflect.get(decision, "value");
 if (value !== "approve" && value !== "reject") throw new HttpError(400, "invalid_payload");
 const reason: unknown = Reflect.get(decision, "reason");
 if (reason !== undefined && (typeof reason !== "string" || Buffer.byteLength(reason, "utf8") > TEXT_MAX_BYTES)) {
  throw new HttpError(400, "invalid_payload");
 }
 return { viewDigest, decision: reason === undefined ? { value } : { value, reason } };
}

function recordGreenlightBodyOf(ctx: StudioContext): { readonly challengeId: string; readonly response: Json } {
 const body = greenlightObjectBodyOf(ctx);
 const challengeId: unknown = Reflect.get(body, "challengeId");
 const response: unknown = Reflect.get(body, "response");
 if (typeof challengeId !== "string" || challengeId.length === 0 || challengeId.length > TEXT_MAX_BYTES) throw new HttpError(400, "invalid_payload");
 if (response === undefined) throw new HttpError(400, "invalid_payload");
 return { challengeId, response: response as Json };
}

/** Maps greenlight and review refusals to status and code only, so nothing about stored records leaks. */
async function greenlightCall<T>(action: () => Promise<T>): Promise<T> {
 try {
  return await refusals(action);
 } catch (error) {
  if (error instanceof StudioGreenlightRefused) throw new HttpError(GREENLIGHT_STATUS[error.code], error.code);
  if (error instanceof StudioDecisionRefused) throw new HttpError(DECISION_STATUS[error.code], error.code);
  throw error;
 }
}
