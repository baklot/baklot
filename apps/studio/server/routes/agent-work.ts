import { studioAgentExecutorChoiceSchema, type StudioAgentExecutorChoice } from "../../../../packages/core/src/studio/agent-executor.ts";
import { creativeStationSchema, type CreativeStation } from "../../../../packages/core/src/studio/common.ts";
import { StateConflict, type StateTransaction } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { requestAgentWorkDispatch } from "../../../../packages/pipeline/src/hosted/studio/agent-dispatch.ts";
import { readAgentExecutor, setAgentExecutor } from "../../../../packages/pipeline/src/hosted/studio/agent-executor.ts";
import { readAgentWorkIndex, readStageAgentState } from "../../../../packages/pipeline/src/hosted/studio/agent-records.ts";
import { confirmStudioEditorialHeldMake, queueMakeAgain, type StudioMakeAgainResult } from "../../../../packages/pipeline/src/hosted/studio/agent-work.ts";
import { STUDIO_EDITORIAL_PRICE_LINE } from "../../../../packages/pipeline/src/hosted/studio/call-budget.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import type { StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { confirmStudioEditorialPrice } from "../../../../packages/pipeline/src/hosted/studio/editorial/price.ts";
import { StudioStageCallRefused } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { studioProductionOf, StudioViewRefused, type StudioViewRefusalCode } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { readOwnerSessionFrom, requireSignedInWrite } from "../session.ts";

const EXECUTOR_PATH = "/account/agents/executor";
const MAKE_AGAIN_PATH = "/api/studio/productions/:id/stages/:stageId/work/again";
const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const DIGEST_MAX_LENGTH = 2000;

/** Status and code only, as the stage routes answer a view refusal: nothing about another account's records is disclosed. */
const VIEW_REFUSAL_STATUS: Readonly<Record<StudioViewRefusalCode, number>> = {
  invalid_input: 400,
  forbidden: 403,
  not_found: 404,
  not_studio: 404,
  conflict: 409,
  unsupported_in_m1: 409,
};

/** The work store's refusals of Make again, by the conflict it names. A finished production has nothing to make again. */
const MAKE_AGAIN_REFUSALS: Readonly<Record<string, readonly [number, string]>> = {
  not_found: [404, "not_found"],
  "studio production not found": [404, "not_found"],
  view_changed: [409, "view_changed"],
  nothing_to_make_again: [409, "nothing_to_make_again"],
  "production is terminal": [409, "nothing_to_make_again"],
  [STUDIO_EDITORIAL_PRICE_LINE]: [409, "price_unconfirmed"],
};

/** What a Make again answers. A queued retry names its work; otherwise the server's sentence says why nothing was queued. */
export type StudioMakeAgainAnswer = { readonly workId: string } | { readonly workId: null; readonly line?: string };

/**
 * Who does the agent work, and Make again (L-AGENTS 3.4, 5.1). Both are a person's browser acts: the session, the exact
 * Origin and the session's CSRF token, and a bearer token is refused before the handler runs, so a connected assistant can
 * neither read nor change the choice. Neither asks for a passkey: what either can spend is bounded by the budgets and caps,
 * which are passkey acts. After a write commits, the runner of each production with work for the studio is started through
 * the dispatcher port; a start that fails leaves the work queued for the next act in that production and never undoes the act.
 */
export function agentWorkRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: readonly StudioRoute[] = [
    {
      method: "POST",
      path: EXECUTOR_PATH,
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx);
        const body = executorBodyOf(ctx);
        const person: StudioPerson = { kind: "person", accountId: session.accountId };
        const authorize = async (tx: StateTransaction) => {
          if (!await readOwnerSessionFrom(ctx.deps, tx, session)) throw new HttpError(403, "not_an_owner");
        };
        const saved = await executorChanged(() => setAgentExecutor(rt, { accountId: session.accountId }, { person, ...body, authorize }));
        await Promise.all(saved.candidates.map(({ productionId, epoch }) => requestAgentWorkDispatch(rt, { accountId: session.accountId, productionId }, epoch, saved.revision)));
        ctx.json(200, { revision: saved.revision });
      },
    },
    {
      method: "POST",
      path: MAKE_AGAIN_PATH,
      // Every studio route refuses an Authorization header with 401 before its handler, body or session check runs (SR-1 N7).
      bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx);
        const result = await makeAgainRefusals(async () => {
          const { address, epoch } = await addressOf(rt, ctx, session.accountId);
          const body = objectBody(ctx, ["viewDigest", "tz", "priceDigest"]);
          const viewDigest = viewDigestOf(body);
          const priceDigest = typeof body["priceDigest"] === "string" && body["priceDigest"].length > 0 && body["priceDigest"].length <= DIGEST_MAX_LENGTH ? body["priceDigest"] : undefined;
          const zone = body["tz"];
          const options = await optionsOf(rt, session.accountId, typeof zone === "string" && TIME_ZONE.test(zone) ? zone : "");
          const person: StudioPerson = { kind: "person", accountId: session.accountId };
          const [state, index, choice, view] = await Promise.all([
            readStageAgentState(rt.db, address, stageId), readAgentWorkIndex(rt.db, address),
            readAgentExecutor(rt.db, address.accountId), readStudioStageCallView(rt, address, person, stageId, options),
          ]);
          if (view.viewDigest !== viewDigest) throw new StateConflict("view_changed");
          if (await confirmStudioEditorialPrice(rt, address, { person, stageId, startsDigest: view.startsDigest, expectedEpoch: epoch })) {
            return { workId: null, dispatch: false, editorialPriced: true as const };
          }
          const now = (rt.clock ?? Date.now)();
          const runnerActive = index.runner !== null && index.runner.expiresAtMs > now + rt.maxClockSkewMs;
          const queued = state.work.find((work) => work.state === "queued");
          // The first press already queued this retry; a live send may still start its runner.
          const queuedRetry = state.work.find((work) => work.state === "queued" && work.startedBy.kind === "make_again");
          if (epoch === null && queuedRetry !== undefined && !state.work.some((work) => work.state === "held" || work.state === "unusable")
            && index.launch?.sendPermit !== undefined && index.launch.sendPermit.expiresAtMs + rt.maxClockSkewMs > now) {
            return { workId: queuedRetry.workId, dispatch: choice.choice === "studio" };
          }
          if (queued !== undefined && choice.choice === "studio" && rt.workDispatcher !== undefined && !runnerActive && index.launch?.state === "failed") {
            const dispatch = await requestAgentWorkDispatch(rt, address, epoch);
            if (!dispatch.ok) await assertStudioWorkActive(rt.db, address, epoch);
            return { workId: queued.workId, dispatch: true };
          }
          const result = await queueMakeAgain(rt, address, { person, stageId, viewDigest, options, ...(priceDigest === undefined ? {} : { priceDigest }) }, epoch);
          // Before any hold, Make again has no journal continuation to request the runner.
          if (epoch === null && result.workId !== null && result.dispatch && rt.workDispatcher !== undefined) {
            const dispatch = await requestAgentWorkDispatch(rt, address, null, undefined, { makeAgainWorkId: result.workId });
            if (!dispatch.ok) await assertStudioWorkActive(rt.db, address, epoch);
          }
          return result;
        });
        ctx.json(200, "editorialPriced" in result ? { workId: null } : makeAgainAnswerOf(result));
      },
    },
    {
      method: "POST",
      path: "/api/studio/productions/:id/stages/:stageId/work/confirm",
      bearerRefusalStatus: 401,
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx);
        const workId = await makeAgainRefusals(async () => {
          const { address, epoch } = await addressOf(rt, ctx, session.accountId);
          const body = objectBody(ctx, ["viewDigest", "tz"]);
          const viewDigest = viewDigestOf(body);
          const zone = body["tz"];
          const options = await optionsOf(rt, session.accountId, typeof zone === "string" && TIME_ZONE.test(zone) ? zone : "");
          const person: StudioPerson = { kind: "person", accountId: session.accountId };
          const view = await readStudioStageCallView(rt, address, person, stageId, options);
          if (view.viewDigest !== viewDigest) throw new StateConflict("view_changed");
          const confirmed = await confirmStudioEditorialHeldMake(rt, address, { person, stageId, startsDigest: view.startsDigest, expectedEpoch: epoch });
          if (rt.workDispatcher !== undefined) await requestAgentWorkDispatch(rt, address, epoch);
          return confirmed;
        });
        ctx.json(200, { workId });
      },
    },
  ];
  return routes;
}

/** `{ executor, expectedRevision }` and nothing else. The account is the session's, never a field of the body. */
function executorBodyOf(ctx: StudioContext): { readonly executor: StudioAgentExecutorChoice; readonly expectedRevision: number } {
  const body = objectBody(ctx, ["executor", "expectedRevision"]);
  const executor = studioAgentExecutorChoiceSchema.safeParse(body["executor"]);
  const expectedRevision = body["expectedRevision"];
  if (!executor.success || typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new HttpError(400, "invalid_body");
  return { executor: executor.data, expectedRevision };
}

/** The revision fence: a choice saved in another tab since this one read it refuses the write, and nothing is written. */
async function executorChanged<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof StateConflict && error.message === "executor_changed") throw new HttpError(409, "executor_changed");
    throw error;
  }
}

async function makeAgainRefusals<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof StudioWorkStopped) throw error;
    if (error instanceof StudioViewRefused) throw new HttpError(VIEW_REFUSAL_STATUS[error.code], error.code === "not_studio" ? "not_found" : error.code);
    if (error instanceof StudioStageCallRefused) throw new HttpError(409, error.code);
    const refusal = error instanceof StateConflict ? MAKE_AGAIN_REFUSALS[error.message] : undefined;
    if (refusal !== undefined) throw new HttpError(refusal[0], refusal[1]);
    throw error;
  }
}

/**
 * The answer the stage prints. A full account index and a read whose version moved on queue nothing; each says so in the
 * server's words (addendum 81 for the full index), so the client composes no sentence of its own.
 */
function makeAgainAnswerOf(result: StudioMakeAgainResult): StudioMakeAgainAnswer {
  if (result.workId !== null) return { workId: result.workId };
  // A held study or animatic row priced by the owner's Make again: the price was recorded and the work resumed, with no agent work queued.
  if (result.studyPriced === true) return { workId: null };
  if (result.capacity !== undefined) {
    return { workId: null, line: `This account has ${result.capacity.openWork.toLocaleString("en-US")} pieces of work open, the most it can hold. New work starts when some of it finishes.` };
  }
  if (result.superseded === true) return { workId: null, line: "The version this read was for is no longer current, so the read was closed." };
  throw new Error("Make again queued nothing and gave no reason");
}


function stageOf(ctx: StudioContext): CreativeStation {
  const result = creativeStationSchema.safeParse(ctx.params["stageId"]);
  if (!result.success) throw new HttpError(404, "not_found");
  return result.data;
}

/** The production the path names, for the session's account. Another account's production answers 404, as a miss does. */
async function addressOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<{ readonly address: StudioAddress; readonly epoch: string | null }> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  const address = { accountId, productionId };
  await studioProductionOf(rt.db, address);
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state === "archived") throw new HttpError(404, "not_found");
  if (fence.state === "paused") throw new StudioWorkStopped(fence);
  return { address, epoch: fence.epoch };
}

function objectBody(ctx: StudioContext, allowed: readonly string[]): Record<string, unknown> {
  const value = ctx.readJson();
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "invalid_body");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !allowed.includes(key))) throw new HttpError(400, "invalid_body");
  return body;
}

function viewDigestOf(body: Record<string, unknown>): string {
  const value = body["viewDigest"];
  if (typeof value !== "string" || value.length === 0 || value.length > DIGEST_MAX_LENGTH) throw new HttpError(400, "invalid_body");
  return value;
}

/** The stage view options the stage page read its digest with (routes/stages.ts), so the same view digests the same. */
async function optionsOf(rt: StudioRuntime, accountId: string, timeZone: string): Promise<StudioStageViewOptions> {
  const [agentGrants, passkey] = await Promise.all([listAgentGrants({ db: rt.db }, accountId), hasStudioPasskey(rt.db, accountId)]);
  return { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone };
}
