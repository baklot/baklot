import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import type { StateDatabase, StateTransaction } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { studioRecordingsThrough } from "../../../../packages/pipeline/src/hosted/studio/audio/recording-gate.ts";
import { studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { studioDigest, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { advanceEditorial } from "../../../../packages/pipeline/src/hosted/studio/editorial/advance.ts";
import { isStudioCutRecheckStage, recheckStudioCut, StudioCutRecheckRefused } from "../../../../packages/pipeline/src/hosted/studio/editorial/cut-recheck.ts";
import { readEditorialRender } from "../../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { assertStudioWorkActive } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { StudioStageCallRefused, type StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readScopedStudioFrame, readScopedStudioStageView, scopedStudioTimelineOptions } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { studioOwnerActOptions } from "../limits.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";
import { loudnessRoutes } from "./editorial-loudness.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const RENDER_ID = /^render_[0-9a-f]{32}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const DIGEST_MAX_LENGTH = 2000;
/** The eight stages whose renders the editorial lane makes (L-EDIT 2). Any other stage answers 404. */
const EDITORIAL_STAGES: Readonly<Record<string, true>> = {
  cut: true, continuity: true, "sound-edit": true, "cut-review": true, picture: true, mix: true, "titles-captions": true, qc: true,
};

async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch (error) {
    if (error instanceof StudioAccessRefused && error.code === "not_found") throw new HttpError(404, "not_found");
    throw error;
  }
}

function editorialStageOf(ctx: StudioContext): StageId {
  const result = creativeStationSchema.safeParse(ctx.params["stageId"]);
  if (!result.success || EDITORIAL_STAGES[result.data] !== true) throw new HttpError(404, "not_found");
  return result.data;
}

async function accessOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<StudioAccess> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  const account = await rt.db.get<{ readonly format?: unknown; readonly email?: unknown }>(`studioAccounts/${accountId}`);
  if (account?.format !== "studio-account-v1" || typeof account.email !== "string") throw new HttpError(404, "not_found");
  return studioAccessOf(rt.db, { accountId, email: account.email }, productionId);
}

async function optionsOf(rt: StudioRuntime, access: StudioAccess, ctx: StudioContext): Promise<StudioStageViewOptions> {
  const [agentGrants, passkey] = await Promise.all([
    listAgentGrants({ db: rt.db }, access.address.accountId), hasStudioPasskey(rt.db, access.person.accountId),
  ]);
  const requested = ctx.url.searchParams.get("tz") ?? "";
  return {
    reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false,
    timeZone: TIME_ZONE.test(requested) ? requested : "UTC",
  };
}

function bodyOf(ctx: StudioContext, allowed: readonly string[]): Record<string, unknown> {
  const value = ctx.readJson();
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) {
    throw new HttpError(400, "invalid_body");
  }
  return value as Record<string, unknown>;
}

function viewDigestOf(body: Record<string, unknown>): string {
  const digest = body["viewDigest"];
  if (typeof digest !== "string" || digest.length < 1 || digest.length > DIGEST_MAX_LENGTH) throw new HttpError(400, "invalid_body");
  return digest;
}

/**
 * Pricing a stage can put an unconfirmed make back on hold. A recheck must see that same price
 * without changing the queue. Shadow only the rehold writes, never reads: the stage's own
 * retry and freshness checks must still see concurrent changes.
 */
function recheckProjection(rt: StudioRuntime): StudioRuntime {
  const changes = new Map<string, unknown>();
  const unexpected = (): never => { throw new Error("unexpected write while reading a cut recheck"); };
  const db = studioRecordingsThrough<StateDatabase>({
    get: <T>(path: string) => changes.has(path) ? Promise.resolve(changes.get(path) as T) : rt.db.get<T>(path),
    listActions: rt.db.listActions.bind(rt.db),
    async transaction<T>(body: (tx: StateTransaction) => Promise<T>) {
      const { result, writes } = await rt.db.transaction(async (tx) => {
        const writes = new Map<string, unknown>();
        const assertReading = () => { if (writes.size) throw new Error("Firestore transactions require all reads before writes"); };
        const result = await body({
          get: <V>(path: string) => {
            assertReading();
            return changes.has(path) ? Promise.resolve(changes.get(path) as V) : tx.get<V>(path);
          },
          ...(tx.queryOutstandingActions ? {
            queryOutstandingActions(accountKey, productionId) {
              assertReading();
              return tx.queryOutstandingActions!(accountKey, productionId);
            },
          } : {}),
          set(path, value) {
            if (!/\/(?:agentWork\/[^/]+|agentWorkIndex\/current|agentWorkOpen\/current)$/.test(path)) unexpected();
            writes.set(path, value);
          },
          create: unexpected, delete: unexpected,
        });
        return { result, writes };
      });
      for (const [path, value] of writes) changes.set(path, value);
      return result;
    },
  }, rt.db);
  return { ...rt, db };
}

/** The stage view, read between two reads of its fence. A view that moved while it was read is refused. */
async function fencedView(runtime: () => StudioRuntime, access: StudioAccess, stageId: StageId, options: StudioStageViewOptions) {
  const owner = { kind: "person" as const, accountId: access.address.accountId };
  const rt = runtime();
  const scoped = scopedStudioTimelineOptions(rt, access, options);
  const before = await readStudioStageCallView(rt, access.address, owner, stageId, scoped);
  const view = await readScopedStudioStageView(runtime(), access, stageId, scoped, (accountId) => listAgentGrants({ db: rt.db }, accountId));
  const after = await readStudioStageCallView(runtime(), access.address, owner, stageId, scoped);
  if (studioDigest(before.fence) !== studioDigest(after.fence) || before.viewDigest !== after.viewDigest) throw new HttpError(409, "view_changed");
  return view;
}

/** The editorial render routes. The server mounts them with the runtime the stage routes use. */
export function editorialRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: StudioRouteModule = [
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/recheck-cut",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        if (session.standing !== "owner") throw new HttpError(404, "not_found");
        const stageId = editorialStageOf(ctx);
        if (!isStudioCutRecheckStage(stageId)) throw new HttpError(404, "not_found");
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session.accountId);
          if (access.viewer.kind !== "owner") throw new HttpError(404, "not_found");
          const body = bodyOf(ctx, ["viewDigest", "recheckDigest"]);
          const viewDigest = viewDigestOf(body);
          const recheckDigest = body["recheckDigest"];
          if (typeof recheckDigest !== "string" || recheckDigest.length < 1 || recheckDigest.length > DIGEST_MAX_LENGTH) throw new HttpError(400, "invalid_body");
          const epoch = (await assertStudioWorkActive(rt.db, access.address)).epoch;
          if (epoch === null) { ctx.json(409, { error: "not_offered", reason: "not_resumed" }); return; }
          try {
            const view = await fencedView(() => recheckProjection(rt), access, stageId, await optionsOf(rt, access, ctx));
            if (view.viewDigest !== viewDigest) throw new HttpError(409, "view_changed");
            const checkOwner = (await studioOwnerActOptions(ctx.deps, session)).ownerFence;
            if (checkOwner === undefined) throw new Error("the owner fence is missing");
            const person = { kind: "person" as const, accountId: session.accountId };
            const result = await recheckStudioCut(rt, access.address, {
              stageId, expectedEpoch: epoch, recheckDigest, ownerFence: (tx) => checkOwner(tx, session.accountId, person),
            });
            ctx.json(200, { productionId: access.address.productionId, stageId, ...result });
          } catch (error) {
            if (error instanceof StudioStageCallRefused && error.code === "view_changed") throw new HttpError(409, "view_changed");
            if (!(error instanceof StudioCutRecheckRefused)) throw error;
            if (error.code === "not_found") throw new HttpError(404, "not_found");
            ctx.json(409, { error: error.code, ...(error.reason === undefined ? {} : { reason: error.reason }) });
          }
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/render",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        await guarded(async () => {
          const stageId = editorialStageOf(ctx);
          const access = await accessOf(rt, ctx, session.accountId);
          const epoch = (await assertStudioWorkActive(rt.db, access.address)).epoch;
          const body = bodyOf(ctx, ["viewDigest", "retryFailed"]);
          const digest = viewDigestOf(body);
          if (body["retryFailed"] !== undefined && typeof body["retryFailed"] !== "boolean") throw new HttpError(400, "invalid_body");
          const view = await fencedView(() => rt, access, stageId, await optionsOf(rt, access, ctx));
          if (view.viewDigest !== digest) throw new HttpError(409, "view_changed");
          if (access.viewer.kind === "member" && view.made.kind !== "player") throw new HttpError(404, "not_found");
          const requested = await advanceEditorial(rt, access.address, { stageId, expectedEpoch: epoch, retryFailed: body["retryFailed"] === true });
          if (requested.renderIds.length === 0) throw new HttpError(409, "nothing_to_render");
          ctx.json(200, requested);
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/renders/:renderId",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const renderId = ctx.params["renderId"] ?? "";
          if (!RENDER_ID.test(renderId)) throw new HttpError(404, "not_found");
          const access = await accessOf(rt, ctx, session.accountId);
          const record = await readEditorialRender(rt.db, access.address, renderId);
          if (record === null) throw new HttpError(404, "not_found");
          if (access.viewer.kind === "member") {
            const options = scopedStudioTimelineOptions(rt, access, await optionsOf(rt, access, ctx));
            const frame = await readScopedStudioFrame(rt, access, options, (accountId) => listAgentGrants({ db: rt.db }, accountId));
            if (!frame.phases.some((phase) => phase.stages.some((item) => item.id === record.subject.stageId))) {
              throw new HttpError(404, "not_found");
            }
          }
          ctx.json(200, record);
        });
      },
    },
  ];
  return [...routes, ...loudnessRoutes(rt)].map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
