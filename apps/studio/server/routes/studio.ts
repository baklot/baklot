import { creativeStationSchema, studioMediumSchema, type CreativeStation } from "../../../../packages/core/src/studio/common.ts";
import { studioRouteFor } from "../../../../packages/core/src/provider-endpoints.ts";
import { briefSchema } from "../../../../packages/core/src/studio/documents/brief.ts";
import type { StudioCommissionCreateBody, StudioNewProductionChoices } from "../../web/commission-contract.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { ownerActChallengePath } from "../../../../packages/pipeline/src/hosted/studio/owner-act-paths.ts";
import { prepareOwnerAct, recordOwnerAct, type OwnerActChallengeRecord, type OwnerActOptions } from "../../../../packages/pipeline/src/hosted/studio/owner-acts.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { hostedProductionPath, type Json, type Production, type StateTransaction } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { readAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { readAgentWork, readAgentWorkOpen } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { hasStudioEditorialMakeConfirmation } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import { isStudioProductionArchived, readStudioListedProductions } from "../../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { isImportedState } from "../../../../packages/pipeline/src/hosted/studio/imported-kind.ts";
import { loadStudioProposal, StudioChangeRefused } from "../../../../packages/pipeline/src/hosted/studio/change.ts";
import { quoteStudioChange, sendStudioChange, studioChangeRequestView } from "../../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import { StudioCommissionMismatch } from "../../../../packages/pipeline/src/hosted/studio/commission.ts";
import { parseStudioPlacementChoice, StudioProjectRefused, type StudioProjectRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/projects.ts";
import {
 createStudioProduction,
 studioAcceptProposal,
 studioAgentsView,
 studioNewProductionChoices,
 studioProposalView,
 studioRejectProposal,
 type StudioRuntime,
} from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { StudioViewRefused, studioProductionOf, studioProposalPageView, type StudioViewRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { keyStatuses } from "../keys.ts";
import { limitsWebAuthnChallenge, studioOwnerActOptions } from "../limits.ts";
import { createStudioAssertionVerifier, relyingPartyOf } from "../passkeys.ts";
import { readOwnerSessionFrom, requireBrowserSession, requireSignedInWrite, sessionCookieName, sessionTokenOf } from "../session.ts";
import { listAgentGrants, type AgentGrantView } from "../oauth.ts";
import { ownerRefusals } from "./browser-act.ts";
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

const PROJECT_REFUSAL_STATUS: Record<StudioProjectRefusalCode, number> = {
 invalid_choice: 400, name_empty: 400, name_too_long: 400, unknown_project: 400, kind_not_allowed: 400,
 too_deep: 400, form_not_allowed: 400, title_taken: 409, too_many: 409, already_placed: 409, conflict: 409,
};
const BRIEF_FIELDS: Readonly<Record<string, true>> = {
 from: true, createToken: true, title: true, form: true, medium: true, story: true, ask: true, choice: true,
};

/**
 * The account and change routes use the session's account. A production or proposal belonging to another account
 * answers 404, and a state-changing route checks the Origin and CSRF token before reading its body.
 */
export function studioRoutes(rt: StudioRuntime): StudioRouteModule {
 const routes: readonly StudioRoute[] = [
  {
   method: "GET",
   path: "/api/studio/account/agents",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const [grants, keys, work] = await Promise.all([
     grantsOf(rt, session.accountId),
     keyStatuses(ctx.deps, session.accountId),
     rt.db.transaction(async (tx) => {
      const [executor, open, listing] = await Promise.all([
       readAgentExecutor(tx, session.accountId), readAgentWorkOpen(tx, session.accountId), readStudioListedProductions(tx, session.accountId),
      ]);
      const listed = new Set(listing.map((entry) => entry.productionId));
      const items = open.items.filter((item) => listed.has(item.productionId));
      const ids = [...new Set(items.map((item) => item.productionId))];
      const productions = await Promise.all(ids.map((id) => tx.get<Production>(hostedProductionPath(session.accountId, id))));
      const active = new Set(ids.filter((_, i) => productions[i] !== null && productions[i]?.status !== "completed" && productions[i]?.status !== "cancelled"));
      const eligible = await Promise.all(items.map(async (item) => {
       if (!active.has(item.productionId)) return false;
       const address = { accountId: session.accountId, productionId: item.productionId };
       const work = await readAgentWork(tx, address, item.workId);
       return work === null || await hasStudioEditorialMakeConfirmation(tx, address, work, executor.choice);
      }));
      return { executor, openWorkCount: eligible.filter(Boolean).length };
     }),
    ]);
    ctx.json(200, studioAgentsView(person, grants, {
     ...work,
     hasModelKey: keys.some((key) => key.state === "active" &&
      (studioRouteFor(key.provider, "agent-authoring") !== null || studioRouteFor(key.provider, "model-review") !== null)),
     timeZone: ctx.url.searchParams.get("tz") ?? "",
    }));
   },
  },
  {
   method: "GET",
   path: "/api/studio/new",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const choices: StudioNewProductionChoices = await studioNewProductionChoices(rt, { kind: "person", accountId: session.accountId }, ctx.url.searchParams.get("part"));
    ctx.json(200, choices);
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    try {
     const body = createBodyOf(ctx);
     const created = await createStudioProduction(rt, { accountId: session.accountId, person, ...body });
     ctx.json(200, { productionId: created.productionId });
    } catch (error) {
     if (error instanceof StudioCommissionMismatch) {
      ctx.json(409, { error: "conflict", message: "This request was already used with a different production setup. Start a new production to use these choices." });
      return;
     }
     if (error instanceof StudioProjectRefused) {
      ctx.json(PROJECT_REFUSAL_STATUS[error.code], { error: error.code === "already_placed" ? "conflict" : error.code, message: error.message });
      return;
     }
     if (error instanceof StudioViewRefused) {
      if (error.code === "invalid_input" && error.message === "A podcast is sound only.") {
       ctx.json(400, { error: "invalid_input", message: error.message });
       return;
      }
      throw new HttpError(REFUSAL_STATUS[error.code], error.code === "not_studio" ? "not_found" : error.code);
     }
     throw error;
    }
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
    await changeCall(ctx, () => refusals(() => quoteStudioChange(rt, address, { person, ...body })));
   },
  },
  {
   method: "GET",
   path: "/api/studio/productions/:id/requests/:requestId",
   handle: async (ctx) => {
    const session = await requireBrowserSession(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const requestId = requestIdOf(ctx);
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    await changeCall(ctx, () => requestCall(() => studioChangeRequestView(rt, address, { person, requestId })));
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/requests/:requestId/send",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const requestId = requestIdOf(ctx);
    const body = ctx.body.length === 0 ? {} : objectBodyOf(ctx);
    if (Object.keys(body).length !== 0) throw new HttpError(400, "invalid_body");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const authorize = async (tx: StateTransaction) => {
     if (!await readOwnerSessionFrom(ctx.deps, tx, session)) throw new HttpError(403, "not_an_owner");
    };
    await changeCall(ctx, () => requestCall(() => sendStudioChange(rt, address, { person, requestId, authorize })));
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/requests/:requestId/stop-waiting/options",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const requestId = requestIdOf(ctx);
    const body = objectBodyOf(ctx);
    if (Object.keys(body).length !== 1 || Reflect.get(body, "acknowledgeLostAnswer") !== true) throw new HttpError(400, "invalid_body");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const options = await stopWaitingOptions(rt, ctx, address);
    const prepared = await ownerRefusals(() => prepareOwnerAct(rt.db, session.accountId, {
     actor: person, act: { kind: "stop_waiting_change", productionId: address.productionId, requestId, acknowledgeLostAnswer: true },
    }, options));
    ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: limitsWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
   },
  },
  {
   method: "POST",
   path: "/api/studio/productions/:id/requests/:requestId/stop-waiting",
   handle: async (ctx) => {
    const session = await requireSignedInWrite(ctx);
    const address = await studioAddressOf(rt, ctx, session.accountId);
    const requestId = requestIdOf(ctx);
    const body = objectBodyOf(ctx);
    const challengeId: unknown = Reflect.get(body, "challengeId");
    const response: unknown = Reflect.get(body, "response");
    if (Object.keys(body).some((key) => key !== "challengeId" && key !== "response") || typeof challengeId !== "string" || challengeId.length === 0
     || Buffer.byteLength(challengeId, "utf8") > 500 || response === undefined) throw new HttpError(400, "invalid_body");
    // A challenge prepared for another act, production or request is not this one's: it answers as a miss.
    const challenge = await rt.db.get<OwnerActChallengeRecord>(ownerActChallengePath(session.accountId, challengeId));
    if (challenge === null || challenge.act.kind !== "stop_waiting_change" || challenge.act.productionId !== address.productionId
     || challenge.act.requestId !== requestId) throw new HttpError(404, "not_found");
    const person: StudioPerson = { kind: "person", accountId: session.accountId };
    const options = await stopWaitingOptions(rt, ctx, address);
    await ownerRefusals(() => recordOwnerAct(rt.db, session.accountId, { challengeId, actor: person, response: response as Json }, {
     ...options, verifier: createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person }),
    }));
    ctx.json(200, { kind: "closed" });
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
    await changeCall(ctx, () => refusals(async () => {
     const record = await loadStudioProposal(rt.db, address, proposalId);
     if (record === null) throw new StudioViewRefused("not_found", "proposal not found");
     const view = await studioProposalView(rt, address, { person, proposalId, release: null, ...(readingId === undefined ? {} : { readingId }) });
     return studioProposalPageView(rt.db, address, record, view);
    }));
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
 ];
 // Every studio route refuses an Authorization header with 401 before its handler, body or session check runs (SR-1 N7).
 return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}

/** The production the path names, read for the session's account. A miss, or a production that is not a studio one, answers 404. */
async function studioAddressOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<StudioAddress> {
 const productionId = ctx.params["id"] ?? "";
 if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
 const address: StudioAddress = { accountId, productionId };
 // An imported production cannot be changed: its pages say so and so does the server.
 const stored = await rt.db.get<Production>(hostedProductionPath(accountId, productionId));
 if (stored !== null && isImportedState(stored.state)) throw new HttpError(409, "read_only");
 await refusals(() => studioProductionOf(rt.db, address));
 if (await isStudioProductionArchived(rt.db, address)) throw new HttpError(404, "not_found");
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

function requestIdOf(ctx: StudioContext): string {
 const requestId = ctx.params["requestId"] ?? "";
 if (!PROPOSAL_ID.test(requestId)) throw new HttpError(404, "not_found");
 return requestId;
}

/**
 * The owner-act options Stop waiting is prepared and recorded under: the owner's live session and standing, the production
 * it names (an archived one refuses), and the skew the send claims use, so a live original send is never closed.
 */
async function stopWaitingOptions(rt: StudioRuntime, ctx: StudioContext, address: StudioAddress): Promise<OwnerActOptions> {
 return {
  ...await studioOwnerActOptions(ctx.deps, sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config)), { productionId: address.productionId }),
  maxClockSkewMs: rt.maxClockSkewMs,
 };
}

async function requestCall<T>(action: () => Promise<T>): Promise<T> {
 try {
  return await action();
 } catch (error) {
  if (error instanceof StudioChangeRefused && error.code === "missing_requirements") throw new HttpError(404, "not_found");
  return refusals(() => Promise.reject(error));
 }
}

function changeBodyOf(ctx: StudioContext): { readonly stageId: CreativeStation; readonly artifactId: string; readonly baseRevision: number; readonly text: string } {
 const body = objectBodyOf(ctx);
 const stageId = creativeStationSchema.safeParse(Reflect.get(body, "stageId"));
 if (!stageId.success) throw new HttpError(400, "invalid_body");
 const artifactId: unknown = Reflect.get(body, "artifactId");
 const baseRevision: unknown = Reflect.get(body, "baseRevision");
 const text: unknown = Reflect.get(body, "text");
 if (typeof artifactId !== "string" || artifactId.length === 0 || artifactId.length > ARTIFACT_ID_MAX) throw new HttpError(400, "invalid_body");
 if (typeof baseRevision !== "number" || !Number.isSafeInteger(baseRevision) || baseRevision < 0) throw new HttpError(400, "invalid_body");
 if (typeof text !== "string" || text.length === 0 || Buffer.byteLength(text, "utf8") > TEXT_MAX_BYTES) throw new HttpError(400, "invalid_body");
 return { stageId: stageId.data, artifactId, baseRevision, text };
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
   ctx.json(changeStatusOf(error.code), { error: error.code });
   return;
  }
  throw error;
 }
}

function createBodyOf(ctx: StudioContext): StudioCommissionCreateBody {
 const body: unknown = ctx.readJson();
 if (typeof body !== "object" || body === null || Array.isArray(body)) throw new HttpError(400, "invalid_body");
 const title: unknown = Reflect.get(body, "title");
 const createToken: unknown = Reflect.get(body, "createToken");
 if (typeof title !== "string" || typeof createToken !== "string") throw new HttpError(400, "invalid_body");
 const from: unknown = Reflect.get(body, "from");
 if (from !== "brief" || Object.keys(body).some((key) => !Object.hasOwn(BRIEF_FIELDS, key))
  || !Object.hasOwn(body, "choice")) throw new HttpError(400, "invalid_body");
 const form = briefSchema.shape.form.safeParse(Reflect.get(body, "form"));
 const medium = studioMediumSchema.safeParse(Reflect.get(body, "medium"));
 const story = briefSchema.shape.story.safeParse(Reflect.get(body, "story"));
 const ask: unknown = Reflect.get(body, "ask");
 if (!form.success || !medium.success || !story.success || typeof ask !== "string") throw new HttpError(400, "invalid_input");
 const choice = parseStudioPlacementChoice(Reflect.get(body, "choice"));
 return { title, createToken, from, form: form.data, medium: medium.data, story: story.data, ask, choice };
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

