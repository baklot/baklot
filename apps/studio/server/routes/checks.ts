import { randomUUID } from "node:crypto";
import { controlMediumSchema, type ControlMedium } from "../../../../packages/core/src/studio/common.ts";
import { checkJudgeSchema } from "../../../../packages/core/src/studio/gate-release.ts";
import { StateConflict, type Json } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { StudioAdmissionHeld } from "../../../../packages/pipeline/src/hosted/studio/admission.ts";
import { checksBudgetRefusal, readChecksBudget, StudioChecksBudgetHeld } from "../../../../packages/pipeline/src/hosted/studio/checks-budget.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { loadStudioCheckCandidate, readStudioCheckView, prepareStudioCheckCall, recordStudioCheckCall, StudioCheckRefused, type StudioCheckRefusal } from "../../../../packages/pipeline/src/hosted/studio/control-sets.ts";
import { quoteStudioCheckRead, runStudioCheckSet, studioCheckLatestReadPath, StudioCheckReadUnresolved, type StudioCheckReadQuote } from "../../../../packages/pipeline/src/hosted/studio/control-runs.ts";
import { studioChecksViewOf, studioCheckSetViewOf } from "../../../../packages/pipeline/src/hosted/studio/control-views.ts";
import { studioWebAuthnChallenge } from "../../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { StudioModelCallRefused } from "../../../../packages/pipeline/src/hosted/studio/model-call.ts";
import { StudioWorkStopped } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type { StudioReviewChallenge } from "../../../../packages/core/src/studio/review.ts";
import { StudioChecksFileRefused, STUDIO_CHECKS_MAX_BYTES } from "../checks-store.ts";
import { checksBudgetWebAuthnChallenge, prepareChecksBudget, recordChecksBudget } from "../checks-budget.ts";
import { HttpError, type StudioContext, type StudioRouteModule } from "../http.ts";
import { keysOf } from "../interpreter.ts";
import { studioModelPortOf } from "../model-port.ts";
import { parseMediaRange } from "../media-range.ts";
import { createStudioAssertionVerifier, hasStudioPasskey, relyingPartyOf } from "../passkeys.ts";
import { browserSessionOf, sessionCookieName, sessionTokenOf } from "../session.ts";
import { readBrowserSession, refusals, writeBrowserSession } from "./browser-act.ts";
import type { PasskeySessionOf } from "./passkeys.ts";

const HEX = /^[a-f0-9]{64}$/;
const INSTRUMENT = /^[a-z][a-z0-9-]*$/;
const VIEW = /^sha256:[a-f0-9]{64}$/;
const WHOLE_BODY_LIMIT = 16 * 1024 * 1024;
const statuses: Record<StudioCheckRefusal, number> = { not_found: 404, view_changed: 409, files_missing: 409, run_not_met: 409, note_required: 400, challenge_consumed: 409, challenge_expired: 410, invalid_assertion: 403 };

function params(ctx: StudioContext): { instrument: string; medium: ControlMedium } {
 const instrument = ctx.params.instrument ?? "";
 const medium = controlMediumSchema.safeParse(ctx.params.medium);
 if (!INSTRUMENT.test(instrument) || !medium.success) throw new HttpError(404, "not_found");
 return { instrument, medium: medium.data };
}
function digest(ctx: StudioContext): string {
 const hex = ctx.params.hex ?? "";
 if (!HEX.test(hex)) throw new HttpError(404, "not_found");
 return `sha256:${hex}`;
}
function bodyOf(ctx: StudioContext): Record<string, unknown> {
 const value = ctx.readJson();
 if (value === null || typeof value !== "object" || Array.isArray(value)) throw new HttpError(400, "invalid_body");
 return value as Record<string, unknown>;
}
async function answer(ctx: StudioContext, work: () => Promise<void>): Promise<void> {
 try { await work(); }
 catch (error) {
  if (error instanceof StudioCheckRefused) throw new HttpError(statuses[error.code], error.code);
  if (error instanceof StudioChecksFileRefused) throw new HttpError(error.code === "not_named" ? 409 : error.code === "too_large" ? 413 : 400, error.code);
  if (error instanceof StudioChecksBudgetHeld) { ctx.json(409, { error: error.code, line: error.detail }); return; }
  if (error instanceof StudioAdmissionHeld) { ctx.json(409, { error: error.reason, line: error.detail }); return; }
  if (error instanceof StudioModelCallRefused) { ctx.json(409, { error: error.code, line: "The read may have been submitted. Its outcome must be resolved before another attempt." }); return; }
  if (error instanceof StudioCheckReadUnresolved) { ctx.json(409, { error: "check_incomplete", line: error.message }); return; }
  if (error instanceof StateConflict && !(error instanceof StudioWorkStopped)) { ctx.json(409, { error: "view_changed", line: "The production or its limits changed. Refresh before trying again." }); return; }
  throw error;
 }
}

/** All checks routes are session-only and disclose nothing to a non-confirmer. */
export function checksRoutes(sessionOf: PasskeySessionOf = ctx => browserSessionOf(ctx, { members: true })): StudioRouteModule {
 async function access(ctx: StudioContext, write: boolean) {
  const session = write ? await writeBrowserSession(ctx, sessionOf) : await readBrowserSession(ctx, sessionOf);
  const checks = ctx.deps.checks;
  if (checks === undefined) throw new HttpError(404, "not_found");
  const actor: StudioPerson = { kind: "person", accountId: session.accountId };
  if (!await ctx.deps.db.transaction(tx => checks.store.sources.allowed(actor, tx))) throw new HttpError(404, "not_found");
  return { checks, actor, session };
 }
 async function viewOptions(ctx: StudioContext) {
  const { checks, actor } = await access(ctx, false);
  const hasPasskey = await hasStudioPasskey(ctx.deps.db, actor.accountId);
  return { checks, actor, db: ctx.deps.db, sources: checks.store.sources, hasPasskey: hasPasskey !== false, clock: () => ctx.deps.clock.now(), ...(checks.releaseOverride === undefined ? {} : { release: checks.releaseOverride }) };
 }
 async function detail(ctx: StudioContext, target: { instrument: string; medium: ControlMedium }) {
  const options = await viewOptions(ctx);
  const candidate = await loadStudioCheckCandidate(options.sources, target.instrument, target.medium);
  if (candidate.manifest.kind !== "read") {
   const page = await studioCheckSetViewOf({ ...options, ...target });
   return { ...options, page, quote: null, engineDigest: page.viewDigest, engineJudge: null, budgetRefusal: null };
  }
  const pointer = await ctx.deps.db.get<{ manifestDigest?: unknown; judge?: unknown }>(studioCheckLatestReadPath(target.instrument, target.medium));
  const parsedJudge = checkJudgeSchema.safeParse(pointer?.judge);
  const previous = parsedJudge.success && pointer?.manifestDigest === candidate.manifestDigest ? parsedJudge.data : undefined;
  const port = studioModelPortOf(ctx.deps.vendorFetch);
  const keys = keysOf(ctx.deps);
  let quote: StudioCheckReadQuote | null = null;
  let quoteUnavailable: string | undefined;
  try {
   quote = await quoteStudioCheckRead({ db: ctx.deps.db, sources: options.sources, actor: options.actor, ...target, port, keys, clock: () => ctx.deps.clock.now(), ...(previous === undefined ? {} : { pin: previous }) });
  } catch (error) {
   if (error instanceof StudioAdmissionHeld) quoteUnavailable = error.detail;
   else if (!(error instanceof StudioCheckRefused && error.code === "not_found")) throw error;
  }
  const quoteView = quote === null ? null : { model: quote.model, provider: quote.provider === "gemini" ? "Gemini" : quote.provider === "openai" ? "OpenAI" : quote.provider, identity: quote.identity, instructionsDigest: quote.judge.instructionsDigest, modelRef: quote.judge.model, costMicros: quote.costMicros };
  const budgetRefusal = checksBudgetRefusal(await readChecksBudget(ctx.deps.db, options.actor.accountId), quote?.costMicros);
  const page = await studioCheckSetViewOf({ ...options, ...target, quote: quoteView, ...(quoteUnavailable === undefined ? {} : { quoteUnavailable }) });
  const engineJudge = previous ?? quote?.judge ?? null;
  const engine = await readStudioCheckView(ctx.deps.db, options.sources, target.instrument, target.medium, options.actor, engineJudge);
  return { ...options, page, quote, budgetRefusal, engineDigest: engine.viewDigest, engineJudge };
 }
 return [
  { method: "GET", path: "/api/studio/checks", bearerRefusalStatus: 401, handle: ctx => answer(ctx, async () => { const options = await viewOptions(ctx); ctx.json(200, await studioChecksViewOf(options)); }) },
  { method: "GET", path: "/api/studio/checks/files/sha256/:hex", bearerRefusalStatus: 401, handle: ctx => answer(ctx, async () => {
   const { checks, actor } = await access(ctx, false);
   const sha256 = digest(ctx);
   const address = { accountId: actor.accountId, productionId: "studio-checks" };
   const item = await checks.store.media.stat(address, sha256);
   if (item === null) throw new HttpError(404, "not_found");
   const header = ctx.headers.range;
   const range = Array.isArray(header) ? "invalid" : parseMediaRange(header, item.bytes);
   if (range === "invalid" || (range === null && item.bytes > WHOLE_BODY_LIMIT)) { ctx.send(416, { "content-range": `bytes */${item.bytes}`, "cache-control": "private, no-store" }, ""); return; }
   const selected = range ?? { start: 0, end: item.bytes - 1 };
   const bytes = await checks.store.media.readRange(address, sha256, selected, ctx.signal);
   if (bytes === null) throw new HttpError(404, "not_found");
   ctx.send(range === null ? 200 : 206, { "content-type": item.mediaType, "content-length": String(bytes.length), "accept-ranges": "bytes", "cache-control": "private, no-store", ...(range === null ? {} : { "content-range": `bytes ${selected.start}-${selected.end}/${item.bytes}` }) }, bytes);
  }) },
  { method: "PUT", path: "/api/studio/checks/files/sha256/:hex", bodyLimit: STUDIO_CHECKS_MAX_BYTES, bearerRefusalStatus: 401,
   authorizeBody: async ctx => { await access(ctx, true); digest(ctx); },
   handle: ctx => answer(ctx, async () => { const { checks } = await access(ctx, true); await checks.store.put(digest(ctx), ctx.body); ctx.json(200, { stored: true }); }) },
  { method: "GET", path: "/api/studio/checks/:instrument/:medium", bearerRefusalStatus: 401, handle: ctx => answer(ctx, async () => { ctx.json(200, (await detail(ctx, params(ctx))).page); }) },
  { method: "POST", path: "/api/studio/checks/:instrument/:medium/runs", bearerRefusalStatus: 401, handle: ctx => answer(ctx, async () => {
   const { checks, actor } = await access(ctx, true); const target = params(ctx); const body = bodyOf(ctx);
   if (typeof body.viewDigest !== "string" || !VIEW.test(body.viewDigest) || (body.judge !== undefined && typeof body.judge !== "boolean") || Object.keys(body).some(key => !["viewDigest", "judge"].includes(key))) throw new HttpError(400, "invalid_body");
   const current = await detail(ctx, target);
   if (current.page.viewDigest !== body.viewDigest || current.page.word === "In progress") throw new StudioCheckRefused("view_changed");
   if (body.judge === true && current.budgetRefusal !== null) throw new StudioChecksBudgetHeld(current.budgetRefusal);
   if (body.judge === true && current.quote === null) throw new StudioAdmissionHeld("route_unavailable", current.page.actions.judge?.disabledLine ?? "No model is available.");
   if ((body.judge === true) !== (current.page.kind === "read")) throw new HttpError(400, "invalid_body");
   const progressPath = `studioChecks/${target.instrument}~${target.medium}/progress/current`;
   const progressId = randomUUID();
   await ctx.deps.db.transaction(async tx => {
    if (!await checks.store.sources.allowed(actor, tx)) throw new StudioCheckRefused("not_found");
    const progress = await tx.get<{ expiresAt?: unknown }>(progressPath);
    if (typeof progress?.expiresAt === "number" && progress.expiresAt > ctx.deps.clock.now()) throw new StudioCheckRefused("view_changed");
    tx.set(progressPath, { format: "studio-check-progress-v1", id: progressId, manifestDigest: current.page.details.manifestDigest, expiresAt: ctx.deps.clock.now() + 30 * 60_000 });
   });
   try {
    const run = await runStudioCheckSet({ db: ctx.deps.db, sources: checks.store.sources, measure: checks.measure, actor, ...target, viewDigest: current.engineDigest,
    ...(body.judge === true && current.quote !== null ? { judge: current.quote.judge, port: studioModelPortOf(ctx.deps.vendorFetch), keys: keysOf(ctx.deps), clock: () => ctx.deps.clock.now() } : {}) });
    ctx.json(200, { runId: run.runId });
   } finally {
    await ctx.deps.db.transaction(async tx => {
     const progress = await tx.get<{ id?: unknown }>(progressPath);
     if (progress?.id === progressId) tx.delete(progressPath);
    });
   }
  }) },
  { method: "POST", path: "/api/studio/checks/:instrument/:medium/calls/prepare", bearerRefusalStatus: 401, handle: ctx => answer(ctx, async () => {
   const { checks, actor } = await access(ctx, true); const target = params(ctx); const body = bodyOf(ctx);
   if (typeof body.viewDigest !== "string" || !VIEW.test(body.viewDigest) || (body.call !== "accept" && body.call !== "send_back") || !(body.note === null || typeof body.note === "string") || Object.keys(body).some(key => !["viewDigest", "call", "note"].includes(key))) throw new HttpError(400, "invalid_body");
   if (await hasStudioPasskey(ctx.deps.db, actor.accountId) === false) throw new HttpError(409, "passkey_required");
   const current = await detail(ctx, target);
   if (current.page.viewDigest !== body.viewDigest || current.page.word === "In progress") throw new StudioCheckRefused("view_changed");
   const prepared = await prepareStudioCheckCall(ctx.deps.db, target.instrument, target.medium, { actor, viewDigest: current.engineDigest, call: body.call, note: body.note, judge: current.engineJudge }, { sources: checks.store.sources, clock: () => ctx.deps.clock.now() });
   ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: studioWebAuthnChallenge(prepared.challenge as unknown as StudioReviewChallenge) });
  }) },
  { method: "POST", path: "/api/studio/checks/:instrument/:medium/calls/record", bearerRefusalStatus: 401, handle: ctx => answer(ctx, async () => {
   const { checks, actor } = await access(ctx, true); const target = params(ctx); const body = bodyOf(ctx);
   if (typeof body.challengeId !== "string" || !Object.hasOwn(body, "response") || Object.keys(body).some(key => !["challengeId", "response"].includes(key))) throw new HttpError(400, "invalid_body");
   const call = await recordStudioCheckCall(ctx.deps.db, target.instrument, target.medium, { actor, challengeId: body.challengeId, response: body.response as Json }, { sources: checks.store.sources, clock: () => ctx.deps.clock.now(), verifier: createStudioAssertionVerifier({ db: ctx.deps.db, rp: relyingPartyOf(ctx.deps.config), person: actor }) });
   ctx.json(200, { callId: call.callId });
  }) },
  { method: "POST", path: "/api/studio/checks/budget/options", bearerRefusalStatus: 401, handle: ctx => refusals(async () => {
   const { actor, session } = await access(ctx, true);
   const prepared = await prepareChecksBudget(ctx.deps, actor, ctx.readJson(), session.ownerBinding ?? sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config)));
   ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: checksBudgetWebAuthnChallenge(prepared), expiresAt: prepared.challenge.expiresAt });
  }) },
  { method: "POST", path: "/api/studio/checks/budget", bearerRefusalStatus: 401, handle: ctx => refusals(async () => {
   const { actor, session } = await access(ctx, true);
   const record = await recordChecksBudget(ctx.deps, relyingPartyOf(ctx.deps.config), actor, ctx.readJson(), session.ownerBinding ?? sessionTokenOf(ctx.headers, sessionCookieName(ctx.deps.config)));
   ctx.json(200, { kind: record.kind, at: record.at, after: record.after });
  }) },
 ];
}
