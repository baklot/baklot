import { creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import { validateReviewMediaRecord, type ReviewMediaFailure } from "../../../../packages/core/src/studio/review-media.ts";
import { hostedProductionPath, type Production } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { StudioAccessRefused, studioAccessOf, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioAudioReviewSourceScope, type StudioAudioConsentScope } from "../../../../packages/pipeline/src/hosted/studio/audio/consent.ts";
import { productionMedium } from "../../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import { isImportedState } from "../../../../packages/pipeline/src/hosted/studio/imported-kind.ts";
import { studioDigest, type StudioRuntime } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { StudioGreenlightRefused } from "../../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { loadStudioReviewState, StudioDecisionRefused } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { readStudioReviewSource, requestStudioReviewMedia, studioReviewMediaFor, studioReviewMediaFrom, studioViewingDigests, StudioReviewMediaRefused, type StudioReviewRuntime } from "../../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { StudioReviewWorkFullError } from "../../../../packages/pipeline/src/hosted/studio/review-media-index.ts";
import { assertStudioMemberMediaNoteAccess, assertStudioNoteStageAccess, assertStudioReviewFence, readStudioHistory, readStudioNotesCalls, StudioReviewRefused, writeStudioNoteAnswer } from "../../../../packages/pipeline/src/hosted/studio/review-pages.ts";
import { assertStudioWorkActive } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { readScopedStudioStageView, scopedStudioTimelineOptions, studioReviewMediaEligible } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { StudioStageCallRefused, type StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioStageModuleFor } from "../../../../packages/pipeline/src/hosted/studio/stages/modules.ts";
import { StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { hasStudioPasskey } from "../passkeys.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;
const MEDIA_ID = /^rm_[a-f0-9]{40}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const FAILURE_LINES: Readonly<Record<ReviewMediaFailure["code"], string>> = {
  source_missing: "A file this needs is missing.", source_unreadable: "A file could not be read.",
  too_long: "It is longer than the player can show.", worker_unavailable: "The studio's media tool did not answer.",
  invalid_source: "What this stage gave to show is not valid.",
};
const STATUS: Readonly<Record<string, number>> = {
  invalid_body: 400, not_allowed: 403, not_author: 403, not_found: 404, not_studio: 404, not_eligible: 404,
  already_answered: 409, not_open: 409, nothing_to_show: 409, invalid_source: 409, read_only: 409, view_changed: 409,
};

async function guarded<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); }
  catch (error) {
    if (error instanceof StudioReviewWorkFullError) throw new HttpError(409, error.code);
    if (error instanceof StudioAccessRefused || error instanceof StudioReviewRefused || error instanceof StudioStageCallRefused
      || error instanceof StudioViewRefused || error instanceof StudioReviewMediaRefused
      || error instanceof StudioGreenlightRefused || error instanceof StudioDecisionRefused) {
      const status = STATUS[error.code];
      const code = error.code === "not_studio" || error.code === "not_eligible" ? "not_found"
        : error.code === "invalid_source" ? "nothing_to_show" : error.code;
      if (status !== undefined) throw new HttpError(status, code);
    }
    throw error;
  }
}

function stageOf(ctx: StudioContext): StageId {
  const result = creativeStationSchema.safeParse(ctx.params["stageId"]);
  if (!result.success) throw new HttpError(404, "not_found");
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
    timeZone: TIME_ZONE.test(requested) ? requested : "UTC"
  };
}

function bodyOf(ctx: StudioContext, allowed: readonly string[]): Record<string, unknown> {
  const value = ctx.readJson();
  if (typeof value !== "object" || value === null || Array.isArray(value) || Object.keys(value).some((key) => !allowed.includes(key))) throw new HttpError(400, "invalid_body");
  return value as Record<string, unknown>;
}

function viewDigestOf(body: Record<string, unknown>): string {
  const digest = body["viewDigest"];
  if (typeof digest !== "string" || digest.length < 1 || digest.length > 2000) throw new HttpError(400, "invalid_body");
  return digest;
}

/** The source fence brackets the shared member projection before its digest is accepted. */
async function fencedView(rt: StudioRuntime, access: StudioAccess, stageId: StageId, options: StudioStageViewOptions) {
  const owner = { kind: "person" as const, accountId: access.address.accountId };
  const scoped = scopedStudioTimelineOptions(rt, access, options);
  const before = await readStudioStageCallView(rt, access.address, owner, stageId, scoped);
  const view = await readScopedStudioStageView(rt, access, stageId, scoped, (accountId) => listAgentGrants({ db: rt.db }, accountId));
  const after = await readStudioStageCallView(rt, access.address, owner, stageId, scoped);
  if (studioDigest(before.fence) !== studioDigest(after.fence) || before.viewDigest !== after.viewDigest) throw new StudioReviewRefused("view_changed");
  return { view, call: after };
}

/** The server mounts this with the same runtime used by the stage routes. */
export function studioReviewRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: StudioRouteModule = [
    {
      method: "GET", path: "/api/studio/productions/:id/notes-calls",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session.accountId);
          const options = await optionsOf(rt, access, ctx);
          ctx.json(200, await readStudioNotesCalls(rt, access, options.reads, (accountId) => listAgentGrants({ db: rt.db }, accountId), options.timeZone));
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/history",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session.accountId);
          const options = await optionsOf(rt, access, ctx);
          ctx.json(200, await readStudioHistory(rt, access, options.reads, (accountId) => listAgentGrants({ db: rt.db }, accountId), options.timeZone));
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/notes/:noteId/answer",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        await guarded(async () => {
          const stageId = stageOf(ctx), noteId = ctx.params["noteId"] ?? "";
          if (!NOTE_ID.test(noteId)) throw new HttpError(404, "not_found");
          const access = await accessOf(rt, ctx, session.accountId);
          const body = bodyOf(ctx, ["viewDigest", "body"]);
          const digest = viewDigestOf(body), text = body["body"];
          if (typeof text !== "string" || text.length === 0 || [...text].length > 2000) throw new HttpError(400, "invalid_body");
          const expectedEpoch = await rt.db.transaction(async (tx) => {
            await assertStudioNoteStageAccess(tx, access, stageId);
            return (await assertStudioWorkActive(tx, access.address)).epoch;
          });
          const options = await optionsOf(rt, access, ctx);
          const { view, call } = await fencedView(rt, access, stageId, options);
          if (view.viewDigest !== digest) throw new StudioReviewRefused("view_changed");
          const note = view.notes.find((item) => item.id === noteId);
          if (access.viewer.kind === "member" && note === undefined) throw new HttpError(404, "not_found");
          const result = await rt.db.transaction(async (tx) => {
            await assertStudioNoteStageAccess(tx, access, stageId);
            await assertStudioWorkActive(tx, access.address, expectedEpoch);
            if (access.viewer.kind === "member" && note !== undefined) {
              await assertStudioMemberMediaNoteAccess(tx, access, note.anchor, note.madeOn,
                view.made.kind === "player" ? view.made.player.stageId : null);
            }
            return writeStudioNoteAnswer(tx, access, {
              stageId, noteId, body: text, at: new Date((rt.clock ?? Date.now)()).toISOString(), view: call, expectedEpoch,
            });
          });
          ctx.json(200, result);
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/review-media",
      handle: async (ctx) => {
        const session = await requireSignedInWrite(ctx, { members: true });
        await guarded(async () => {
          const stageId = stageOf(ctx), access = await accessOf(rt, ctx, session.accountId);
          // An import shows its records and is never played: no review copy is made for it, whatever stage or digest is named. This
          // comes before the view is read, so the answer does not depend on what the stage has to show (LANE-RECONCILE 185).
          const stored = await rt.db.get<Production>(hostedProductionPath(access.address.accountId, access.address.productionId));
          if (stored !== null && isImportedState(stored.state)) throw new HttpError(409, "read_only");
          const epoch = await rt.db.transaction(async (tx) => {
            await assertStudioNoteStageAccess(tx, access, stageId);
            return (await assertStudioWorkActive(tx, access.address)).epoch;
          });
          const body = bodyOf(ctx, ["viewDigest"]), digest = viewDigestOf(body);
          const options = await optionsOf(rt, access, ctx);
          const { view, call } = await fencedView(rt, access, stageId, options);
          if (view.viewDigest !== digest) throw new StudioReviewRefused("view_changed");
          if (access.viewer.kind === "member" && view.made.kind !== "player") throw new HttpError(404, "not_found");
          const hook = studioStageModuleFor(stageId, await productionMedium(rt.db, access.address)).reviewSource;
          const currentVersion = view.made.kind === "player" ? view.made.player.current : view.version;
          if (hook === undefined || currentVersion === null || !("media" in rt)) throw new HttpError(409, "nothing_to_show");
          if (access.viewer.kind === "member" && (view.made.kind !== "player" || view.made.player.stageId !== stageId ||
            !view.made.player.timelines.some((timeline) => timeline.version === currentVersion))) throw new HttpError(404, "not_found");
          const versions = access.viewer.kind === "member" ? [currentVersion]
            : currentVersion > 1 ? [currentVersion - 1, currentVersion] : [currentVersion];
          const candidates = await Promise.all(versions.map((version) => hook(rt, access.address, version, stageId)));
          for (const [index, source] of candidates.entries()) {
            if (source !== null && (source.productionId !== access.address.productionId || source.stageId !== stageId || source.version !== versions[index])) throw new HttpError(409, "nothing_to_show");
          }
          const sources = candidates.filter((source) => source !== null);
          if (sources.length === 0 || !sources.some((source) => source.version === currentVersion)) throw new HttpError(409, "nothing_to_show");
          const consentSnapshot = await captureStudioAudioConsent(rt.db, access.address);
          const results = [];
          for (const source of sources) {
            const consent = await rt.db.transaction((tx) => studioAudioReviewConsent(tx, access.address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, studioAudioReviewSourceScope(source)));
            if (!consent.covered) {
              if (source.version === currentVersion) throw new HttpError(404, "not_found");
              continue;
            }
            results.push(await requestStudioReviewMedia(rt as StudioReviewRuntime, access.address, source, access.person, async (tx) => {
              await assertStudioNoteStageAccess(tx, access, stageId);
              await assertStudioReviewFence(tx, access, call);
              if (access.viewer.kind === "member") {
                const [review, media] = await Promise.all([
                  loadStudioReviewState(tx, access.address), studioReviewMediaFrom(tx, access.address, stageId, source.version),
                ]);
                if (media === null || !studioReviewMediaEligible(review, access.viewer.role, access.person.accountId, studioViewingDigests(media))) {
                  throw new StudioReviewRefused("not_found");
                }
              }
            }, epoch));
          }
          ctx.json(200, { ids: results.map((result) => result.id), started: results.some((result) => result.started) });
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/stages/:stageId/review-media/:recordId",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const stageId = stageOf(ctx), id = ctx.params["recordId"] ?? "";
          if (!MEDIA_ID.test(id)) throw new HttpError(404, "not_found");
          const access = await accessOf(rt, ctx, session.accountId);
          const options = await optionsOf(rt, access, ctx);
          const { view, call } = await fencedView(rt, access, stageId, options);
          if (access.viewer.kind === "member") {
            if (view.made.kind !== "player") throw new HttpError(404, "not_found");
            const player = view.made.player as { readonly records?: readonly string[]; readonly timelines: readonly { readonly otio: { readonly artifactId: string } }[] };
            if (!(player.records ?? []).includes(id) && !player.timelines.some((timeline) => timeline.otio.artifactId === id)) throw new HttpError(404, "not_found");
          }
          const raw = await rt.db.get<unknown>(`${hostedProductionPath(access.address.accountId, access.address.productionId)}/reviewMedia/${id}`);
          const checked = validateReviewMediaRecord(raw);
          const currentVersion = view.made.kind === "player" ? view.made.player.current : view.version;
          if (!checked.valid || checked.value.id !== id || checked.value.stageId !== stageId
            || checked.value.productionId !== access.address.productionId || currentVersion === null
            || checked.value.version > currentVersion) throw new HttpError(404, "not_found");
          const read = await studioReviewMediaFor(rt.db, access.address, stageId, checked.value.version);
          if (read === null || read.record.id !== id) throw new HttpError(404, "not_found");
          const consentSnapshot = await captureStudioAudioConsent(rt.db, access.address);
          let consentScope: StudioAudioConsentScope = { refs: [], digests: [] };
          if (consentSnapshot.medium === "audio") {
            if (!rt.media) throw new HttpError(404, "not_found");
            try { consentScope = studioAudioReviewSourceScope(await readStudioReviewSource({ db: rt.db, media: rt.media }, access.address, read.record)); }
            catch { throw new HttpError(404, "not_found"); }
          }
          await rt.db.transaction(async (tx) => {
            await assertStudioNoteStageAccess(tx, access, stageId);
            await assertStudioReviewFence(tx, access, call);
            if (studioDigest(await studioReviewMediaFrom(tx, access.address, stageId, checked.value.version)) !== studioDigest(read)) throw new HttpError(404, "not_found");
            if (!(await studioAudioReviewConsent(tx, access.address, new Date((rt.clock ?? Date.now)()).toISOString(), consentSnapshot, consentScope)).covered) throw new HttpError(404, "not_found");
          });
          const state = read.state.state;
          const line = state === "finished" ? "" : state === "failed" && read.state.failure !== null
            ? `The review copy could not be made. ${FAILURE_LINES[read.state.failure.code]}` : "Preparing this for review.";
          ctx.json(200, { state, line });
        });
      },
    },
  ];
  return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
