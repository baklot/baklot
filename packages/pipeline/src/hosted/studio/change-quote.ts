import { randomBytes } from "node:crypto";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { validateChangeRequest, type ChangeRefusal, type ChangeRequest } from "../../../../core/src/studio/change-proposal.ts";
import { CHANGE_REFUSALS } from "../../../../core/src/studio/change-refusals-data.ts";
import { hostedProductionPath, type Json, type StateDatabase } from "../production-state.ts";
import { hostedOperationAdmissionPath, hostedOperationId, hostedOperationPath, type OperationAdmission, type ProviderOperation } from "../operation-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { assertPerson, assembleContext, currentOf, fillProposal, interpretOnce, loadStudioChangeReads, manifestOf, StudioChangeRefused, targetAt, unanswered, validateProposal } from "./change.ts";
import { studioArtifactPointerPath, studioDigest, studioProposalPath, type StudioInterpretationQuote, type StudioPerson, type StudioProposalRecord } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import type { StudioRuntime } from "./front-door.ts";
import { STUDIO_CHANGE_REQUEST_FORMAT, STUDIO_CHANGE_REQUEST_SENT_FORMAT, STUDIO_PROPOSAL_FORMAT } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readStudioStageView, studioMoney, type StudioStageView } from "./stage-view.ts";

export type StudioQuotedChange = Extract<StudioInterpretationQuote, { readonly kind: "quoted" }>;
export interface StudioChangeRequestRecord {
 readonly format: typeof STUDIO_CHANGE_REQUEST_FORMAT;
 readonly request: ChangeRequest;
 readonly stageId: CreativeStation;
 readonly quote: StudioQuotedChange;
 readonly supersedes: string | null;
}
export type StudioChangeSendResult =
 | { readonly kind: "proposal"; readonly proposalId: string }
 | { readonly kind: "requoted"; readonly requestId: string }
 | Extract<StudioInterpretationQuote, { readonly kind: "held" }>;
type SentResult = Exclude<StudioChangeSendResult, { readonly kind: "held" }>;
interface SentMarker { readonly format: typeof STUDIO_CHANGE_REQUEST_SENT_FORMAT; readonly result: SentResult }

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
}

function requestPath(address: StudioAddress, requestId: string): string {
 return `${hostedProductionPath(address.accountId, address.productionId)}/changeRequests/${Buffer.from(requestId).toString("base64url")}`;
}
function sentPath(address: StudioAddress, requestId: string): string {
 return `${requestPath(address, requestId)}/sent/current`;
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

/** Prices without an action or reservation, then stores only a successfully quoted request. */
export async function quoteStudioChange(rt: StudioRuntime, address: StudioAddress, input: {
 readonly person: StudioPerson; readonly stageId: CreativeStation; readonly artifactId: string; readonly baseRevision: number; readonly text: string; readonly supersedes?: string;
}): Promise<{ readonly kind: "quoted"; readonly requestId: string } | Extract<StudioInterpretationQuote, { readonly kind: "held" }>> {
 assertPerson(address, input.person);
 if (rt.interpreter === null) throw new StudioChangeRefused("no_interpreter", "No interpreter is available for this account yet.");
 await stageFor(rt, address, input.person, input.stageId, input.artifactId);
 const target = await targetAt(rt.db, address, input.artifactId, input.baseRevision);
 if (target.scope.stageId !== input.stageId) throw new StudioChangeRefused("out_of_scope", "the target belongs to another stage");
 if (target.currentRevision !== target.baseRevision) throw new StudioChangeRefused("expired", "the target moved before the quote");
 const createdAt = new Date((rt.clock ?? Date.now)()).toISOString();
 const requestId = `req_${randomBytes(16).toString("hex")}`;
 const checked = validateChangeRequest({ schemaVersion: 1, requestId, productionId: address.productionId,
  target: { artifactId: target.artifactId, baseRevision: target.baseRevision, baseDigest: target.baseDigest },
  text: input.text, author: input.person, createdAt });
 if (!checked.valid) throw new StudioChangeRefused("unsupported", "the change request does not validate");
 const context = await assembleContext(rt.db, address, target, rt.interpreter.contextLimitBytes);
 const quote = await rt.interpreter.quote({ address, stationId: input.stageId, person: input.person, request: checked.value, context });
 if (quote.kind === "held") {
  const current = await currentOf(rt.db, address, target.artifactId);
  if (current === null || current.revision !== target.baseRevision) throw new StudioChangeRefused("expired", "the target moved during the quote");
  return quote;
 }
 if (!Number.isSafeInteger(quote.maximumMicros) || quote.maximumMicros < 0
  || !Number.isSafeInteger(quote.capMicros) || quote.maximumMicros > quote.capMicros
  || !Number.isSafeInteger(quote.quotedCandidates) || quote.quotedCandidates < 1
  || !quote.provider || !quote.model || !quote.quoteDigest) {
  throw new StateValueIntegrityError("the interpreter returned an invalid quote");
 }
 const record: StudioChangeRequestRecord = { format: STUDIO_CHANGE_REQUEST_FORMAT, request: checked.value, stageId: input.stageId, quote, supersedes: input.supersedes ?? null };
 await rt.db.transaction(async (tx) => {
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
 const sent = await rt.db.get<SentMarker>(sentPath(address, input.requestId));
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
  sent: sent?.result ?? null,
 };
}

/** Submits a quoted request once and records its proposal together with its replay marker. */
export async function sendStudioChange(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly requestId: string }): Promise<StudioChangeSendResult> {
 assertPerson(address, input.person);
 const record = await requireRequest(rt.db, address, input.requestId);
 await stageFor(rt, address, input.person, record.stageId, record.request.target.artifactId);
 const markerPath = sentPath(address, input.requestId);
 const prior = await rt.db.get<SentMarker>(markerPath);
 if (prior !== null) return prior.result;
 const logicalStepId = `interpret/${input.requestId}`;
 const admission = await rt.db.get<OperationAdmission>(hostedOperationAdmissionPath(address.accountId, address.productionId, logicalStepId));
 const ordinal = admission?.ordinal ?? 0;
 if (!Number.isSafeInteger(ordinal) || ordinal < 0) throw new StateValueIntegrityError("invalid change operation admission");
 for (let index = 0; index <= ordinal; index += 1) {
  const operationId = hostedOperationId(address.productionId, logicalStepId, index);
  const operation = await rt.db.get<ProviderOperation>(hostedOperationPath(address.accountId, operationId));
  if (operation === null || operation.state === "not_submitted") continue;
  if (operation.state === "reserved") return { kind: "held", reason: "spend_refused", detail: "the request already has a reserved operation" };
  throw new StudioChangeRefused("submission_unknown", "the request has an earlier submission without a recorded proposal", operation.id);
 }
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
  const interpreted = await interpretOnce(rt.interpreter, { address, stationId: record.stageId, person: input.person,
   request: record.request, context: assembled, ceilingMicros: record.quote.maximumMicros });
  const currentAfter = await currentOf(rt.db, address, target.artifactId);
  const moved = currentAfter === null || currentAfter.revision !== target.baseRevision;
  if (interpreted.kind === "held" && !moved) return interpreted;
  if (moved) {
   const cause: ChangeRefusal = { code: "expired", detail: "the target moved after the quote" };
   const digest = assembled.digest;
   proposal = unanswered(record.request, "expired", digest, cause);
   context = { items: manifestOf(assembled), digest };
   validation = { ok: false, refusal: cause };
   operationIds = interpreted.kind === "proposal" ? interpreted.operationIds : [];
  } else if (interpreted.kind === "held") {
   return interpreted;
  } else if (interpreted.kind === "over_quote") {
   const quoted = await quoteStudioChange(rt, address, { person: input.person, stageId: record.stageId,
    artifactId: target.artifactId, baseRevision: target.baseRevision, text: record.request.text, supersedes: input.requestId }).catch((error: unknown) => {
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
     const existing = await tx.get<SentMarker>(markerPath);
     if (existing !== null) return existing.result;
     tx.create(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result } as unknown as Json);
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
    validation = validateProposal(proposal, target.scope, currentAfter.content, reads);
   }
  }
 }
 return rt.db.transaction(async (tx) => {
  const existing = await tx.get<SentMarker>(markerPath);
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
  if (existing !== null) return existing.result;
  const proposalRecord: StudioProposalRecord = { format: STUDIO_PROPOSAL_FORMAT, request: record.request, proposal: finalProposal, context, validation: finalValidation, createdAt, operationIds };
  if (existingProposal === null) tx.create(proposalPath, proposalRecord as unknown as Json);
  tx.create(markerPath, { format: STUDIO_CHANGE_REQUEST_SENT_FORMAT, result } as unknown as Json);
  return result;
 });
}
