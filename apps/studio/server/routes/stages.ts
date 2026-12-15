import { anchorSchema, creativeStationSchema } from "../../../../packages/core/src/studio/common.ts";
import type { StageNoteAnchor } from "../../../../packages/core/src/studio/stage-note.ts";
import { hostedProductionPath, type Json, type Production } from "../../../../packages/pipeline/src/hosted/production-state.ts";
import { isImportedState } from "../../../../packages/pipeline/src/hosted/studio/imported-kind.ts";
import { readImportedRecordText } from "../../../../packages/pipeline/src/hosted/studio/imported.ts";
import { isStudioState } from "../../../../packages/pipeline/src/hosted/studio/kind.ts";
import type { StudioPerson } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioAccessOf, StudioAccessRefused, type StudioAccess } from "../../../../packages/pipeline/src/hosted/studio/access.ts";
import { productionMedium } from "../../../../packages/pipeline/src/hosted/studio/commission-store.ts";
import { readStudioTranscripts } from "../../../../packages/pipeline/src/hosted/studio/audio/transcripts.ts";
import { captureStudioAudioConsent, studioAudioReviewConsent, studioConsentHeldLine } from "../../../../packages/pipeline/src/hosted/studio/audio/consent.ts";
import { readStudioArtifact } from "../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { openStudioMemberReview } from "../../../../packages/pipeline/src/hosted/studio/member-open.ts";
import { readScopedStudioHome, readScopedStudioFrame, readScopedStudioStageView } from "../../../../packages/pipeline/src/hosted/studio/scope.ts";
import { isStudioCutRecheckStage, readStudioCutRecheckOffer } from "../../../../packages/pipeline/src/hosted/studio/editorial/cut-recheck.ts";
import { readStudioHomeGroups } from "../../../../packages/pipeline/src/hosted/studio/shared-views.ts";
import { isStudioProductionArchived } from "../../../../packages/pipeline/src/hosted/studio/production-listing.ts";
import { readStudioArchivedView } from "../../../../packages/pipeline/src/hosted/studio/production-archive.ts";
import { assertStudioWorkActive } from "../../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import { assertStudioNoteStageAccess, StudioReviewRefused } from "../../../../packages/pipeline/src/hosted/studio/review-pages.ts";
import { StudioRoundRefused } from "../../../../packages/pipeline/src/hosted/studio/rounds.ts";
import {
  studioPinStageNote,
  studioPrepareStageDecision,
  studioRecordStageDecision,
  studioStageCall,
  studioWithdrawStageNote,
  type StudioRuntime,
} from "../../../../packages/pipeline/src/hosted/studio/front-door.ts";
import { studioRetryHeldStep } from "../../../../packages/pipeline/src/hosted/studio/production-retry.ts";
import { StudioGreenlightRefused, studioWebAuthnChallenge } from "../../../../packages/pipeline/src/hosted/studio/greenlight.ts";
import { STUDIO_GATE_RELEASE } from "../../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { StudioDecisionRefused } from "../../../../packages/pipeline/src/hosted/studio/review.ts";
import { assertStageCallReady, StudioStageCallRefused, type StageId } from "../../../../packages/pipeline/src/hosted/studio/stage-calls.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "../../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import { studioStageModuleFor } from "../../../../packages/pipeline/src/hosted/studio/stages/modules.ts";
import { studioProductionOf, StudioViewRefused } from "../../../../packages/pipeline/src/hosted/studio/views.ts";
import { HttpError, type StudioContext, type StudioRoute, type StudioRouteModule } from "../http.ts";
import { listAgentGrants } from "../oauth.ts";
import { createStudioAssertionVerifier, hasStudioPasskey, relyingPartyOf } from "../passkeys.ts";
import { requireBrowserSession, requireSignedInWrite } from "../session.ts";

const PRODUCTION_ID = /^[A-Za-z0-9_-]{1,100}$/;
const TIME_ZONE = /^[A-Za-z0-9_+\-/]{1,64}$/;
const NOTE_ID = /^note_[A-Za-z0-9_-]{1,123}$/;
const SHOT_ID = /^[A-Za-z0-9_.-]{1,100}$/;
const RETRY_ID = /^retry_[a-f0-9]{32}$/;
const CHALLENGE_ID = /^[A-Za-z0-9_-]{1,200}$/;
const DIGEST_MAX_LENGTH = 2000;

/** Status and code only: engine messages and record contents never reach a refusal body. */
const REFUSAL_STATUS: Readonly<Record<string, number>> = {
  invalid_body: 400,
  invalid_input: 400,
  invalid_payload: 400,
  note_required: 400,
  note_unpinned: 400,
  forbidden: 403,
  invalid_assertion: 403,
  not_author: 403,
  not_allowed: 403,
  not_eligible: 403,
  not_found: 404,
  not_studio: 404,
  binding_moved: 409,
  already_answered: 409,
  choice_unavailable: 409,
  challenge_consumed: 409,
  conflict: 409,
  model_not_eligible: 409,
  not_a_decision: 409,
  not_open: 409,
  not_ready: 409,
  not_waiting: 409,
  notes_open: 409,
  price_changed: 409,
  price_unconfirmed: 409,
  passkey_required: 409,
  unsupported_in_m1: 409,
  version_superseded: 409,
  view_changed: 409,
  challenge_expired: 410,
};

async function guarded<T>(action: () => Promise<T>, ctx?: StudioContext): Promise<T | void> {
  try {
    return await action();
  } catch (error) {
    if (ctx !== undefined && error instanceof StudioStageCallRefused
      && (error.code === "not_ready" || error.code.startsWith("join_needs_repair:")) && error.line !== undefined) {
      ctx.json(409, { error: error.code, line: error.line });
      return;
    }
    if (error instanceof StudioStageCallRefused || error instanceof StudioViewRefused || error instanceof StudioGreenlightRefused || error instanceof StudioDecisionRefused || error instanceof StudioAccessRefused || error instanceof StudioReviewRefused || error instanceof StudioRoundRefused) {
      const status = error instanceof StudioStageCallRefused && error.code.startsWith("join_needs_repair:") ? 409 : REFUSAL_STATUS[error.code];
      if (status !== undefined) throw new HttpError(status, error.code === "not_studio" ? "not_found" : error.code);
    }
    throw error;
  }
}

function stageOf(ctx: StudioContext): StageId {
  const result = creativeStationSchema.safeParse(ctx.params["stageId"]);
  if (!result.success) throw new HttpError(404, "not_found");
  return result.data;
}

async function addressOf(rt: StudioRuntime, ctx: StudioContext, accountId: string): Promise<StudioAddress> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  const address = { accountId, productionId };
  // An import is read and reviewed by its owner: its calls and notes are recorded and start nothing.
  const production = await rt.db.get<Production>(hostedProductionPath(accountId, productionId));
  if (production === null || !(isStudioState(production.state) || isImportedState(production.state))) throw new HttpError(404, "not_found");
  if (await isStudioProductionArchived(rt.db, address)) throw new HttpError(404, "not_found");
  return address;
}

async function accessOf(rt: StudioRuntime, ctx: StudioContext, session: { readonly accountId: string; readonly email: string }): Promise<StudioAccess> {
  const productionId = ctx.params["id"] ?? "";
  if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
  return studioAccessOf(rt.db, session, productionId);
}

function timeZoneOf(value: unknown): string {
  return typeof value === "string" && TIME_ZONE.test(value) ? value : "";
}

async function optionsOf(rt: StudioRuntime, accountId: string, timeZone: string, personAccountId = accountId): Promise<StudioStageViewOptions> {
  const [agentGrants, passkey] = await Promise.all([
    listAgentGrants({ db: rt.db }, accountId),
    hasStudioPasskey(rt.db, personAccountId),
  ]);
  // An older account may have an unknown passkey state. Keep Accept enabled; the passkey step tells the person when the browser has none.
  return { reads: { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants }, hasPasskey: passkey !== false, timeZone };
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

/** The digest of the starts lines the page showed, when it showed any. A price that changed since is refused as such. */
function startsDigestOf(body: Record<string, unknown>): { readonly startsDigest: string } | Record<string, never> {
  const value = body["startsDigest"];
  if (value === undefined) return {};
  if (typeof value !== "string" || value.length === 0 || value.length > DIGEST_MAX_LENGTH) throw new HttpError(400, "invalid_body");
  return { startsDigest: value };
}

function callOf(body: Record<string, unknown>): "accept" | "send_back" {
  const call = body["call"];
  if (call !== "accept" && call !== "send_back") throw new HttpError(400, "invalid_body");
  return call;
}

/** The call a prepare may name: Accept or Send back, or Choose on a decision that offers choices. */
function prepareCallOf(body: Record<string, unknown>): "accept" | "send_back" | "choose" {
  const call = body["call"];
  if (call !== "accept" && call !== "send_back" && call !== "choose") throw new HttpError(400, "invalid_body");
  return call;
}

const CHOICE_ID = /^[A-Za-z0-9._:/-]{1,200}$/;
/** A choice is named exactly when the call is Choose. */
function choiceOf(body: Record<string, unknown>, call: "accept" | "send_back" | "choose"): string | undefined {
  const choice = body["choice"];
  if (call !== "choose") {
    if (choice !== undefined) throw new HttpError(400, "invalid_body");
    return undefined;
  }
  if (typeof choice !== "string" || !CHOICE_ID.test(choice)) throw new HttpError(400, "invalid_body");
  return choice;
}

function candidateOf(body: Record<string, unknown>): { readonly candidateId: string; readonly viewDigest: string } | undefined {
  const value = body["candidate"];
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new HttpError(400, "invalid_body");
  const fields = value as Record<string, unknown>;
  if (Object.keys(fields).some((key) => key !== "candidateId" && key !== "viewDigest") ||
    typeof fields["candidateId"] !== "string" || !/^cand_[a-f0-9]{32}$/.test(fields["candidateId"]) ||
    typeof fields["viewDigest"] !== "string" || !/^sha256:[a-f0-9]{64}$/.test(fields["viewDigest"])) throw new HttpError(400, "invalid_body");
  return { candidateId: fields["candidateId"], viewDigest: fields["viewDigest"] };
}

function noteBodyOf(body: Record<string, unknown>): { viewDigest: string; body: string; anchor?: StageNoteAnchor; candidate?: { candidateId: string; viewDigest: string } } {
  const viewDigest = viewDigestOf(body);
  const text = body["body"];
  if (typeof text !== "string" || text.length === 0 || [...text].length > 2000) throw new HttpError(400, "invalid_body");
  const candidate = candidateOf(body);
  const anchor = body["anchor"];
  if (anchor === undefined) return { viewDigest, body: text, ...(candidate === undefined ? {} : { candidate }) };
  const parsed = anchorSchema.safeParse(anchor);
  if (!parsed.success || candidate !== undefined) throw new HttpError(400, "invalid_body");
  return { viewDigest, body: text, anchor: parsed.data };
}

function personOf(accountId: string): StudioPerson {
  return { kind: "person", accountId };
}

/** Account identity and write authority come only from the browser session. */
export function stageRoutes(rt: StudioRuntime): StudioRouteModule {
  const routes: readonly StudioRoute[] = [
    {
      method: "GET", path: "/api/studio/home",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const options = await optionsOf(rt, session.accountId, timeZoneOf(ctx.url.searchParams.get("tz")));
          const home = await readScopedStudioHome(rt, session, options, (accountId) => listAgentGrants({ db: rt.db }, accountId));
          const grouping = session.standing === "owner" ? await readStudioHomeGroups(rt.db, session.accountId, personOf(session.accountId), home.items) : undefined;
          ctx.json(200, grouping === undefined ? home : { ...home, grouping });
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id",
      handle: async (ctx) => {
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const productionId = ctx.params["id"] ?? "";
          if (!PRODUCTION_ID.test(productionId)) throw new HttpError(404, "not_found");
          const ownAddress = { accountId: session.accountId, productionId };
          if (session.standing === "owner" && await isStudioProductionArchived(rt.db, ownAddress)) {
            const archived = (await readStudioArchivedView(rt, session.accountId, personOf(session.accountId))).items.find((item) => item.productionId === productionId);
            if (archived !== undefined) {
              ctx.json(409, { error: "archived", productionId: archived.productionId, title: archived.title, archivedAt: archived.archivedAt, spend: archived.spend });
              return;
            }
          }
          const access = await studioAccessOf(rt.db, session, productionId);
          const options = await optionsOf(rt, access.address.accountId, timeZoneOf(ctx.url.searchParams.get("tz")), session.accountId);
          ctx.json(200, await readScopedStudioFrame(rt, access, options, (accountId) => listAgentGrants({ db: rt.db }, accountId)));
        });
      },
    },
    {
      method: "GET", path: "/api/studio/productions/:id/stages/:stageId",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          const options = await optionsOf(rt, access.address.accountId, timeZoneOf(ctx.url.searchParams.get("tz")), session.accountId);
          if (access.viewer.kind === "member" && (stageId === "storyboard" || stageId === "cut-review")) {
            await openStudioMemberReview(rt, access, stageId, options);
          }
          const view = await readScopedStudioStageView(rt, access, stageId, options, (accountId) => listAgentGrants({ db: rt.db }, accountId));
          if (stageId === "pages" && !("imported" in view && view.imported === true) && "blocks" in view.made) {
            const blocks = view.made.blocks;
            const pages = blocks.filter((block) => block.type === "page" && block.artifactId !== null && block.revision !== null);
            if (pages.length > 0) {
              const snapshot = await captureStudioAudioConsent(rt.db, access.address);
              const refs = await Promise.all(pages.map(async (page) => {
                if (page.type !== "page" || page.artifactId === null || page.revision === null) throw new HttpError(409, "view_changed");
                const artifact = await readStudioArtifact(rt.db, { ...access.address, artifactId: page.artifactId, revision: page.revision });
                if (artifact === null) throw new HttpError(409, "view_changed");
                return { artifactId: page.artifactId, revision: page.revision, digest: artifact.revision.digest };
              }));
              if (!(await rt.db.transaction((tx) => studioAudioReviewConsent(tx, access.address, new Date((rt.clock ?? Date.now)()).toISOString(), snapshot, { refs, digests: [] }))).covered) throw new HttpError(409, "view_changed");
            }
            const spoken = blocks.flatMap((block, index) => block.type === "heading" && block.text.startsWith("As it was spoken: ")
              ? [{ id: block.text.slice("As it was spoken: ".length), next: blocks[index + 1] }] : []);
            if (spoken.length > 0) {
              const current = await readStudioTranscripts(rt.db, access.address, rt.clock);
              for (const item of spoken) {
                const transcript = current.find((entry) => entry.recordingId === item.id);
                const expected = transcript === undefined ? null : "withheld" in transcript ? studioConsentHeldLine(transcript.withheld) : transcript.text;
                if (item.next?.type !== "read" || item.next.text !== expected) throw new HttpError(409, "view_changed");
              }
            }
          }
          const recheck = session.standing === "owner" && access.viewer.kind === "owner" && isStudioCutRecheckStage(stageId)
            && !("imported" in view && view.imported)
            ? await readStudioCutRecheckOffer(rt, access.address, stageId) : null;
          ctx.json(200, recheck === null ? view : { ...view, recheck });
        });
      },
    },
    {
      // The text of a held document of an imported production, which the stage's records block opens with Read the record (L-K 4.5).
      method: "GET", path: "/api/studio/productions/:id/stages/:stageId/imported/:recordId",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireBrowserSession(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          const recordId = ctx.params["recordId"] ?? "";
          const record = /^r-[0-9a-f]{24}$/.test(recordId) ? await readImportedRecordText(rt.db, access.address, stageId, recordId) : null;
          if (record === null) throw new HttpError(404, "not_found");
          ctx.json(200, record);
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/notes",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          const body = objectBody(ctx, ["viewDigest", "body", "anchor", "candidate", "tz"]);
          const input = noteBodyOf(body);
          const expectedEpoch = await rt.db.transaction(async (tx) => {
            await assertStudioNoteStageAccess(tx, access, stageId);
            return (await assertStudioWorkActive(tx, access.address)).epoch;
          });
          const options = await optionsOf(rt, access.address.accountId, timeZoneOf(body["tz"]), session.accountId);
          ctx.json(200, await studioPinStageNote(rt, access.address, {
            person: access.person, access, stageId, expectedEpoch, ...input,
            ownerAgentGrants: (accountId) => listAgentGrants({ db: rt.db }, accountId)
          }, options));
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/notes/:noteId/withdraw",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx, { members: true });
        const noteId = ctx.params["noteId"] ?? "";
        if (!NOTE_ID.test(noteId)) throw new HttpError(404, "not_found");
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          objectBody(ctx, []);
          const expectedEpoch = await rt.db.transaction(async (tx) => {
            await assertStudioNoteStageAccess(tx, access, stageId);
            return (await assertStudioWorkActive(tx, access.address)).epoch;
          });
          const options = await optionsOf(rt, access.address.accountId, "UTC", session.accountId);
          ctx.json(200, await studioWithdrawStageNote(rt, access.address, {
            person: access.person, stageId, noteId, access, options, expectedEpoch,
            ownerAgentGrants: (accountId) => listAgentGrants({ db: rt.db }, accountId)
          }));
        });
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/calls",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx);
        await guarded(async () => {
          const address = await addressOf(rt, ctx, session.accountId);
          const expectedEpoch = (await assertStudioWorkActive(rt.db, address)).epoch;
          const body = objectBody(ctx, ["viewDigest", "startsDigest", "call", "tz", "candidate"]);
          const candidate = candidateOf(body);
          const input = { person: personOf(session.accountId), stageId, viewDigest: viewDigestOf(body), ...startsDigestOf(body), call: callOf(body), expectedEpoch, ...(candidate === undefined ? {} : { candidate }) };
          const options = await optionsOf(rt, session.accountId, timeZoneOf(body["tz"]));
          ctx.json(200, await studioStageCall(rt, address, input, options));
        }, ctx);
      },
    },
    {
      // A person's Try again on one shot's held still (Sources) or take (Takes). The retry id is the hold the page showed: the consent.
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/retry",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx);
        await guarded(async () => {
          const address = await addressOf(rt, ctx, session.accountId);
          const expectedEpoch = (await assertStudioWorkActive(rt.db, address)).epoch;
          const body = objectBody(ctx, ["shotId", "retryId", "priceDigest"]);
          const shotId = body["shotId"];
          const retryId = body["retryId"];
          const priceDigest = body["priceDigest"];
          if (typeof shotId !== "string" || !SHOT_ID.test(shotId) || typeof retryId !== "string" || !RETRY_ID.test(retryId)) throw new HttpError(400, "invalid_body");
          if (priceDigest !== undefined && (typeof priceDigest !== "string" || priceDigest.length === 0 || priceDigest.length > 200)) throw new HttpError(400, "invalid_body");
          ctx.json(200, await studioRetryHeldStep(rt, address, { person: personOf(session.accountId), stageId, shotId, retryId, priceDigest, expectedEpoch }));
        }, ctx);
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/calls/prepare",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          const address = access.address;
          const expectedEpoch = (await assertStudioWorkActive(rt.db, address)).epoch;
          const body = objectBody(ctx, ["viewDigest", "startsDigest", "call", "tz", "choice", "candidate"]);
          const call = prepareCallOf(body);
          // Only a decision that offers choices takes a choose call.
          const module = studioStageModuleFor(stageId, await productionMedium(rt.db, address));
          if (call === "choose" && module.decision?.id !== "escalation") throw new HttpError(400, "invalid_body");
          const choice = choiceOf(body, call);
          const candidate = candidateOf(body);
          const input = {
            person: access.person, stageId, viewDigest: viewDigestOf(body), ...startsDigestOf(body), call, ...(choice === undefined ? {} : { choice }), access, expectedEpoch,
            ...(candidate === undefined ? {} : { candidate }),
            ownerAgentGrants: (accountId: string) => listAgentGrants({ db: rt.db }, accountId)
          };
          const options = await optionsOf(rt, address.accountId, timeZoneOf(body["tz"]), session.accountId);
          if (candidate === undefined && access.viewer.kind === "owner" && module.callReadiness !== undefined) {
            const view = await readStudioStageCallView(rt, address, input.person, stageId, options);
            if (view.decisionStage && view.viewDigest === input.viewDigest) assertStageCallReady(view);
          }
          const prepared = await studioPrepareStageDecision(rt, address, input, options);
          ctx.json(200, { challengeId: prepared.challengeId, webAuthnChallenge: studioWebAuthnChallenge(prepared.challenge), ...(prepared.candidate === undefined ? {} : { candidate: prepared.candidate }) });
        }, ctx);
      },
    },
    {
      method: "POST", path: "/api/studio/productions/:id/stages/:stageId/calls/record",
      handle: async (ctx) => {
        const stageId = stageOf(ctx);
        const session = await requireSignedInWrite(ctx, { members: true });
        await guarded(async () => {
          const access = await accessOf(rt, ctx, session);
          const address = access.address;
          const body = objectBody(ctx, ["challengeId", "response", "candidate"]);
          const challengeId = body["challengeId"];
          if (typeof challengeId !== "string" || !CHALLENGE_ID.test(challengeId) || body["response"] === undefined) throw new HttpError(400, "invalid_body");
          const candidate = candidateOf(body);
          const person = personOf(session.accountId);
          const verifier = createStudioAssertionVerifier({ db: rt.db, rp: relyingPartyOf(ctx.deps.config), person });
          const module = studioStageModuleFor(stageId, await productionMedium(rt.db, address));
          if (candidate === undefined && module.callReadiness !== undefined && module.decision !== undefined
            && await module.decision.prepared(rt, address, challengeId) !== null) {
            const options = await optionsOf(rt, address.accountId, "", session.accountId);
            assertStageCallReady(await readStudioStageCallView(rt, address, personOf(address.accountId), stageId, options));
          }
          const recorded = await studioRecordStageDecision(rt, address, { person, stageId, challengeId, response: body["response"] as Json, access, ...(candidate === undefined ? {} : { candidate }) }, { verifier });
          ctx.json(200, { callId: null, decisionIds: recorded.decisionIds });
        }, ctx);
      },
    },
  ];
  return routes.map((route) => ({ ...route, bearerRefusalStatus: 401 as const }));
}
