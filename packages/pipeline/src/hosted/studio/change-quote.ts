import { randomBytes } from "node:crypto";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { validateChangeRequest, type ChangeRefusal, type ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import { CHANGE_REFUSALS } from "../../../../core/src/studio/change-refusals-data.ts";
import { hostedActionPath, hostedProductionPath, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { hostedActionOperationIndexPath, hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, readActionOperationIndexInTransaction, type ActionOperationIndex, type OperationAdmission, type ProviderOperation } from "../operation-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { assertPerson, assembleContext, currentOf, fillProposal, interpretOnce, loadStudioChangeReads, manifestOf, StudioChangeRefused, targetAt, unanswered, validateProposal, withInheritedRefusal } from "./change.ts";
import { readStudioChangeSendIndex, STUDIO_CHANGE_SEND_INDEX_FORMAT, writeStudioChangeSendIndex } from "./change-send-index.ts";
import { studioArtifactPointerPath, studioChangeSendPath, studioDigest, studioProposalPath, type StudioChangeSendMarker, type StudioChangeSentResult, type StudioInterpretation, type StudioInterpretationQuote, type StudioPerson, type StudioProposalRecord } from "./contract.ts";
import { outstandingStudioActions, studioProduction, type StudioAddress } from "./controller-core.ts";
import type { StudioRuntime } from "./front-door.ts";
import { STUDIO_CHANGE_REQUEST_FORMAT, STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_INTERPRET_ACTION_FORMAT, STUDIO_INTERPRET_ACTION_KIND, STUDIO_PROPOSAL_FORMAT } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { isStudioProductionArchived } from "./production-listing.ts";
import { readStudioStageView, STAGE_REASON_LINES, studioMoney, type StudioLineLink, type StudioStageView } from "./stage-view.ts";

export type StudioQuotedChange = Extract<StudioInterpretationQuote, { readonly kind: "quoted" }>;
export interface StudioChangeRequestRecord {
 readonly format: typeof STUDIO_CHANGE_REQUEST_FORMAT;
 readonly request: ChangeRequest;
 readonly stageId: CreativeStation;
 readonly quote: StudioQuotedChange;
 readonly supersedes: string | null;
}
export type StudioChangeHeld = Extract<StudioInterpretation, { readonly kind: "held" }> & {
 readonly line: string;
 readonly links: readonly StudioLineLink[];
};
export type StudioChangeQuoteResult = { readonly kind: "quoted"; readonly requestId: string } | StudioChangeHeld;
export type StudioChangeInProgress = { readonly kind: "in_progress"; readonly line: string; readonly links: readonly StudioLineLink[] };
export type StudioChangeSendResult = StudioChangeSentResult | StudioChangeHeld | StudioChangeInProgress;
type SentResult = StudioChangeSentResult;

export interface StudioChangeRequestView {
 readonly requestId: string;
 readonly productionId: string;
 readonly productionTitle: string;
 readonly stageId: CreativeStation;
 readonly stageLabel: string;
 readonly target: ChangeRequest["target"];
 readonly text: string;
 readonly quote: StudioQuotedChange;
 readonly expired: boolean;
 readonly metaLine: string;
 readonly interpreterLine: string;
 readonly selectionLine: string;
 readonly maximumLine: string;
 readonly maximumAmount: string;
 readonly providerLine: string;
 readonly capLine: string;
 readonly requoteLine: string | null;
 readonly expiredLine: string | null;
 readonly stageLink: { readonly text: string; readonly path: string };
 readonly sent: SentResult | null;
 readonly inProgress: StudioChangeInProgress | null;
 readonly readyLine: string;
}

function requestPath(address: StudioAddress, requestId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/changeRequests/${Buffer.from(requestId).toString("base64url")}`;
}
function sentPath(address: StudioAddress, requestId: string): string {
 return studioChangeSendPath(address.accountId, address.productionId, requestId);
}
function missingRequest(): never {
 throw new StudioChangeRefused("missing_requirements", "the change request does not exist in this production");
}
async function requireRequest(db: StateDatabase, address: StudioAddress, requestId: string): Promise<StudioChangeRequestRecord> {
 const value = await db.get<StudioChangeRequestRecord>(requestPath(address, requestId));
 if (value === null) return missingRequest();
 const request = validateChangeRequest(value.request);
 const stage = creativeStationSchema.safeParse(value.stageId);
 const quote = value.quote;
 if (value.format !== STUDIO_CHANGE_REQUEST_FORMAT || !request.valid || request.value.requestId !== requestId
  || request.value.productionId !== address.productionId || request.value.author.accountId !== address.accountId
  || !stage.success || quote?.kind !== "quoted" || typeof quote.provider !== "string" || typeof quote.model !== "string"
  || !Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 0 || !Number.isSafeInteger(quote.capMicros)
  || quote.capMicros < 0 || !Number.isSafeInteger(quote.quotedCandidates) || quote.quotedCandidates < 1
  || typeof quote.quoteDigest !== "string" || (value.supersedes !== null && typeof value.supersedes !== "string")) {
  throw new StateValueIntegrityError("invalid quoted change request");
 }
 return value;
}
async function stageFor(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, stageId: CreativeStation, artifactId: string): Promise<StudioStageView> {
 const view = await readStudioStageView(rt, address, person, stageId, {
  reads: { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] }, hasPasskey: true, timeZone: "UTC",
 });
 if (!view.change?.targets.some((target) => target.artifactId === artifactId)) {
  throw new StudioChangeRefused("out_of_scope", "the target is not offered by this stage");
 }
 return view;
}
function providerName(provider: string): string {
 if (provider === "openai") return "OpenAI";
 if (provider === "gemini") return "Gemini";
 return provider;
}
const HOLD_LINKS: Readonly<Partial<Record<StudioChangeHeld["reason"], StudioLineLink>>> = {
 credential_unavailable: { text: "key", path: "/account/keys" },
 spend_refused: { text: "spending limit", path: "/account/limits" },
 budget_breached: { text: "spending limit", path: "/account/limits" },
};

function presentHold(hold: Extract<StudioInterpretation, { readonly kind: "held" }>): StudioChangeHeld {
 const link = HOLD_LINKS[hold.reason];
 return { ...hold, line: hold.reason === "catalog_changed" ? hold.detail : STAGE_REASON_LINES[hold.reason], links: link === undefined ? [] : [link] };
}

const IN_PROGRESS: StudioChangeInProgress = { kind: "in_progress", line: "This request is being interpreted.", links: [] };
const RETRY_SEND: StudioChangeInProgress = { kind: "in_progress", line: "The production changed. Send again.", links: [] };

/** A completed send claim has no lease, regardless of the clock on the host reading it. */
const ENDED_SEND_LEASE = Number.MIN_SAFE_INTEGER;

/** The sentinel is an explicitly ended claim, not a timestamp on the reader's clock. */
export function studioChangeSendClaimLive(expiresAtMs: number, now: number, skew: number): boolean {
 return expiresAtMs !== ENDED_SEND_LEASE && expiresAtMs > now - skew;
}

/** Only releaseClaim writes this sentinel after the send has stopped without recording a result. */
export function studioChangeSendClaimEnded(expiresAtMs: number): boolean {
 return expiresAtMs === ENDED_SEND_LEASE;
}

async function previousOperation(tx: Pick<StateTransaction, "get">, address: StudioAddress, requestId: string): Promise<StudioChangeHeld | null> {
 const logicalStepId = `interpret/${requestId}`;
 const admission = await tx.get<OperationAdmission>(hostedOperationAdmissionPath(address.accountId, address.productionId, logicalStepId));
 const ordinal = admission?.ordinal ?? 0;
 if (!Number.isSafeInteger(ordinal) || ordinal < 0 || (admission !== null && (admission.productionId !== address.productionId || admission.logicalStepId !== logicalStepId))) {
  throw new StateValueIntegrityError("invalid change operation admission");
 }
 for (let index = 0; index <= ordinal; index += 1) {
  const id = hostedOperationId(address.productionId, logicalStepId, index);
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  if (operation === null || operation.state === "not_submitted") continue;
  if (operation.state === "reserved") return presentHold({ kind: "held", reason: "spend_refused", detail: "the request already has a reserved operation" });
  throw new StudioChangeRefused("submission_unknown", "the request has an earlier submission without a recorded proposal", operation.id);
 }
 return null;
}

function isRequestAction(action: Action, address: StudioAddress, requestId: string): boolean {
 const payload = action.payload;
 return action.productionId === address.productionId && action.kind === STUDIO_INTERPRET_ACTION_KIND
  && payload !== null && typeof payload === "object" && !Array.isArray(payload)
  && payload["format"] === STUDIO_INTERPRET_ACTION_FORMAT && payload["requestId"] === requestId;
}

/** A settled submission can release the archive obligation, but its operation stays to fence every later replay. */
export async function studioChangeSendSettled(tx: Pick<StateTransaction, "get">, address: StudioAddress, requestId: string): Promise<boolean> {
 const logicalStepId = `interpret/${requestId}`;
 if (Buffer.byteLength(logicalStepId, "utf8") > 500) throw new StateValueIntegrityError("invalid change operation id");
 const admission = await tx.get<OperationAdmission>(hostedOperationAdmissionPath(address.accountId, address.productionId, logicalStepId));
 const ordinal = admission?.ordinal ?? 0;
 if (!Number.isSafeInteger(ordinal) || ordinal < 0 || (admission !== null && (
  admission.format !== "operation-admission-v1" || admission.productionId !== address.productionId
  || admission.logicalStepId !== logicalStepId || admission.operationId !== hostedOperationId(address.productionId, logicalStepId, ordinal)
 ))) throw new StateValueIntegrityError("invalid change operation admission");
 let settled = false;
 for (let index = 0; index <= ordinal; index += 1) {
  const id = hostedOperationId(address.productionId, logicalStepId, index);
  const operation = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  if (operation === null) {
   if (admission !== null) throw new StateValueIntegrityError("change operation is missing");
   continue;
  }
  if (operation.id !== id || operation.productionId !== address.productionId || operation.logicalStepId !== logicalStepId
   || (operation.admissionOrdinal ?? 0) !== index || typeof operation.parentActionId !== "string") {
   throw new StateValueIntegrityError("invalid change operation");
  }
  if (operation.state !== "settled" && operation.state !== "not_submitted") return false;
  const action = await tx.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
  if (action === null || action.id !== operation.parentActionId || !isRequestAction(action, address, requestId) || action.paid !== false) {
   throw new StateValueIntegrityError("invalid change operation action");
  }
  if (action.status !== "succeeded" && action.status !== "failed") return false;
  if (operation.state === "settled") settled = true;
 }
 return settled;
}

/** One caller owns a request while it interprets. A stale claim may be replaced only before any submission. */
async function claimSend(rt: StudioRuntime, address: StudioAddress, requestId: string): Promise<StudioChangeSendResult | { readonly kind: "claimed"; readonly claimId: string }> {
 const claimId = randomBytes(16).toString("hex");
 const now = (rt.clock ?? Date.now)();
 const expiresAtMs = now + rt.leaseMs;
 if (!Number.isSafeInteger(now) || !Number.isSafeInteger(expiresAtMs) || rt.leaseMs <= 0) throw new StateValueIntegrityError("invalid change send claim lease");
 const path = sentPath(address, requestId);
 // Enqueue advances the production revision. Fence the outside action query with that revision in the takeover transaction.
 const production = await studioProduction(rt.db, address);
 const actions = (await outstandingStudioActions(rt.db, address)).filter((action) => isRequestAction(action, address, requestId));
 return rt.db.transaction(async (tx) => {
  const marker = await tx.get<StudioChangeSendMarker>(path);
  if (marker !== null && marker.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT) throw new StateValueIntegrityError("invalid change send marker");
  if (marker !== null && "result" in marker) return marker.result;
  if (await isStudioProductionArchived(tx, address)) throw new StudioChangeRefused("not_permitted", "production archived");
  const activeSends = await readStudioChangeSendIndex(tx, address);
  const indexed = activeSends.includes(requestId);
  if (indexed && (marker === null || marker.state !== "sending")) throw new StateValueIntegrityError("change send index disagrees with marker");
  if (marker !== null && marker.state === "sending") {
   if (!Number.isSafeInteger(marker.expiresAtMs) || typeof marker.claimId !== "string") throw new StateValueIntegrityError("invalid change send claim");
   if (studioChangeSendClaimLive(marker.expiresAtMs, now, rt.maxClockSkewMs)) {
    if (!indexed) {
     assertStateMutationBudget([marker, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: [...activeSends, requestId] }]);
     tx.set(path, marker);
     writeStudioChangeSendIndex(tx, address, [...activeSends, requestId]);
    }
    return IN_PROGRESS;
   }
  } else if (marker !== null && marker.state !== "idle") {
   throw new StateValueIntegrityError("invalid change send marker");
  }
  const currentProduction = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (currentProduction === null) throw new StateValueIntegrityError("the change production is missing");
  if (currentProduction.revision !== production.revision) return RETRY_SEND;
  const currentActions = await Promise.all(actions.map((action) => tx.get<Action>(hostedActionPath(address.accountId, action.id))));
  const retired: Action[] = [];
  for (let index = 0; index < actions.length; index += 1) {
   const action = currentActions[index];
   if (action === null || action === undefined || !isRequestAction(action, address, requestId) || action.id !== actions[index]!.id || action.paid !== false || !Number.isSafeInteger(action.updatedAtMs)) {
    throw new StateValueIntegrityError("invalid change interpretation action");
   }
   if (action.status !== "pending" && action.status !== "running") continue;
   const storedIndex = await tx.get<ActionOperationIndex>(hostedActionOperationIndexPath(address.accountId, action.id));
   if (storedIndex !== null) {
    const operations = await readActionOperationIndexInTransaction(tx, address.accountId, address.productionId, action.id);
    if (operations.stateCounts.reserved > 0) return presentHold({ kind: "held", reason: "spend_refused", detail: "the request already has a reserved operation" });
    if (operations.count !== operations.stateCounts.not_submitted) throw new StudioChangeRefused("submission_unknown", "the request has an earlier submission without a recorded proposal");
   }
   retired.push({
    ...action, status: "failed", owner: null, claimId: null, expiresAtMs: null,
    updatedAtMs: Math.max(now, action.updatedAtMs), result: { outcome: "superseded", reason: "change_claim_replaced" }
   });
  }
  const held = await previousOperation(tx, address, requestId);
  if (held !== null) return held;
  const next: StudioChangeSendMarker = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "sending", claimId, expiresAtMs };
  const nextSends = indexed ? activeSends : [...activeSends, requestId];
  assertStateMutationBudget([...retired, next, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
  for (const action of retired) tx.set(hostedActionPath(address.accountId, action.id), action as unknown as Json);
  if (marker === null) tx.create(path, next as unknown as Json);
  else tx.set(path, next as unknown as Json);
  writeStudioChangeSendIndex(tx, address, nextSends);
  return { kind: "claimed", claimId };
 });
}

async function releaseClaim(db: StateDatabase, address: StudioAddress, requestId: string, claimId: string): Promise<void> {
 const path = sentPath(address, requestId);
 await db.transaction(async (tx) => {
  if (await isStudioProductionArchived(tx, address)) return;
  const marker = await tx.get<StudioChangeSendMarker>(path);
  if (marker !== null && !("result" in marker) && marker.state === "sending" && marker.claimId === claimId) {
   const activeSends = await readStudioChangeSendIndex(tx, address);
   let uncertain = false;
   try {
    uncertain = await previousOperation(tx, address, requestId) !== null;
   } catch (error) {
    if (!(error instanceof StudioChangeRefused) || error.code !== "submission_unknown") throw error;
    uncertain = true;
   }
   if (uncertain) {
    // Keep the uncertain operation indexed until it is settled, but mark the local send as ended on every reader.
    const ended = { ...marker, expiresAtMs: ENDED_SEND_LEASE } satisfies StudioChangeSendMarker;
    const listed = activeSends.includes(requestId) ? activeSends : [...activeSends, requestId];
    assertStateMutationBudget([ended, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: listed }]);
    tx.set(path, ended);
    if (listed !== activeSends) writeStudioChangeSendIndex(tx, address, listed);
    return;
   }
   const next = { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, state: "idle" } satisfies StudioChangeSendMarker;
   const nextSends = activeSends.filter((id) => id !== requestId);
   assertStateMutationBudget([next, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
   tx.set(path, next);
   writeStudioChangeSendIndex(tx, address, nextSends);
  }
 });
}


/** Prices without an action or reservation, then stores only a successfully quoted request. */
export async function quoteStudioChange(rt: StudioRuntime, address: StudioAddress, input: {
 readonly person: StudioPerson; readonly stageId: CreativeStation; readonly artifactId: string; readonly baseRevision: number; readonly text: string; readonly supersedes?: string;
}): Promise<StudioChangeQuoteResult> {
 assertPerson(address, input.person);
 if (rt.interpreter === null) throw new StudioChangeRefused("no_interpreter", "No interpreter is available for this account yet.");
 await stageFor(rt, address, input.person, input.stageId, input.artifactId);
 const target = await targetAt(rt.db, address, input.artifactId, input.baseRevision);
 if (target.scope.stageId !== input.stageId) throw new StudioChangeRefused("out_of_scope", "the target belongs to another stage");
 if (target.currentRevision !== target.baseRevision) throw new StudioChangeRefused("expired", "the target moved before the quote");
 const createdAt = new Date((rt.clock ?? Date.now)()).toISOString();
 const requestId = `req_${randomBytes(16).toString("hex")}`;
 const checked = validateChangeRequest({
  schemaVersion: 1, requestId, productionId: address.productionId,
  target: { artifactId: target.artifactId, baseRevision: target.baseRevision, baseDigest: target.baseDigest },
  text: input.text, author: input.person, createdAt
 });
 if (!checked.valid) throw new StudioChangeRefused("unsupported", "the change request does not validate");
 const context = await assembleContext(rt.db, address, target, rt.interpreter.contextLimitBytes);
 const quote = await rt.interpreter.quote({ address, stationId: input.stageId, person: input.person, request: checked.value, context });
 if (quote.kind === "held") {
  const current = await currentOf(rt.db, address, target.artifactId);
  if (current === null || current.revision !== target.baseRevision) throw new StudioChangeRefused("expired", "the target moved during the quote");
  return presentHold(quote);
 }
 if (!Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 0
  || !Number.isSafeInteger(quote.capMicros) || quote.maximumMicros > quote.capMicros
  || !Number.isSafeInteger(quote.quotedCandidates) || quote.quotedCandidates < 1
  || !quote.provider || !quote.model || !quote.quoteDigest) {
  throw new StateValueIntegrityError("the interpreter returned an invalid quote");
 }
 const record: StudioChangeRequestRecord = { format: STUDIO_CHANGE_REQUEST_FORMAT, request: checked.value, stageId: input.stageId, quote, supersedes: input.supersedes ?? null };
 await rt.db.transaction(async (tx) => {
  if (await isStudioProductionArchived(tx, address)) throw new StudioChangeRefused("not_permitted", "production archived");
  const pointer = await tx.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, target.artifactId));
  if (pointer === null || pointer.revision !== target.baseRevision || pointer.digest !== target.baseDigest) {
   throw new StudioChangeRefused("expired", "the target moved during the quote");
  }
  tx.create(requestPath(address, requestId), record as unknown as Json);
 });
 return { kind: "quoted", requestId };
}

/** Reads the stored quote and prints the lines the quote screen displays. */
export async function studioChangeRequestView(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string }): Promise<StudioChangeRequestView> {
 assertPerson(address, input.person);
 const record = await requireRequest(rt.db, address, input.requestId);
 const view = await stageFor(rt, address, input.person, record.stageId, record.request.target.artifactId);
 const current = await currentOf(rt.db, address, record.request.target.artifactId);
 const expired = current === null || current.revision !== record.request.target.baseRevision;
 const sent = await rt.db.get<StudioChangeSendMarker>(sentPath(address, input.requestId));
 if (sent !== null && sent.format !== STUDIO_CHANGE_REQUEST_SENT_FORMAT) throw new StateValueIntegrityError("invalid change send marker");
 if (sent !== null && !("result" in sent) && sent.state === "sending"
  && (!Number.isSafeInteger(sent.expiresAtMs) || typeof sent.claimId !== "string")) throw new StateValueIntegrityError("invalid change send claim");
 if (sent !== null && !("result" in sent) && sent.state !== "sending" && sent.state !== "idle") throw new StateValueIntegrityError("invalid change send marker");
 const inProgress = sent !== null && !("result" in sent) && sent.state === "sending"
  && studioChangeSendClaimLive(sent.expiresAtMs, (rt.clock ?? Date.now)(), rt.maxClockSkewMs) ? IN_PROGRESS : null;
 const provider = providerName(record.quote.provider);
 return {
  requestId: input.requestId, productionId: address.productionId, productionTitle: view.productionTitle,
  stageId: record.stageId, stageLabel: view.stage.label, target: record.request.target, text: record.request.text,
  quote: record.quote, expired, metaLine: `${view.stage.label.toLowerCase()} revision ${record.request.target.baseRevision}`,
  interpreterLine: `Hosted · ${provider} · ${record.quote.model}`, selectionLine: "Chosen as the cheapest eligible model",
  maximumLine: `At most ${studioMoney(record.quote.maximumMicros)}`, maximumAmount: studioMoney(record.quote.maximumMicros),
  providerLine: `On your ${provider} key`, capLine: `Under the change-interpretation cap of ${studioMoney(record.quote.capMicros)}`,
  requoteLine: record.supersedes === null ? null : "The price changed since the last quote.",
  expiredLine: expired ? CHANGE_REFUSALS.expired.message : null,
  stageLink: { text: `${view.stage.label} revision ${current?.revision ?? record.request.target.baseRevision}`, path: `/studio/${address.productionId}/${record.stageId}` },
  sent: sent !== null && "result" in sent ? sent.result : null,
  inProgress,
  readyLine: "The request was not sent. You can send it again.",
 };
}

/** Submits a quoted request once and records its proposal together with its replay marker. */
export async function sendStudioChange(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string }): Promise<StudioChangeSendResult> {
 assertPerson(address, input.person);
 const record = await requireRequest(rt.db, address, input.requestId);
 await stageFor(rt, address, input.person, record.stageId, record.request.target.artifactId);
 const claim = await claimSend(rt, address, input.requestId);
 if (claim.kind !== "claimed") return claim;
 try {
  return await sendClaimedChange(rt, address, input, record, claim.claimId);
 } finally {
  await releaseClaim(rt.db, address, input.requestId, claim.claimId);
 }
}

async function sendClaimedChange(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string }, record: StudioChangeRequestRecord, claimId: string): Promise<StudioChangeSendResult> {
 const markerPath = sentPath(address, input.requestId);
 if (rt.interpreter === null) throw new StudioChangeRefused("no_interpreter", "No interpreter is available for this account yet.");
 const target = await targetAt(rt.db, address, record.request.target.artifactId, record.request.target.baseRevision);
 const createdAt = new Date((rt.clock ?? Date.now)()).toISOString();
 let proposal: StudioProposalRecord["proposal"];
 let context: StudioProposalRecord["context"];
 let validation: StudioProposalRecord["validation"];
 let operationIds: readonly string[] = [];
 if (target.currentRevision !== target.baseRevision || target.baseDigest !== record.request.target.baseDigest) {
  const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
  const digest = studioDigest({ requestId: input.requestId, expired: true });
  proposal = unanswered(record.request, "expired", digest, cause);
  context = { items: [], digest };
  validation = { ok: false, refusal: cause };
 } else {
  const assembled = await assembleContext(rt.db, address, target, rt.interpreter.contextLimitBytes);
  const interpreted = await interpretOnce(rt.interpreter, {
   address, stationId: record.stageId, person: input.person,
   request: record.request, context: assembled, ceilingMicros: record.quote.maximumMicros, sendClaimId: claimId
  });
  const currentAfter = await currentOf(rt.db, address, target.artifactId);
  const moved = currentAfter === null || currentAfter.revision !== target.baseRevision;
  if (interpreted.kind === "held" && !moved) return presentHold(interpreted);
  if (moved) {
   const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
   const digest = assembled.digest;
   proposal = unanswered(record.request, "expired", digest, cause);
   context = { items: manifestOf(assembled), digest };
   validation = { ok: false, refusal: cause };
   operationIds = interpreted.kind === "over_quote" ? [] : interpreted.operationIds ?? [];
  } else if (interpreted.kind === "held") {
   return presentHold(interpreted);
  } else if (interpreted.kind === "over_quote") {
   const quoted = await quoteStudioChange(rt, address, {
    person: input.person, stageId: record.stageId,
    artifactId: target.artifactId, baseRevision: target.baseRevision, text: record.request.text, supersedes: input.requestId
   }).catch((error: unknown) => {
    if (error instanceof StudioChangeRefused && error.code === "expired") return null;
    throw error;
   });
   if (quoted === null) {
    const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
    proposal = unanswered(record.request, "expired", assembled.digest, cause);
    context = { items: manifestOf(assembled), digest: assembled.digest };
    validation = { ok: false, refusal: cause };
   } else {
    if (quoted.kind === "held") return quoted;
    const result = { kind: "requoted" as const, requestId: quoted.requestId };
    return rt.db.transaction(async (tx) => {
     const existing = await tx.get<StudioChangeSendMarker>(markerPath);
     if (existing !== null && "result" in existing) return existing.result;
     if (await isStudioProductionArchived(tx, address)) throw new StudioChangeRefused("not_permitted", "production archived");
     if (existing === null || existing.state !== "sending" || existing.claimId !== claimId) return IN_PROGRESS;
     const activeSends = await readStudioChangeSendIndex(tx, address);
     const nextSends = activeSends.filter((id) => id !== input.requestId);
     assertStateMutationBudget([{ format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result }, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
     tx.set(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result } satisfies StudioChangeSendMarker);
     writeStudioChangeSendIndex(tx, address, nextSends);
     return result;
    });
   }
  } else {
   operationIds = interpreted.operationIds;
   const filled = fillProposal(interpreted.proposal, { requestId: input.requestId, target: record.request.target, contextDigest: assembled.digest });
   const reads = await loadStudioChangeReads(rt.db, address);
   context = { items: manifestOf(assembled), digest: assembled.digest };
   if (filled === null) {
    const cause: ChangeRefusal = { code: "unsupported", detail: "the interpreter's answer is not a typed proposal" };
    proposal = unanswered(record.request, "refused", assembled.digest, cause);
    validation = { ok: false, refusal: cause };
   } else {
    proposal = filled;
    validation = await withInheritedRefusal(rt.db, address, target, proposal, currentAfter.content,
     validateProposal(proposal, target.scope, currentAfter.content, reads));
   }
  }
 }
 return rt.db.transaction(async (tx) => {
  const existing = await tx.get<StudioChangeSendMarker>(markerPath);
  const pointer = await tx.get<{ readonly revision: number; readonly digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, target.artifactId));
  let finalProposal = proposal;
  let finalValidation = validation;
  if (proposal.status !== "expired" && (pointer === null || pointer.revision !== target.baseRevision || pointer.digest !== target.baseDigest)) {
   const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
   finalProposal = unanswered(record.request, "expired", context.digest, cause);
   finalValidation = { ok: false, refusal: cause };
  }
  const result = { kind: "proposal" as const, proposalId: finalProposal.proposalId };
  const proposalPath = studioProposalPath(address.accountId, address.productionId, finalProposal.proposalId);
  const existingProposal = await tx.get<StudioProposalRecord>(proposalPath);
  if (existing !== null && "result" in existing) return existing.result;
  if (await isStudioProductionArchived(tx, address)) throw new StudioChangeRefused("not_permitted", "production archived");
  if (existing === null || existing.state !== "sending" || existing.claimId !== claimId) return IN_PROGRESS;
  const activeSends = await readStudioChangeSendIndex(tx, address);
  const nextSends = activeSends.filter((id) => id !== input.requestId);
  const proposalRecord: StudioProposalRecord = { format: STUDIO_PROPOSAL_FORMAT, request: record.request, proposal: finalProposal, context, validation: finalValidation, createdAt, operationIds };
  assertStateMutationBudget([proposalRecord, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result }, { format: STUDIO_CHANGE_SEND_INDEX_FORMAT, requestIds: nextSends }]);
  if (existingProposal === null) tx.create(proposalPath, proposalRecord as unknown as Json);
  tx.set(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result } satisfies StudioChangeSendMarker);
  writeStudioChangeSendIndex(tx, address, nextSends);
  return result;
 });
}
