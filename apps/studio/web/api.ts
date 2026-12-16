import type { StudioInvitedRole } from "../../../packages/core/src/studio/invitation.ts";
import type { StudioHistoryView, StudioNotesCallsView } from "../../../packages/pipeline/src/hosted/studio/review-pages.ts";
import type { StudioMemberFrameView, StudioMemberStageView, StudioScopedHomeView } from "../../../packages/pipeline/src/hosted/studio/scope.ts";
import type { StudioHomeGroups } from "../../../packages/pipeline/src/hosted/studio/shared-views.ts";
import type {
  AssetScreenView, FeeDecisionPrepareBody, FeeDecisionPrepareReply, FeeDecisionRecordBody, FeeDecisionRecordReply, LibraryFileReply, LibraryFileRights,
  NewProjectRequest, ProductionLibraryView, ProductionSharedView, ProjectScreenView, SharedAssetCallRequest, SharedAssetMakeBody,
  SharedAssetMakeReply, SharedLibraryView,
} from "./api-shared.ts";
import type { OwnerActStep } from "./providers-api.ts";
import type { StudioAgentsView, StudioProposalPageView } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import type { StudioCommissionCreateBody, StudioNewProductionChoices } from "./commission-contract.ts";
import type { StudioChangeQuoteResult, StudioChangeRequestView, StudioChangeSendResult } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";
import type { StageId, StudioNoteAnchor, StudioProductionFrameView as StudioOwnerFrameView, StudioSpendView, StudioStageView as StudioOwnerStageView } from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
import type { StudioCutRecheckAnswer, StudioCutRecheckBody, StudioCutRecheckOffer, StudioCutRecheckStage } from "../../../packages/pipeline/src/hosted/studio/editorial/cut-recheck.ts";
import type { StudioShotFilter, StudioShotsView, StudioShotView } from "../../../packages/pipeline/src/hosted/studio/shot-phases.ts";
import type { StudioToolsView, StudioToolView, StudioTechniqueView } from "../../../packages/pipeline/src/hosted/studio/tool-views.ts";
import type { StudioArchivedItem, StudioArchivedView } from "../../../packages/pipeline/src/hosted/studio/production-archive.ts";
import type { StudioResumeDeferral, StudioResumeItem, StudioResumeRefusalCode, StudioResumeView } from "../../../packages/pipeline/src/hosted/studio/resume-hold.ts";
import type {
  StudioCheckPrepareRequest, StudioCheckRunRequest, StudioCheckSetView, StudioChecksBudgetOptions, StudioChecksBudgetRecord, StudioChecksBudgetRequest, StudioChecksView,
} from "../../../packages/pipeline/src/hosted/studio/checks-view.ts";

/** The Checks screens' views (checks-view.ts), as the server's types. */
export type {
  StudioCheckAbsentView, StudioCheckExampleMedia, StudioCheckExampleView, StudioCheckPrepareRequest, StudioCheckRunRequest, StudioCheckSetView,
  StudioChecksBudget, StudioChecksBudgetOptions, StudioChecksBudgetRecord, StudioChecksBudgetRequest,
  StudioChecksFileRef, StudioChecksGroupName, StudioChecksRow, StudioChecksView, StudioChecksWord,
} from "../../../packages/pipeline/src/hosted/studio/checks-view.ts";

/** The stage views, as the server's types (type-only: no server code reaches the client). */
export type {
  StageId, StageLink, StageStamp, StudioBlock, StudioBoard, StudioLineLink, StudioLoudnessChoice, StudioLoudnessOption, StudioMadeBy, StudioMadeRender,
  StudioMediaRef, StudioNoteAnchor, StudioPlayerSource, StudioSpendView, StudioStageCall, StudioStageChange, StudioStageCost, StudioStageFile,
  StudioStageMade, StudioStageMeasurement, StudioStageNote, StudioStageRead, StudioStageStatus, StudioStageVersion,
} from "../../../packages/pipeline/src/hosted/studio/stage-view.ts";
/** The review pages' views and the roles an owner invites, as the server's types. */
export type { StudioHistoryView, StudioInvitedRole, StudioNotesCallsView };

/**
 * What the home, frame and stage routes send (scope.ts): the owner's view, or an invited member's view rebuilt by
 * allowlist, which carries no spend, cost or files (`viewer.kind` is `member`). A home row shared with the person has
 * no spend either. The owner's home also says how its rows sit under clients and projects (`grouping`, shared-views.ts);
 * a member's home has no grouping and stays one list.
 */
export type StudioHomeView = StudioScopedHomeView & { readonly grouping?: StudioHomeGroups };
export type StudioProductionFrameView = StudioOwnerFrameView | StudioMemberFrameView;
/**
 * The owner's Continuity and Cut review may also carry `recheck`: Check the cut again, offered, or held while other work on the
 * production runs (editorial/cut-recheck.ts). A member's view never carries it.
 */
export type StudioStageView = (StudioOwnerStageView & { readonly recheck?: StudioCutRecheckOffer }) | StudioMemberStageView;
/** Check the cut again's offer and the stages it is made on, as the server's types. */
export type { StudioCutRecheckOffer, StudioCutRecheckStage };

/** The change request answers, as the server's types: a quote or a hold, the quote screen's view, and what Send answers. */
export type { StudioChangeQuoteResult, StudioChangeRequestView, StudioChangeSendResult } from "../../../packages/pipeline/src/hosted/studio/change-quote.ts";

/** Archived productions (production-archive.ts): each with its form, when it was archived and what it spent, newest first. */
export type { StudioArchivedItem, StudioArchivedView };

/**
 * What the frame route answers the owner of a production they archived (409 `archived`): its title, when it was archived
 * and what it spent. Its stages open once it is restored; every other read of it answers 404.
 */
export interface StudioArchivedFrame {
  readonly productionId: string;
  readonly title: string;
  readonly archivedAt: string;
  readonly spend: StudioSpendView;
}

/** What archive and restore answer: the production, and whether it is archived now. */
export interface StudioArchiveReply {
  readonly productionId: string;
  readonly archived: boolean;
}

/**
 * What Pause answers: the production, and whether this press paused it. False when it was already paused, or when it was
 * archived in the meantime, so the page reads where the production stands before it says anything about it.
 */
export interface StudioPauseReply {
  readonly productionId: string;
  readonly paused: true;
  readonly changed: boolean;
}

/** A paused production's held work, as the server's types (resume-hold.ts). */
export type { StudioResumeDeferral, StudioResumeItem, StudioResumeRefusalCode, StudioResumeView };

/**
 * Review waiting work from one owner-checked snapshot. The displayed spend, reservation and remaining amount represent
 * the exact micro-dollar values bound by the preview, and followOn counts the captured roots in that same snapshot.
 */
export interface StudioResumePage extends StudioResumeView {
  readonly amounts: { readonly spent: string; readonly reserved: string; readonly remaining: string };
  /** How many follow-on steps from approved work the hold keeps, for display: its held roots, never work they created. */
  readonly followOn: number;
}

/**
 * What Resume answers: the production, the hold it released, and whether this press released it (false for a replay).
 * `deferred` is present, and true, only when the release resumed the production without a plan update.
 */
export interface StudioResumeReply {
  readonly productionId: string;
  readonly holdId: string;
  readonly changed: boolean;
  readonly deferred?: true;
}

export interface ConsentGrantChoices {
  readonly active: boolean;
  readonly guests: readonly { readonly personId: string; readonly name: string }[];
  readonly places: readonly { readonly projectId: string; readonly title: string; readonly kind: string }[];
}
export interface ConsentGrantInput {
  readonly kind: "consent";
  readonly projectId: string;
  readonly subject: string;
  readonly evidence: string;
  readonly commercialUse: "allowed" | "prohibited";
  readonly expires?: string;
}
/**
 * New production's contract (commission-contract.ts, the server's own types): the clients and their project trees the
 * person may place a production in, the create body with its placement choice, and the codes a refused create answers.
 */
export type {
  StudioCommissionCreateBody, StudioCreateRefusalCode, StudioMedium, StudioNewProductionChoices, StudioPlacementChoice,
  StudioProductionForm, StudioProductionStory, StudioProjectKind,
} from "./commission-contract.ts";

/** The session the server reports to the page. `csrfToken` is the value of the x-csrf-token header on every write (L69). */
export interface SessionView {
  readonly accountId: string;
  readonly email: string;
  /** `member` for an invited person whose address is not a studio account: they reach only what is shared with them. */
  readonly standing: "owner" | "member";
  readonly fresh: boolean;
  readonly csrfToken: string;
  /**
   * Whether the person is a confirmer, who alone reaches Checks (L-G 11.2). A server that does not send it is read as
   * false, so the link is drawn only when the session says so.
   */
  readonly canCheck?: boolean;
}

/** A refusal or failure from the server. `code` is the server's error code; `body` is the whole JSON answer. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: Readonly<Record<string, unknown>>;

  constructor(status: number, code: string, body: Readonly<Record<string, unknown>>) {
    super(code);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

/** The archived production a refusal carries: the frame route's 409 `archived`, whole. Anything else is null. */
export function archivedFrameOf(error: unknown): StudioArchivedFrame | null {
  if (!(error instanceof ApiError) || error.status !== 409 || error.code !== "archived") return null;
  const { productionId, title, archivedAt, spend } = error.body;
  if (typeof productionId !== "string" || productionId === "" || typeof title !== "string" || typeof archivedAt !== "string" || !isSpendView(spend)) return null;
  return { productionId, title, archivedAt, spend };
}

function isSpendView(value: unknown): value is StudioSpendView {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const spend = value as Readonly<Record<string, unknown>>;
  const amount = (micros: unknown): boolean => typeof micros === "number" && Number.isSafeInteger(micros);
  return amount(spend["spentMicros"]) && amount(spend["reservedMicros"]) && (spend["budgetMicros"] === null || amount(spend["budgetMicros"]))
    && (spend["leftMicros"] === null || amount(spend["leftMicros"])) && typeof spend["line"] === "string";
}

/** A prepared passkey step for a key save or removal: the id to post back and the WebAuthn challenge the browser signs. */
export interface PasskeyStepView {
  readonly stepId: string;
  readonly webAuthnChallenge: string;
}

/**
 * The consent screen's view of a connection request (the server's ConsentView, routes/oauth.ts). `expiresAt` is epoch
 * milliseconds; `expiry` is the server's sentence for when the request ends, printed as sent.
 */
export interface ConsentView {
  readonly clientName: string;
  readonly redirectOrigin: string;
  readonly scope: string;
  readonly expiresAt: number;
  readonly expiry: string;
}

/** The answer to a consent decision: the location the browser follows next, the agent's registered redirect URI. */
export interface ConsentReply {
  readonly redirect: string;
}


/**
 * The agents view the server computes. It sits under /api/studio: the same path as the screen (section 7) would be a
 * second GET route on a shell path, and the server refuses a duplicate route at start.
 */
const AGENTS_PATH = "/api/studio/account/agents";

/** The calls the page makes to the server. Every write passes the CSRF token the session reported (L69). */
export const api = {
  session: () => getJson<SessionView>("/auth/session"),
  requestCode: (email: string) => postJson<{ status: string }>("/auth/code", { email }),
  verifyCode: (email: string, code: string) => postJson<{ status: string; accountId: string }>("/auth/verify", { email, code }),
  passkeySignInOptions: () => postJson<{ options: { challenge: string } }>("/auth/passkey/options", {}),
  passkeySignIn: (challenge: string, response: Record<string, unknown>) => postJson<{ status: string; accountId: string }>("/auth/passkey/verify", { challenge, response }),
  studioHome: () => getJson<StudioHomeView>(withZone("/api/studio/home")),
  productionFrame: (productionId: string, signal?: AbortSignal) => getJson<StudioProductionFrameView>(withZone(productionPath(productionId)), undefined, signal),
  productionShots: (productionId: string, filter: StudioShotFilter, signal?: AbortSignal) =>
    getJson<StudioShotsView>(`${productionPath(productionId)}/shots?filter=${filter}`, undefined, signal),
  productionShot: (productionId: string, shotId: string, signal?: AbortSignal) =>
    getJson<StudioShotView>(`${productionPath(productionId)}/shots/${encodeURIComponent(shotId)}`, undefined, signal),
  stage: (productionId: string, stageId: string, signal?: AbortSignal) => getJson<StudioStageView>(withZone(stagePath(productionId, stageId)), undefined, signal),
  deliveryTimeline: (productionId: string, revision: number) => getJson<unknown>(`${productionPath(productionId)}/delivery/timeline/${encodeURIComponent(revision)}`, sessionToken),
  /** Makes a link to one of the view's files. `path` is the studio's own download path, never a storage address; `line` is the sentence the page prints. */
  deliveryLink: (productionId: string, input: { readonly stageId: "destinations" | "archive"; readonly viewDigest: string; readonly file: string }) =>
    postJson<{ readonly linkId: string; readonly path: string; readonly expiresAt: string; readonly line: string }>(withZone(`${productionPath(productionId)}/delivery/links`), input, sessionToken),
  /** Stops a link at once. Stopping a link that is already stopped answers the same `stoppedAt`. */
  deliveryStopLink: (productionId: string, linkId: string) =>
    postJson<{ readonly linkId: string; readonly stoppedAt: string }>(`${productionPath(productionId)}/delivery/links/${encodeURIComponent(linkId)}/stop`, {}, sessionToken),
  deliveryExport: (productionId: string, viewDigest: string) =>
    postJson<{ readonly workId: string }>(withZone(`${productionPath(productionId)}/delivery/exports`), { viewDigest }, sessionToken),
  deliveryAgain: (productionId: string, stageId: string, viewDigest: string, workId: string) =>
    postJson<{ readonly workId: string }>(withZone(`${productionPath(productionId)}/delivery/again`), { stageId, viewDigest, workId }, sessionToken),
  pinStageNote: (productionId: string, stageId: string, input: { viewDigest: string; body: string; anchor?: StudioNoteAnchor }) =>
    postJson<{ noteId: string }>(`${stagePath(productionId, stageId)}/notes`, { ...input, tz: timeZone() }, sessionToken),
  pinCandidateNote: (productionId: string, stageId: string, input: { candidateId: string; viewDigest: string; body: string }) =>
    postJson<{ noteId: string }>(`${stagePath(productionId, stageId)}/notes`, {
      viewDigest: input.viewDigest, body: input.body, candidate: { candidateId: input.candidateId, viewDigest: input.viewDigest }, tz: timeZone(),
    }, sessionToken),
  withdrawStageNote: (productionId: string, stageId: string, noteId: string) =>
    postJson<{ noteId: string }>(`${stagePath(productionId, stageId)}/notes/${encodeURIComponent(noteId)}/withdraw`, {}, sessionToken),
  answerStageNote: (productionId: string, stageId: string, noteId: string, input: { viewDigest: string; body: string }) => postJson<{ noteId: string }>(withZone(`${stagePath(productionId, stageId)}/notes/${encodeURIComponent(noteId)}/answer`), input, sessionToken),
  requestReviewMedia: (productionId: string, stageId: string, input: { viewDigest: string }) => postJson<{ ids: readonly string[]; started: boolean }>(withZone(`${stagePath(productionId, stageId)}/review-media`), input, sessionToken),
  reviewMedia: (productionId: string, stageId: string, recordId: string) => getJson<{ state: "queued" | "running" | "finished" | "failed"; line: string }>(`${stagePath(productionId, stageId)}/review-media/${encodeURIComponent(recordId)}`),
  /** The owner's loudness standard (L-EDIT 5.7), chosen on the Mix stage the page showed: its view digest and the standard's id. */
  chooseLoudness: (productionId: string, input: { readonly viewDigest: string; readonly standard: string }) =>
    postJson<{ readonly policyVersion: number }>(withZone(`${productionPath(productionId)}/loudness`), input, sessionToken),
  /** The page's fallback for an editorial render (L-EDIT 5.7): asks for the renders the stage shows and lacks, a failed one again. */
  requestRender: (productionId: string, stageId: string, input: { readonly viewDigest: string; readonly retryFailed?: boolean }) =>
    postJson<{ readonly renderIds: readonly string[]; readonly started: boolean }>(withZone(`${stagePath(productionId, stageId)}/render`), input, sessionToken),
  /** Check the cut again (owner only): the view digest the page was drawn from and the digest of the offer it showed, so a moved offer is refused. */
  recheckCut: (productionId: string, stageId: StudioCutRecheckStage, body: StudioCutRecheckBody) =>
    postJson<StudioCutRecheckAnswer>(withZone(`${stagePath(productionId, stageId)}/recheck-cut`), body, sessionToken),
  /** Where one editorial render stands, read while the page waits on it. */
  render: (productionId: string, renderId: string) =>
    getJson<{ readonly state: "queued" | "running" | "finished" | "failed" }>(`${productionPath(productionId)}/renders/${encodeURIComponent(renderId)}`),
  stageCall: (productionId: string, stageId: string, input: { viewDigest: string; startsDigest?: string; call: "accept" | "send_back"; candidate?: { candidateId: string; viewDigest: string } }) =>
    postJson<{ callId: string | null }>(`${stagePath(productionId, stageId)}/calls`, { ...input, tz: timeZone() }, sessionToken),
  /** A person's Try again on one shot's held still (on Sources) or take (on Takes): the hold the card showed, named, so a hold that moved is refused. */
  retryHeldStep: (productionId: string, stageId: string, input: { shotId: string; retryId: string; priceDigest?: string }) =>
    postJson<{ retryId: string }>(`${stagePath(productionId, stageId)}/retry`, input, sessionToken),
  makeAgentWorkAgain: (productionId: string, stageId: string, viewDigest: string, priceDigest?: string) =>
    postJson<{ readonly workId: string | null; readonly line?: string }>(`${stagePath(productionId, stageId)}/work/again`, { viewDigest, ...(priceDigest === undefined ? {} : { priceDigest }), tz: timeZone() }, sessionToken),
  confirmAgentMake: (productionId: string, stageId: string, viewDigest: string) =>
    postJson<{ readonly workId: string }>(`${stagePath(productionId, stageId)}/work/confirm`, { viewDigest, tz: timeZone() }, sessionToken),
  /** The owner's confirmation of the price of what a member's decision on this call starts: the page and starts lines it read, named. */
  confirmDecisionPrice: (productionId: string, stageId: string, input: { viewDigest: string; startsDigest: string; call: "accept" | "send_back" | "choose"; choice?: string }) =>
    postJson<{ readonly ceilingMicros: number }>(`${stagePath(productionId, stageId)}/price`, { ...input, tz: timeZone() }, sessionToken),
  prepareStageDecision: (productionId: string, stageId: string, input: { viewDigest: string; startsDigest?: string; candidate?: { candidateId: string; viewDigest: string } } & ({ call: "accept" | "send_back" } | { call: "choose"; choice: string })) =>
    postJson<{ challengeId: string; webAuthnChallenge: string; candidate?: { candidateId: string; viewDigest: string } }>(`${stagePath(productionId, stageId)}/calls/prepare`, { ...input, tz: timeZone() }, sessionToken),
  recordStageDecision: (productionId: string, stageId: string, input: { challengeId: string; response: unknown; candidate?: { candidateId: string; viewDigest: string } }) =>
    postJson<{ callId: null; decisionIds: readonly string[] }>(`${stagePath(productionId, stageId)}/calls/record`, input, sessionToken),
  notesCalls: (productionId: string) => getJson<StudioNotesCallsView>(withZone(`${productionPath(productionId)}/notes-calls`)),
  history: (productionId: string) => getJson<StudioHistoryView>(withZone(`${productionPath(productionId)}/history`)),
  /** A role left unchosen is not sent, so the server answers `invalid_role`. */
  invite: (productionId: string, input: { readonly email: string; readonly role: StudioInvitedRole | null }) =>
    postJson<{ invitationId: string }>(`${productionPath(productionId)}/invitations`, input.role === null ? { email: input.email } : input, sessionToken),
  passkeyOptions: (csrfToken: string) => postJson<{ challengeId: string; options: Readonly<Record<string, unknown>> }>("/account/passkeys/options", {}, csrfToken),
  passkeyVerify: (csrfToken: string, challengeId: string, response: unknown) => postJson<{ credentialId: string; createdAt: string }>("/account/passkeys/verify", { challengeId, response }, csrfToken),
  newProductionChoices: (part: string | null = null) => getJson<StudioNewProductionChoices>(part === null ? "/api/studio/new" : `/api/studio/new?part=${encodeURIComponent(part)}`),
  createProduction: (csrfToken: string, body: StudioCommissionCreateBody) => postJson<{ productionId: string }>("/api/studio/productions", body, csrfToken),
  /** Archived productions, the owner's alone: an invited member is answered 404. */
  archived: () => getJson<StudioArchivedView>("/api/studio/archived"),
  archiveProduction: (csrfToken: string, productionId: string) => postJson<StudioArchiveReply>(`${productionPath(productionId)}/archive`, {}, csrfToken),
  restoreProduction: (csrfToken: string, productionId: string) => postJson<StudioArchiveReply>(`${productionPath(productionId)}/restore`, {}, csrfToken),
  /** Pause, the owner's alone and sent with an empty body; it holds the production without archiving it. */
  pauseProduction: (csrfToken: string, productionId: string) => postJson<StudioPauseReply>(`${productionPath(productionId)}/pause`, {}, csrfToken),
  /** Review waiting work, the owner's alone: anyone else is answered 404. A production that is not paused answers 409. */
  resumeView: (productionId: string) => getJson<StudioResumePage>(`${productionPath(productionId)}/resume`),
  /** Resume, bound to the hold and the preview the owner read. Nothing else is sent but, when the owner chose it, `deferPlanUpdate`: no account and no amount. */
  resumeProduction: (csrfToken: string, productionId: string, read: { readonly holdId: string; readonly previewDigest: string; readonly deferPlanUpdate?: true }) =>
    postJson<StudioResumeReply>(`${productionPath(productionId)}/resume`,
      read.deferPlanUpdate === true ? { holdId: read.holdId, previewDigest: read.previewDigest, deferPlanUpdate: true } : { holdId: read.holdId, previewDigest: read.previewDigest }, csrfToken),
  signOut: (csrfToken: string) => postJson<{ status: string }>("/auth/sign-out", {}, csrfToken),
  keySaveOptions: (csrfToken: string, provider: string, keyDigest: string) => postJson<PasskeyStepView>("/account/keys/save/options", { provider, keyDigest }, csrfToken),
  keySave: (csrfToken: string, provider: string, key: string, stepId: string, response: unknown) =>
    postJson<{ readonly provider: string; readonly revision: number; readonly probe: unknown }>("/account/keys/save", { provider, key, stepId, response }, csrfToken),
  keyRemoveOptions: (csrfToken: string, provider: string) => postJson<PasskeyStepView>("/account/keys/remove/options", { provider }, csrfToken),
  keyRemove: (csrfToken: string, provider: string, stepId: string, response: unknown) => postJson<{ provider: string; revision: number }>("/account/keys/remove", { provider, stepId, response }, csrfToken),
  quoteChange: (csrfToken: string, productionId: string, change: { readonly stageId: StageId; readonly artifactId: string; readonly baseRevision: number; readonly text: string }) =>
    postJson<StudioChangeQuoteResult>(`${productionPath(productionId)}/changes`, change, csrfToken),
  changeRequest: (productionId: string, requestId: string) => getJson<StudioChangeRequestView>(changeRequestPath(productionId, requestId)),
  sendChange: (csrfToken: string, productionId: string, requestId: string) => postJson<StudioChangeSendResult>(`${changeRequestPath(productionId, requestId)}/send`, {}, csrfToken),
  /** Stop waiting on a request whose paid answer was not saved: the owner's passkey step, then the step it signed. */
  stopWaitingOptions: (csrfToken: string, productionId: string, requestId: string) =>
    postJson<OwnerActStep>(`${changeRequestPath(productionId, requestId)}/stop-waiting/options`, { acknowledgeLostAnswer: true }, csrfToken),
  stopWaiting: (csrfToken: string, productionId: string, requestId: string, challengeId: string, response: unknown) =>
    postJson<{ readonly kind: "closed" }>(`${changeRequestPath(productionId, requestId)}/stop-waiting`, { challengeId, response }, csrfToken),
  proposal: (productionId: string, proposalId: string) => getJson<StudioProposalPageView>(proposalPath(productionId, proposalId)),
  acceptProposal: (csrfToken: string, productionId: string, proposalId: string, readingId: string | undefined) =>
    postJson<unknown>(`${proposalPath(productionId, proposalId)}/accept`, readingId === undefined ? {} : { readingId }, csrfToken),
  rejectProposal: (csrfToken: string, productionId: string, proposalId: string, reason: string | undefined) =>
    postJson<unknown>(`${proposalPath(productionId, proposalId)}/reject`, reason === undefined ? {} : { reason }, csrfToken),
  consent: (requestId: string) => getJson<ConsentView>(withZone(consentPath(requestId))),
  decideConsent: (csrfToken: string, requestId: string, decision: "allow" | "deny") => postJson<ConsentReply>(consentPath(requestId), { decision }, csrfToken),
  agents: () => getJson<StudioAgentsView>(withZone(AGENTS_PATH)),
  tools: () => getJson<StudioToolsView>("/api/studio/tools"),
  tool: (id: string) => getJson<StudioToolView>(`/api/studio/tools/${encodeURIComponent(id)}`),
  technique: (id: string) => getJson<StudioTechniqueView>(`/api/studio/techniques/${encodeURIComponent(id)}`),
  saveAgentExecutor: (csrfToken: string, executor: StudioAgentsView["executor"]["choice"], expectedRevision: number) =>
    postJson<{ readonly revision: number }>("/account/agents/executor", { executor, expectedRevision }, csrfToken),
  revokeAgent: (csrfToken: string, path: string) => postJson<{ status: string }>(path, {}, csrfToken),
  /** A project's home (C12), one page for every kind of project. */
  project: (projectId: string) => getJson<ProjectScreenView>(withZone(projectPath(projectId))),
  /** Makes a project inside another one. The request's token makes the same request make it once. */
  createProject: (csrfToken: string, request: NewProjectRequest) => postJson<{ readonly projectId: string }>("/api/studio/projects", request, csrfToken),
  /** A client's shared library under its Kind and Where filters; a null filter is All. */
  sharedLibrary: (projectId: string, filter: { readonly kind: string | null; readonly where: string | null }) =>
    getJson<SharedLibraryView>(withFilters(`${projectPath(projectId)}/shared`, filter)),
  /** An asset page's read. The signal cancels the read when the page that asked has gone. */
  asset: (asset: SharedAssetAddress, csrfToken: string, signal?: AbortSignal) => getJson<AssetScreenView>(sharedAssetPath(asset), csrfToken, signal),
  /** Accept the version that waits, bound to the proposal and impact the page showed, or send it back on the page's state. */
  callAsset: (csrfToken: string, asset: SharedAssetAddress, call: SharedAssetCallRequest) =>
    postJson<unknown>(`${sharedAssetPath(asset)}/calls`, call, csrfToken),
  pinAssetNote: (csrfToken: string, asset: SharedAssetAddress, viewDigest: string, body: string) =>
    postJson<{ readonly noteId: string }>(`${sharedAssetPath(asset)}/notes`, { viewDigest, body }, csrfToken),
  withdrawAssetNote: (csrfToken: string, asset: SharedAssetAddress, noteId: string) =>
    postJson<unknown>(`${sharedAssetPath(asset)}/notes/${encodeURIComponent(noteId)}/withdraw`, {}, csrfToken),
  /** One client file for the library: its bytes as the body, its media type and its percent-encoded name in the headers, and what its owner says about the rights to it. */
  uploadLibraryFile: async (csrfToken: string, file: File, rights: LibraryFileRights): Promise<LibraryFileReply> => {
    const headers: Record<string, string> = {
      accept: "application/json", "content-type": file.type, "x-csrf-token": csrfToken, "x-file-name": encodeURIComponent(file.name),
      "x-holder-id": rights.holderId, "x-rights-basis": rights.basis, "x-rights-commercial": String(rights.commercialEditing),
    };
    if (rights.where !== "") headers["x-rights-where"] = encodeURIComponent(rights.where);
    const response = await fetch("/api/studio/library/files", { method: "POST", credentials: "same-origin", headers, body: file });
    return answer<LibraryFileReply>(response);
  },
  /** A freeform shared asset: the studio quotes it, and nothing is made until the owner approves the quote. */
  makeSharedAsset: (csrfToken: string, body: SharedAssetMakeBody) => postJson<SharedAssetMakeReply>("/api/studio/shared/make", body, csrfToken),
  /** A quote's approval or decline is an owner act: prepared here, then recorded with the passkey's answer. */
  prepareFeeDecision: (csrfToken: string, actionId: string, body: FeeDecisionPrepareBody) =>
    postJson<FeeDecisionPrepareReply>(`/api/studio/shared/fee/${encodeURIComponent(actionId)}/prepare`, body, csrfToken),
  recordFeeDecision: (csrfToken: string, actionId: string, body: FeeDecisionRecordBody) =>
    postJson<FeeDecisionRecordReply>(`/api/studio/shared/fee/${encodeURIComponent(actionId)}/record`, body, csrfToken),
  /** A rights grant's withdrawal is an owner act: prepared here, then recorded with the passkey's answer. */
  grantWithdrawalOptions: (csrfToken: string, asset: SharedAssetAddress) => postJson<OwnerActStep>(`${sharedAssetPath(asset)}/withdraw/options`, {}, csrfToken),
  withdrawGrant: (csrfToken: string, asset: SharedAssetAddress, challengeId: string, response: unknown) =>
    postJson<unknown>(`${sharedAssetPath(asset)}/withdraw`, { challengeId, response }, csrfToken),
  consentChoices: (productionId: string) => getJson<ConsentGrantChoices>(`${productionPath(productionId)}/consent`),
  prepareConsent: (csrfToken: string, productionId: string, input: ConsentGrantInput) =>
    postJson<OwnerActStep>(`${productionPath(productionId)}/consent/options`, input, csrfToken),
  recordConsent: (csrfToken: string, productionId: string, challengeId: string, response: unknown) =>
    postJson<{ readonly ok: true; readonly grant: { readonly useId: string } }>(`${productionPath(productionId)}/consent`, { challengeId, response }, csrfToken),
  /** A production's Shared page: what it takes from the projects above it and what it adds. */
  productionShared: (productionId: string) => getJson<ProductionSharedView>(`${productionPath(productionId)}/shared`),
  /** A production's Library, showing one kind, or All when the kind is null. */
  productionLibrary: (productionId: string, kind: string | null) => getJson<ProductionLibraryView>(withFilters(`${productionPath(productionId)}/library`, { kind })),
  /** Shares a stage's own document with the nearest project that holds such documents, on the state the page showed. */
  shareStage: (csrfToken: string, productionId: string, input: { readonly stageId: StageId; readonly viewDigest: string }) =>
    postJson<{ readonly proposalId: string; readonly assetPath: string }>(`${productionPath(productionId)}/shared/share`, input, csrfToken),
};

/**
 * The Checks screens' calls (L-G 11.2), for a confirmer only: anyone else is answered 404 on every one. Every write passes
 * the CSRF token the session reported (L69), as the provider screens' calls do.
 */
export const checksApi = {
  list: (signal?: AbortSignal) => getJson<StudioChecksView>(CHECKS_PATH, undefined, signal),
  set: (instrument: string, medium: string, signal?: AbortSignal) => getJson<StudioCheckSetView>(checkSetPath(instrument, medium), undefined, signal),
  /** Sends one example file's bytes, addressed by their SHA-256, with the media type the view names for it. */
  putFile: async (csrfToken: string, sha256: string, mediaType: string, bytes: ArrayBuffer): Promise<{ readonly stored: true }> => {
    const headers: Record<string, string> = { accept: "application/json", "content-type": mediaType, "x-csrf-token": csrfToken };
    const response = await fetch(`${CHECKS_PATH}/files/sha256/${encodeURIComponent(sha256)}`, { method: "PUT", credentials: "same-origin", headers, body: bytes });
    return answer<{ readonly stored: true }>(response);
  },
  run: (csrfToken: string, instrument: string, medium: string, body: StudioCheckRunRequest) =>
    postJson<{ readonly runId: string }>(`${checkSetPath(instrument, medium)}/runs`, body, csrfToken),
  prepare: (csrfToken: string, instrument: string, medium: string, body: StudioCheckPrepareRequest) =>
    postJson<{ readonly challengeId: string; readonly webAuthnChallenge: string }>(`${checkSetPath(instrument, medium)}/calls/prepare`, body, csrfToken),
  record: (csrfToken: string, instrument: string, medium: string, challengeId: string, response: unknown) =>
    postJson<{ readonly callId: string }>(`${checkSetPath(instrument, medium)}/calls/record`, { challengeId, response }, csrfToken),
  /** The Checks budget judge reads are spent from: prepared on the amount, then recorded with the passkey's response. */
  budgetOptions: (csrfToken: string, body: StudioChecksBudgetRequest) => postJson<StudioChecksBudgetOptions>(`${CHECKS_PATH}/budget/options`, body, csrfToken),
  budgetRecord: (csrfToken: string, challengeId: string, response: unknown) =>
    postJson<StudioChecksBudgetRecord>(`${CHECKS_PATH}/budget`, { challengeId, response }, csrfToken),
};

const CHECKS_PATH = "/api/studio/checks";

function checkSetPath(instrument: string, medium: string): string {
  return `${CHECKS_PATH}/${encodeURIComponent(instrument)}/${encodeURIComponent(medium)}`;
}

/**
 * The CSRF token of the session the page last read. The stage calls take no token argument: the page sets it when it reads
 * the session (`useSession`), and a write without one is refused by the server as any unsigned write is.
 */
let sessionToken: string | undefined;

/** Records the session the page holds, so the stage calls carry its CSRF token. Null on sign-out. */
export function useSession(session: SessionView | null): void {
  sessionToken = session?.csrfToken;
}

/** Sends recording bytes using the current session's CSRF token. */
export async function uploadStudioRecording(path: string, bytes: ArrayBuffer, mediaType: string): Promise<{ artifactId?: string; revision: number; setRevision?: number }> {
  const headers: Record<string, string> = { accept: "application/json", "content-type": mediaType };
  if (sessionToken !== undefined) headers["x-csrf-token"] = sessionToken;
  const response = await fetch(path, { method: "PUT", credentials: "same-origin", headers, body: bytes });
  return answer<{ artifactId?: string; revision: number; setRevision?: number }>(response);
}

/** The person's IANA time zone, which the server uses only for the day and month in lines. */
export function timeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function withZone(path: string): string {
  return `${path}?tz=${encodeURIComponent(timeZone())}`;
}

function productionPath(productionId: string): string {
  return `/api/studio/productions/${encodeURIComponent(productionId)}`;
}

function stagePath(productionId: string, stageId: string): string {
  return `${productionPath(productionId)}/stages/${encodeURIComponent(stageId)}`;
}

function proposalPath(productionId: string, proposalId: string): string {
  return `${productionPath(productionId)}/proposals/${encodeURIComponent(proposalId)}`;
}

function changeRequestPath(productionId: string, requestId: string): string {
  return `${productionPath(productionId)}/requests/${encodeURIComponent(requestId)}`;
}

function consentPath(requestId: string): string {
  return `/oauth/consent/${encodeURIComponent(requestId)}`;
}

/** A shared asset as a page names it: from its own client path, or as the server sent it. */
interface SharedAssetAddress {
  readonly projectId: string;
  readonly type: string;
  readonly key: string;
}

function projectPath(projectId: string): string {
  return `/api/studio/projects/${encodeURIComponent(projectId)}`;
}

/** A shared asset's reads and writes, under its project: the client path of C12 under /api/studio. */
function sharedAssetPath(asset: SharedAssetAddress): string {
  return `${projectPath(asset.projectId)}/shared/${encodeURIComponent(asset.type)}/${encodeURIComponent(asset.key)}`;
}

/** A path with the filters that are set. A null filter is All, which the server takes when the filter is absent. */
function withFilters(path: string, filters: Readonly<Record<string, string | null>>): string {
  const query = new URLSearchParams();
  for (const [name, value] of Object.entries(filters)) if (value !== null) query.set(name, value);
  const search = query.toString();
  return search === "" ? path : `${path}?${search}`;
}

export async function getJson<T>(path: string, csrfToken?: string, signal?: AbortSignal): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (csrfToken !== undefined) headers["x-csrf-token"] = csrfToken;
  const response = await fetch(path, { headers, credentials: "same-origin", ...(signal === undefined ? {} : { signal }) });
  return answer<T>(response);
}

export async function postJson<T>(path: string, body: unknown, csrfToken?: string): Promise<T> {
  const headers: Record<string, string> = { accept: "application/json", "content-type": "application/json" };
  if (csrfToken !== undefined) headers["x-csrf-token"] = csrfToken;
  const response = await fetch(path, { method: "POST", headers, body: JSON.stringify(body), credentials: "same-origin" });
  return answer<T>(response);
}

async function answer<T>(response: Response): Promise<T> {
  const parsed = await response.json().catch(() => null);
  const isObject = typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
  if (!response.ok) {
    const body: Readonly<Record<string, unknown>> = isObject ? parsed : {};
    const code = typeof body.error === "string" ? body.error : "request_failed";
    throw new ApiError(response.status, code, body);
  }
  // A success that is not JSON is a page, not an answer: the path is shadowed by a screen route.
  if (!isObject) throw new ApiError(response.status, "not_json", {});
  return parsed as T;
}
