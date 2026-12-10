import { createHash } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import type { ValidateFunction } from "ajv";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { studioReviewRenditionFile, studioReviewRenditionSchema, type StudioReviewItems, type StudioReviewRenditionRef } from "../../../../core/src/studio/review-media.ts";
export type { StudioReviewRendition, StudioReviewRenditionRef } from "../../../../core/src/studio/review-media.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import type { SelectionQuote } from "../../../../core/src/provider-selection.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { withHostedExecution, withHostedSpendAuthority, type ArmFreeSend } from "../../../../core/src/spend-authority.ts";
import { responseContainsCredential } from "../../../../core/src/secret-scan.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { currentHostedOperationId, hostedOperationPath, operationInputDigest, operationTransportDigest, OperationRepository, prepareActionOperationMembership, type OperationAuthority, type OperationTransport, type ProviderOperation } from "../operation-state.ts";
import { prepareOperationIndexTransition, verifyPreparedActionOperationMembershipInTransaction, type PreparedActionOperationMembership } from "../operation-index.ts";
import type { OperationLedgerLayer } from "../operation-ledger.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { canonicalStateJson } from "../state-values.ts";
import { assertStudioGateInstrumentAuthority, assertStudioGateInstrumentDebit, markStudioShotReadSlotsSettled, studioShotInstrumentStep, StudioCallBudgetExceeded, StudioEditorialBudgetUnconfirmed, type StudioGateInstrumentAuthority } from "./call-budget.ts";
import { readStudioJudgedRead, studioJudgedReadMatches, studioJudgedReadPath, type StudioJudgedReadRecord, type StudioJudgedReadVerdicts } from "./judged-read-record.ts";
import { studioShotAcceptedWorkIdentity } from "./shot-acceptance.ts";
import { admitStudioRequest, capIn, loadStudioAdmissionFacts, studioReadmissionRemaining, StudioAdmissionHeld, StudioCatalogChanged, type StudioReadmissionBound, type StudioStateFence } from "./admission.ts";
import { selectStudioModelCandidates } from "./model-routing.ts";
import { studioArtifactFence } from "./artifact-store.ts";
import { issueStudioConsentWireClearance, revokeStudioConsentWireClearance, type StudioConsentFence, type StudioConsentWireClearance, type StudioConsentWireGrant } from "./audio/consent-fence.ts";
import { assertStudioLease, type StudioAddress } from "./controller-core.ts";
import { studioDigest, studioReviewHeadPath, type StudioInputRef, type StudioPreparedTransport } from "./contract.ts";
import type { StudioGenerationClaim } from "./generation-claim.ts";
import { interpretationQuote, quoteRefusal, rateGeminiInterpretationReceipt, rateOpenAIInterpretationReceipt, type InterpretationFacts, type InterpretationUsageEvidence } from "./interpretation-pricing.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { StudioChecksBudgetHeld, checksSpendHeldAs } from "./checks-budget.ts";
import { isStudioState } from "./kind.ts";
import { assertStudioWorkActive, StudioWorkStopped } from "./resume-hold.ts";
import { armStudioSendPermit } from "./send-permit.ts";
import type { StudioReviewHead } from "./review-records.ts";
import { loadStudioReviewItems, studioReviewMediaFor, studioReviewMediaFrom, type StudioReviewMediaRead } from "./review-media.ts";
import { prepareStudioSettlementHold, studioModelUsageEvidencePath, type StudioModelUsageEvidence } from "./settlement.ts";


export type StudioModelInput = StudioInputRef | StudioReviewRenditionRef;
export type StudioModelPart =
 | { readonly kind: "text"; readonly text: string }
 | { readonly kind: "image" | "video" | "audio"; readonly input: StudioInputRef }
 | { readonly kind: "image" | "video" | "audio"; readonly rendition: StudioReviewRenditionRef };

export interface StudioModelCallRequest {
 readonly operationClass: OperationClass;
 readonly stationId: CreativeStation | null;
 /** Required at the shared-library address, absent or null elsewhere. */
 readonly scope?: OperationLedgerLayer | null;
 /** A judge names a catalog identity; a specific provider/model pin is also supported. */
 readonly pin: null | ModelRef | { readonly identity: string };
 readonly instructions: string;
 readonly parts: readonly StudioModelPart[];
 readonly schema: Json;
 readonly maxOutputTokens: number;
}

export interface StudioModelCallResult {
 readonly answer: Json;
 readonly operationId: string;
 readonly judged?: StudioJudgedReadVerdicts;
 readonly provider: string;
 readonly model: string;
 readonly settledMicros: number;
 readonly provisional: true;
}

/** Already verified content. Only text and image bytes are inline; video and audio use an uploaded file. */
export type StudioModelWirePart =
 | { readonly kind: "text"; readonly text: string }
 | { readonly kind: "image"; readonly mediaType: string; readonly base64: string }
 | { readonly kind: "video" | "audio"; readonly mediaType: string; readonly fileUri: string };

export interface StudioModelPort {
 factsOf(provider: string, model: string): InterpretationFacts | null;
 /** Builds exact bytes without a credential or a network request. */
 prepare(model: ModelRef, operationClass: OperationClass, input: { readonly instructions: string; readonly parts: readonly StudioModelWirePart[]; readonly schema: Json; readonly maxOutputTokens: number }): StudioPreparedTransport;
 count(call: StudioPreparedTransport, options: { readonly resolveCredential: () => Promise<string | null>; readonly authorize: () => Promise<void>; readonly arm: ArmFreeSend }): Promise<{ readonly ok: true; readonly inputTokens: number; readonly evidenceDigest: string } | { readonly ok: false; readonly status: number | null }>;
 send(call: StudioPreparedTransport, options: { readonly apiKey: string; readonly consent: StudioConsentWireGrant }): Promise<{ readonly ok: true; readonly providerResponseId: string | null; readonly answer: string | null; readonly receipt: Uint8Array; readonly model: string } | { readonly ok: false; readonly status: number }>;
 upload(bytes: Uint8Array, mediaType: string, options: { readonly apiKey: string; readonly authorize: () => Promise<void>; readonly arm: ArmFreeSend }): Promise<{ readonly name: string; readonly uri: string }>;
 delete(name: string, options: { readonly apiKey: string; readonly authorize: () => Promise<void>; readonly arm: ArmFreeSend }): Promise<void>;
}

export interface StudioModelCallOptions {
 /** A unique logical step for this paid attempt. A caller's retry must use a new step. */
 readonly logicalStepId: string;
 readonly expectedOrdinal?: number;
 readonly keys: (accountId: string, provider: string, credentialRevision: number) => Promise<string | null>;
 /** Reads a current artifact or rendition through this production's granted media store. */
 readonly readInput: (address: StudioAddress, claim: StudioGenerationClaim, input: StudioModelInput) => Promise<Uint8Array>;
 /** Reads only through tx and throws if the caller's state moved before free work, admission or dispatch. */
 readonly callerGuard?: (tx: StateTransaction) => Promise<void>;
 readonly gateInstrument?: StudioGateInstrumentAuthority;
 /** The consent fence the send is made under: prepared outside any transaction over the lineage the call reads, and checked by the dispatch transaction. */
 readonly consent: StudioConsentFence;
 /** Derive the gate's verdict before settlement so the paid read can be resumed without another send. */
 readonly judgedRead?: (answer: Json, source: { readonly operationId: string; readonly provider: string; readonly model: string }) => StudioJudgedReadVerdicts;
 /**
  * The most this action may spend across all its attempts, as approved before the first send. Each attempt is admitted against what the
  * earlier attempts left of it, and the cap read at dispatch is held to the same remainder, so a cap raised after the approval cannot lift it.
  */
 readonly ceilingMicros?: number;
 readonly commercial?: boolean;
 readonly catalog?: () => ProviderCatalog;
 readonly clock?: () => number;
 readonly maxClockSkewMs?: number;
}

export type StudioModelAnswerFailure =
 | { readonly kind: "parse" }
 | { readonly kind: "schema"; readonly keyword: string; readonly schemaPath: string };

export class StudioModelCallRefused extends Error {
 constructor(readonly code: "submission_unknown" | "invalid_answer" | "cost_unknown", readonly operationId: string, message: string, readonly failure?: StudioModelAnswerFailure) {
  super(message);
  this.name = "StudioModelCallRefused";
 }
}

const usagePath = (accountId: string, digest: string): string => `hostedAccounts/${hostedAccountKey(accountId)}/interpretationUsage/${digest.replace(/^sha256:/, "")}`;
const modelKey = (model: ModelRef): string => `${model.provider}\u0000${model.model}`;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Canonical decimal value, used only while reading a receipt, never stored. */
function decimalValue(source: string): string | null {
 const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
 if (!match) return null;
 let digits = `${match[2]}${match[3] ?? ""}`.replace(/^0+/, "");
 if (!digits) return "0";
 const trailing = /0*$/.exec(digits)?.[0].length ?? 0;
 if (trailing) digits = digits.slice(0, -trailing);
 try { return `${match[1]}${digits}e${BigInt(match[4] ?? "0") - BigInt((match[3] ?? "").length) + BigInt(trailing)}`; }
 catch { return null; }
}

/** Detect numeric values whose JSON round trip would change the provider's usage. */
function parseModelReceipt(raw: Uint8Array, usageField: "usage" | "usageMetadata"): { readonly root: Record<string, unknown>; readonly unrepresentable: boolean } | null {
 const tainted = new WeakSet<object>();
 const fields = new WeakMap<object, Set<string>>();
 const parse = JSON.parse as (text: string, reviver: (this: object, key: string, value: unknown, context?: { readonly source?: string }) => unknown) => unknown;
 let root: unknown;
 try {
  root = parse(new TextDecoder("utf-8", { fatal: true }).decode(raw), function(key, value, context) {
   const numberChanged = typeof value === "number" && (
    !Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) || Object.is(value, -0) ||
    context?.source === undefined || decimalValue(context.source) !== decimalValue(JSON.stringify(value))
   );
   const childChanged = value !== null && typeof value === "object" && tainted.has(value);
   if (numberChanged || childChanged) {
    tainted.add(this);
    const names = fields.get(this) ?? new Set<string>();
    names.add(key);
    fields.set(this, names);
   }
   return value;
  });
 } catch { return null; }
 return isRecord(root) ? { root, unrepresentable: fields.get(root)?.has(usageField) === true } : null;
}

/** Recovery may release an unsent reservation, but has no authority to admit or dispatch. */
const recoveryRefused = async (): Promise<never> => { throw new StateConflict("recovery cannot admit or dispatch an operation"); };
const recoveryAuthority: OperationAuthority = { quote: recoveryRefused, dispatch: recoveryRefused, cost: recoveryRefused };

/** Diagnostics contain no provider response, file URL, credential or caller-supplied text. */
function reportCleanup(event: string, count: number, operationId?: string): void {
 try { console.warn(JSON.stringify({ event, count, ...(operationId && /^operation-[a-f0-9]{64}$/.test(operationId) ? { operationId } : {}) })); } catch { /* A diagnostic must not replace the call outcome. */ }
}

async function fenceOf(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioStateFence> {
 const artifacts = await studioArtifactFence(reader, address);
 const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
 return { artifacts, reviewSequence: head?.sequence ?? null };
}


type StudioModelMediaPart = Exclude<StudioModelPart, { readonly kind: "text" }>;

function mediaInputOf(part: StudioModelMediaPart): StudioModelInput {
 if (("input" in part) === ("rendition" in part)) throw new StateConflict("invalid media input");
 return "input" in part ? part.input : part.rendition;
}

function validateModelMediaPart(part: StudioModelMediaPart): void {
 if (part.kind !== "image" && part.kind !== "video" && part.kind !== "audio") throw new StateConflict("invalid media input");
 const input = mediaInputOf(part);
 if (!input || typeof input !== "object" || typeof input.digest !== "string" || !/^sha256:[a-f0-9]{64}$/.test(input.digest) ||
  typeof input.mediaType !== "string" || !input.mediaType.startsWith(`${part.kind}/`)) throw new StateConflict("invalid media input");
 if ("input" in part) {
  if (!("revision" in input) || !Number.isSafeInteger(input.revision) || input.revision < 1) throw new StateConflict("invalid media input");
  return;
 }
 if (!("reviewMediaId" in input) || typeof input.reviewMediaId !== "string" || !/^rm_[a-f0-9]{40}$/.test(input.reviewMediaId) ||
  !creativeStationSchema.safeParse(input.stageId).success || !Number.isSafeInteger(input.version) || input.version < 1 ||
  !Number.isSafeInteger(input.bytes) || input.bytes < 1 || !input.rendition || typeof input.rendition !== "object") throw new StateConflict("invalid review rendition");
 const parsed = studioReviewRenditionSchema.safeParse(input.rendition);
 if (!parsed.success) throw new StateConflict("invalid review rendition");
 const rendition = parsed.data;
 if (rendition.role === "proxy" || rendition.role === "item") {
  if (!((part.kind === "video" && input.mediaType === "video/mp4") || (part.kind === "audio" && input.mediaType === "audio/mp4"))) throw new StateConflict("invalid review rendition");
 } else if (rendition.role === "window") {
  if (!Number.isSafeInteger(rendition.at) || rendition.at < 0 || part.kind !== "video" || input.mediaType !== "video/mp4") throw new StateConflict("invalid review rendition");
 } else if (rendition.role === "preview" || rendition.role === "strip") {
  if (part.kind !== "image" || input.mediaType !== "image/jpeg") throw new StateConflict("invalid review rendition");
 } else throw new StateConflict("invalid review rendition");
}

function validateModelBytes(input: StudioModelInput, value: unknown): asserts value is Uint8Array {
 if (!(value instanceof Uint8Array) || value.byteLength === 0 ||
  ("reviewMediaId" in input && value.byteLength !== input.bytes) ||
  `sha256:${createHash("sha256").update(value).digest("hex")}` !== input.digest) throw new StateConflict("the model input is missing or does not match its digest");
}

async function assertRenditionsCurrent(reader: Pick<StateTransaction, "get">, address: StudioAddress, inputs: readonly StudioReviewRenditionRef[], items: ReadonlyMap<string, StudioReviewItems>): Promise<void> {
 const records = new Map<string, StudioReviewMediaRead | null>();
 for (const input of inputs) {
  const key = `${input.stageId}/${input.version}`;
  let current = records.get(key);
  if (current === undefined) {
   current = await studioReviewMediaFrom(reader, address, input.stageId, input.version);
   records.set(key, current);
  }
  if (!current || current.record.id !== input.reviewMediaId || current.state.state !== "finished" || !current.state.outputs) throw new StateConflict("the review rendition is no longer current");
  const outputs = current.state.outputs;
  const selection = input.rendition;
  const file = studioReviewRenditionFile(outputs, selection, selection.role === "item" ? items.get(selection.index) ?? null : null);
  if (!file || file.digest !== input.digest || file.bytes !== input.bytes || file.mediaType !== input.mediaType) throw new StateConflict("the review rendition is no longer current");
 }
}

function requestCarriesCredential(request: StudioModelCallRequest, bytes: Iterable<Uint8Array>, key: string): boolean {
 if (responseContainsCredential(request.instructions, key) || responseContainsCredential(canonicalStateJson(request.schema), key)) return true;
 for (const part of request.parts) if (part.kind === "text" && responseContainsCredential(part.text, key)) return true;
 for (const value of bytes) if (responseContainsCredential(value, key)) return true;
 return false;
}

/** One call on the account's key, admitted and settled by the operation repository. */
export async function callStudioModel(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, request: StudioModelCallRequest, port: StudioModelPort, options: StudioModelCallOptions): Promise<StudioModelCallResult> {
 try {
  return await admittedStudioModelCall(db, address, claim, request, port, options);
 } catch (error) {
  // A reservation the Checks budget cannot cover is refused as spent; nothing has been sent when the reservation fails.
  if (address.productionId === STUDIO_CHECKS_PRODUCTION_ID && error instanceof StateConflict && (error.message === "budget cap exceeded" || error.message === "budget breached")) {
   throw new StudioChecksBudgetHeld("checks_budget_spent");
  }
  throw error;
 }
}

async function admittedStudioModelCall(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, request: StudioModelCallRequest, port: StudioModelPort, options: StudioModelCallOptions): Promise<StudioModelCallResult> {
 try {
  return await runStudioModelCall(db, address, claim, request, port, options);
 } catch (error) {
  if (!(error instanceof StudioCatalogChanged)) throw error;
  // Nothing was sent: rebuild once against the new catalog and the first reservation's ceiling.
  const { expectedOrdinal: _expectedOrdinal, ...retryOptions } = options;
  return runStudioModelCall(db, address, claim, request, port, retryOptions);
 }
}

async function runStudioModelCall(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, request: StudioModelCallRequest, port: StudioModelPort, options: StudioModelCallOptions): Promise<StudioModelCallResult> {
 const clock = options.clock ?? Date.now;
 const skew = options.maxClockSkewMs ?? 0;
 const catalog = options.catalog ?? loadProviderCatalog;
 const actionId = claim.lease.actionId;
 const definition = OPERATION_CLASSES[request.operationClass];
 if (!definition || !(request.operationClass === "model-review" || request.operationClass === "gate-instrument" || (request.operationClass as string) === "agent-authoring")) throw new StateConflict("the operation class is not a hosted model call");
 if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1 || request.maxOutputTokens > 16384) throw new StateConflict("the output cap must be from 1 to 16384");
 if (typeof request.instructions !== "string" || !request.instructions || !Array.isArray(request.parts) || request.parts.length === 0) throw new StateConflict("the model request is incomplete");
 if (!request.stationId ? request.stationId !== null : !creativeStationSchema.safeParse(request.stationId).success) throw new StateConflict("invalid stage");
 const scope = request.scope ?? null;
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
  if (request.stationId !== null || scope === null || (scope.kind !== "client" && scope.kind !== "series") || typeof scope.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._~-]{0,199}$/.test(scope.id)) throw new StateConflict("a shared library model call requires a valid layer scope");
 } else if (scope !== null) throw new StateConflict("a production model call cannot name a library layer");
 if (!definition.routedByPrice && request.pin === null) throw new StateConflict("this class requires a model pin");
 if (!options.logicalStepId || Buffer.byteLength(options.logicalStepId) > 500) throw new StateConflict("invalid logical step");
 if (!isRecord(request.schema)) throw new StateConflict("the answer schema must be an object");
 if (request.schema["$async"] === true) throw new StateConflict("asynchronous answer schemas are not supported");
 let validate: ValidateFunction;
 try { validate = new Ajv2020({ strict: false, allErrors: false }).compile(request.schema); }
 catch { throw new StateConflict("the answer schema is invalid"); }
 const authorize = async () => {
  const action = await db.get<Action>(hostedActionPath(address.accountId, actionId));
  assertStudioLease(action, claim.lease, address.productionId, clock(), skew);
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || production.status !== "active" || production.revision !== claim.expectedRevision) throw new StateConflict("production revision or status conflict");
  if (isStudioState(production.state)) {
   if ((action.workEpoch ?? null) !== (claim.lease.workEpoch ?? null)) throw new StateConflict("stale or expired lease");
   await assertStudioWorkActive(db, address, claim.lease.workEpoch ?? null);
  }
 };
 const assertInstrument = async (reader: Pick<StateTransaction, "get">, operation?: ProviderOperation) => {
  if (request.operationClass !== "gate-instrument") return null;
  if (options.gateInstrument !== undefined && (options.gateInstrument.requestDigest !== studioDigest(request) || options.gateInstrument.stationId !== request.stationId)) {
   throw new StateConflict("the judged model request changed");
  }
  const match = await assertStudioGateInstrumentAuthority(reader, address, actionId, claim.lease, options.gateInstrument);
  if (match === null) return null;
  if (options.callerGuard === undefined) throw new StateConflict("the judged instrument guard is unavailable");
  if (options.logicalStepId !== studioShotInstrumentStep(actionId, match.slot)) throw new StateConflict("the judged model step changed");
  if (operation !== undefined) await assertStudioGateInstrumentDebit(reader, address, match, operation);
  return match;
 };
 const instrumentMatch = await db.transaction((tx) => assertInstrument(tx));
 await authorize();
 const operationPath = hostedOperationPath(address.accountId, await currentHostedOperationId(db, address.accountId, address.productionId, options.logicalStepId));
 const recovery = new OperationRepository(db, address.accountId, { maxClockSkewMs: skew, clock, authority: recoveryAuthority });
 const guard = async (tx: StateTransaction, operation: ProviderOperation): Promise<void> => {
  const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  assertStudioLease(action, claim.lease, address.productionId, clock(), skew);
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || production.status !== "active" || production.revision !== claim.expectedRevision) throw new StateConflict("production revision or status conflict");
  if (isStudioState(production.state)) {
   if ((action.workEpoch ?? null) !== (claim.lease.workEpoch ?? null)) throw new StateConflict("stale or expired lease");
   await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
  }
  if (operation.productionId !== address.productionId || operation.parentActionId !== actionId || operation.logicalStepId !== options.logicalStepId ||
   operation.inputBindingDigest !== operationInputDigest({ provider: operation.provider, model: operation.model, request } as unknown as Json)) {
   throw new StateConflict("the model step request changed after its first admission");
  }
 };
 const markUnresolved = async (operationId: string, nonce: string | null): Promise<void> => {
  const path = hostedOperationPath(address.accountId, operationId);
  await db.transaction(async (tx) => {
   const current = await tx.get<ProviderOperation>(path);
   if (!current || current.id !== operationId || (nonce !== null && current.dispatchNonce !== nonce)) throw new StateConflict("the recovered operation moved");
   await guard(tx, current);
   if (current.state === "dispatching" && current.dispatchConsumed !== false) {
    const transition = await prepareOperationIndexTransition(tx, address.accountId, current, "unknown");
    tx.set(path, { ...current, state: "unknown" });
    transition();
   } else if (current.state !== "unknown" && current.state !== "acknowledged" && current.state !== "result_ready" && current.state !== "settled") {
    throw new StateConflict("the recovered operation moved");
   }
  });
 };
 let previous = await db.get<ProviderOperation>(operationPath);
 if (previous !== null) {
  if (previous.productionId !== address.productionId || previous.parentActionId !== actionId || previous.logicalStepId !== options.logicalStepId ||
   previous.inputBindingDigest !== operationInputDigest({ provider: previous.provider, model: previous.model, request } as unknown as Json)) {
   throw new StateConflict("the model step request changed after its first admission");
  }
  if (instrumentMatch !== null && options.judgedRead !== undefined && previous.state === "settled") {
   const saved = await db.transaction(async (tx) => {
    const current = await tx.get<ProviderOperation>(operationPath);
    if (current === null || current.id !== previous!.id || current.state !== "settled") throw new StateConflict("the model step moved");
    await guard(tx, current);
    if (options.callerGuard) await options.callerGuard(tx);
    const match = await assertInstrument(tx, current);
    return match === null ? null : readStudioJudgedRead(tx, address, current, match.slot);
   });
   if (saved === null) throw new StudioModelCallRefused("invalid_answer", previous.id, "the settled read has no usable recorded answer");
   return { answer: null, judged: { usable: saved.usable, checks: saved.checks }, operationId: previous.id,
    provider: previous.provider, model: previous.model, settledMicros: previous.accounting?.basis === "metered_list_price" ? previous.accounting.provisionalMicros : previous.actualMicros ?? 0, provisional: true };
  }
  if (previous.state === "reserved" || (previous.state === "dispatching" && previous.dispatchConsumed === false)) {
   try {
    await recovery.cancelReservedOperation(previous.id, { unconsumedDispatch: true, guard });
   } catch (error) {
    if (error instanceof StudioWorkStopped) throw error;
    const current = await db.get<ProviderOperation>(operationPath);
    if (!current || (current.state !== "not_submitted" && current.state !== "unknown" &&
     !(current.state === "dispatching" && current.dispatchConsumed !== false) &&
     current.state !== "acknowledged" && current.state !== "result_ready" && current.state !== "settled")) throw error;
   }
   previous = await db.get<ProviderOperation>(operationPath);
   if (previous === null) throw new StateConflict("the recovered operation is missing");
  }
  if (previous.state === "dispatching" || previous.state === "unknown" || previous.state === "acknowledged" || previous.state === "result_ready") {
   const id = previous.id;
   await markUnresolved(id, previous.dispatchNonce);
   throw new StudioModelCallRefused("submission_unknown", id, "the operation may have been submitted and is not sent again");
  }
  if (previous.state !== "not_submitted") throw new StateConflict("this model step already has an operation and is not sent again");
 }
 let readmissionBound: StudioReadmissionBound | undefined;
 let preparedMembership: PreparedActionOperationMembership | undefined;
 let expectedOrdinal = options.expectedOrdinal ?? 0;
 if (previous !== null) {
  preparedMembership = await prepareActionOperationMembership(db, address.accountId, address.productionId, actionId);
  const stepOperations: ProviderOperation[] = [];
  for (const id of preparedMembership.operationIds) {
   const operation = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
   if (!operation || operation.id !== id || operation.productionId !== address.productionId || operation.parentActionId !== actionId) throw new StateConflict("original request ceiling unavailable");
   if (operation.logicalStepId !== options.logicalStepId) continue;
   if (operation.inputBindingDigest !== operationInputDigest({ provider: operation.provider, model: operation.model, request } as unknown as Json)) throw new StateConflict("the model step request changed after its first admission");
   stepOperations.push(operation);
  }
  const first = stepOperations[0];
  if (!first || !stepOperations.some((operation) => operation.id === previous!.id)) throw new StateConflict("original request ceiling unavailable");
  readmissionBound = { ceilingMicros: first.maximumMicros, operationIds: stepOperations.map((operation) => operation.id) };
  expectedOrdinal = (previous.admissionOrdinal ?? 0) + 1;
 }
 const media: StudioModelMediaPart[] = [];
 const renditions: StudioReviewRenditionRef[] = [];
 for (const part of request.parts) {
  if (part.kind === "text") {
   if (typeof part.text !== "string" || part.text.length === 0) throw new StateConflict("an empty text part is not allowed");
   continue;
  }
  validateModelMediaPart(part);
  media.push(part);
  const input = mediaInputOf(part);
  if ("rendition" in part && "reviewMediaId" in input) renditions.push(input);
 }
 const renditionItems = new Map<string, StudioReviewItems>();
 for (const input of renditions) if (input.rendition.role === "item" && !renditionItems.has(input.rendition.index)) {
  const record = await studioReviewMediaFor(db, address, input.stageId, input.version);
  if (!record || record.record.id !== input.reviewMediaId || record.state.state !== "finished" || !record.state.outputs) throw new StateConflict("the review rendition is no longer current");
  const items = await loadStudioReviewItems(db, address, record.state.outputs);
  if (!items || items.ref.digest !== input.rendition.index) throw new StateConflict("the review rendition is no longer current");
  renditionItems.set(items.ref.digest, items);
 }
 const fence = await fenceOf(db, address);
 const loaded = await loadStudioAdmissionFacts(db, address, request.operationClass, clock, catalog(), request.stationId);
 const approved = options.ceilingMicros;
 if (approved !== undefined && (!Number.isSafeInteger(approved) || approved < 0)) throw new StateConflict("invalid request ceiling");
 const earlier = approved === undefined ? [] : (await prepareActionOperationMembership(db, address.accountId, address.productionId, actionId)).operationIds;
 const approvedRemaining = (reader: Pick<StateTransaction, "get">): Promise<number | null> => approved === undefined ? Promise.resolve(null) : studioReadmissionRemaining(reader, address, actionId, { ceilingMicros: approved, operationIds: earlier });
 const remainingNow = await approvedRemaining(db);
 if (remainingNow === 0) throw new StudioAdmissionHeld("spend_refused", "the approved ceiling has no room remaining");
 const facts = remainingNow === null || loaded.cap.kind !== "set" ? loaded : { ...loaded, cap: { kind: "set" as const, maxOperationMicroUsd: Math.min(loaded.cap.maxOperationMicroUsd, remainingNow) } };
 const { plan, eligible, modalities } = await selectStudioModelCandidates({ db, address, request, facts, port, commercial: options.commercial !== false });
 const currentFence = await fenceOf(db, address);
 if (currentFence.artifacts !== fence.artifacts || currentFence.reviewSequence !== fence.reviewSequence) throw new StateConflict("studio artifacts or reviews moved during admission");
 const uploaded: { readonly name: string; readonly options: { readonly apiKey: string; readonly authorize: () => Promise<void>; readonly arm: ArmFreeSend } }[] = [];
 let cleanupOperationId: string | undefined;
 const freeGuard = (provider: string, credentialRevision: number) => async (tx: StateTransaction): Promise<void> => {
  const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
  assertStudioLease(action, claim.lease, address.productionId, clock(), skew);
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || production.status !== "active" || production.revision !== claim.expectedRevision) throw new StateConflict("production revision or status conflict");
  if (isStudioState(production.state) && (action.workEpoch ?? null) !== (claim.lease.workEpoch ?? null)) throw new StateConflict("stale or expired lease");
  await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
  const credential = await tx.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`);
  if (!credential || credential.schema !== 1 || credential.state !== "active" || credential.revision !== credentialRevision) throw new StateConflict("provider credential unavailable or changed");
  const current = await fenceOf(tx, address);
  if (current.artifacts !== fence.artifacts || current.reviewSequence !== fence.reviewSequence) throw new StateConflict("studio artifacts or reviews moved during admission");
  if (renditions.length > 0) await assertRenditionsCurrent(tx, address, renditions, renditionItems);
  if (options.callerGuard) await options.callerGuard(tx);
  await assertInstrument(tx);
 };
 const armFree = (kind: "count" | "files", provider: string, credentialRevision: number, source: unknown): ArmFreeSend =>
  (wire) => armStudioSendPermit({ db, clock, maxClockSkewMs: skew }, address, {
   kind, expectedEpoch: claim.lease.workEpoch ?? null, ttlMs: 30_000 + 2 * skew, guard: freeGuard(provider, credentialRevision),
   subject: { wire, provider, credentialRevision, source, requestDigest: studioDigest(JSON.parse(JSON.stringify(request))), logicalStepId: options.logicalStepId, actionId, claimId: claim.lease.claimId, leaseEpoch: claim.lease.epoch, expectedRevision: claim.expectedRevision },
  });
 try {
  const bytes = new Map<StudioModelInput, Uint8Array>();
  if (eligible.length > 0 && renditions.length > 0) await db.transaction((tx) => assertRenditionsCurrent(tx, address, renditions, renditionItems));
  if (eligible.length > 0) for (const part of media) {
   const input = mediaInputOf(part);
   await authorize();
   if (options.callerGuard) await db.transaction((tx) => options.callerGuard!(tx));
   if (bytes.has(input)) continue;
   const value = await options.readInput(address, claim, input);
   validateModelBytes(input, value);
   bytes.set(input, value);
  }
  const assertNoCredential = (key: string): void => {
   if (requestCarriesCredential(request, bytes.values(), key)) throw new StudioAdmissionHeld("prohibition", "The request contains a saved provider key, so nothing was sent.");
  };
  const providerParts = new Map<string, readonly StudioModelWirePart[]>();
  for (const provider of [...new Set(eligible.map((item) => item.provider))]) {
   const credential = facts.credentials.get(provider);
   if (!credential) continue;
   await authorize();
   if (options.callerGuard) await db.transaction((tx) => options.callerGuard!(tx));
   const key = await options.keys(address.accountId, provider, credential.revision);
   if (!key) continue;
   assertNoCredential(key);
   const current = async () => db.transaction(freeGuard(provider, credential.revision));
   const converted: StudioModelWirePart[] = [];
   for (const part of request.parts) {
    if (part.kind === "text") { converted.push(part); continue; }
    const input = mediaInputOf(part);
    const data = bytes.get(input);
    if (!data) throw new StateConflict("the model input is unavailable");
    if (part.kind === "image") { converted.push({ kind: "image", mediaType: input.mediaType, base64: Buffer.from(data).toString("base64") }); continue; }
    if (provider !== "gemini") throw new StateConflict("this provider cannot read video or audio");
    await current();
    const armFile = armFree("files", provider, credential.revision, JSON.parse(JSON.stringify(input)));
    const fileOptions = {
     apiKey: key, authorize: current, arm: async (subject: Parameters<ArmFreeSend>[0]) => {
      if (subject.operation === "gemini.files.upload" && subject.bodyDigest !== input.digest) throw new StateConflict("the model input changed before upload");
      return armFile(subject);
     }
    };
    const file = await withHostedExecution(() => port.upload(data, input.mediaType, fileOptions));
    uploaded.push({ name: file.name, options: fileOptions });
    converted.push({ kind: part.kind, mediaType: input.mediaType, fileUri: file.uri });
   }
   providerParts.set(provider, converted);
  }
  const pricedFacts = new Map<string, InterpretationFacts>();
  const checksSpend = address.productionId === STUDIO_CHECKS_PRODUCTION_ID
   ? { available: facts.budgets.production.availableMicroUsd, cap: facts.cap.kind === "set" ? facts.cap.maxOperationMicroUsd : null, breached: facts.budgets.production.breached }
   : null;
  const prepared = await admitStudioRequest({
   db, address, actionId, operationClass: request.operationClass, scope, payload: { logicalStepId: options.logicalStepId }, facts, plan, fence,
   logicalStepId: options.logicalStepId, expectedOrdinal, readmissionBound, clock, lease: claim.lease, maxClockSkewMs: skew,
   requestShape: null,
   requestFor: (model) => ({ provider: model.provider, model: model.model, request }),
   prepare: async (candidate) => {
    const model = { provider: candidate.provider, model: candidate.model };
    const modelFacts = port.factsOf(model.provider, model.model);
    const parts = providerParts.get(model.provider);
    if (!modelFacts || !parts || quoteRefusal(modelFacts, facts.nowDate, { outputCap: request.maxOutputTokens, modalities }) !== null) throw new StudioAdmissionHeld("route_unavailable", `${model.provider}/${model.model} has no sourced rate for this request`);
    pricedFacts.set(modelKey(model), modelFacts);
    return port.prepare(model, request.operationClass, { instructions: request.instructions, parts, schema: request.schema, maxOutputTokens: request.maxOutputTokens });
   },
   quote: async ({ candidate, prepared: call }) => {
    const modelFacts = pricedFacts.get(modelKey(candidate));
    const credential = facts.credentials.get(candidate.provider);
    if (!modelFacts || !credential) return null;
    const check = async () => db.transaction(freeGuard(candidate.provider, credential.revision));
    await check();
    const count = await withHostedExecution(() => port.count(call, {
     resolveCredential: async () => {
      await check();
      const key = await options.keys(address.accountId, candidate.provider, credential.revision);
      if (key) assertNoCredential(key);
      return key;
     }, authorize: check, arm: armFree("count", candidate.provider, credential.revision, { model: candidate.model, transport: call.transport })
    }));
    if (!count.ok) return null;
    const maximum = interpretationQuote(modelFacts, { countedInput: count.inputTokens, today: facts.nowDate, outputCap: request.maxOutputTokens, modalities });
    if (maximum === null || maximum < 1) return null;
    return { ...candidate, ref: `quote:${operationInputDigest({ evidence: count.evidenceDigest, maximum, model: modelKey(candidate) })}`, accountId: address.accountId, maximumMicroUsd: maximum, source: "provider_facts", current: true } satisfies SelectionQuote;
   },
  }).catch((error: unknown) => { throw checksSpendHeldAs(error, checksSpend) ?? error; });
  const priced = pricedFacts.get(modelKey(prepared.chosen));
  if (!priced) throw new StateConflict("the selected model has no source facts");
  const route = studioRouteFor(prepared.chosen.provider, request.operationClass);
  if (!route || route.endpointId !== prepared.transport.endpointId) throw new StateConflict("the selected model has no route");
  const verify = async (tx: StateTransaction): Promise<void> => {
   const credential = await tx.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, prepared.chosen.provider)}`);
   if (!credential || credential.schema !== 1 || credential.state !== "active" || credential.revision !== prepared.quote.credentialRevision) throw new StateConflict("provider credential unavailable or changed");
   const cap = await capIn(tx, address.accountId, request.operationClass);
   if (cap.kind !== "set" || cap.maxOperationMicroUsd < prepared.quote.maximumMicros) throw new StateConflict("operation cap unavailable or changed");
   const approvedLeft = await approvedRemaining(tx);
   if (approvedLeft !== null && approvedLeft < prepared.quote.maximumMicros) throw new StateConflict("the approved request ceiling is exceeded");
   if (catalog().revision !== facts.catalog.revision) throw new StudioCatalogChanged();
   if (prepared.quote.readmissionBound && await studioReadmissionRemaining(tx, address, actionId, prepared.quote.readmissionBound) < prepared.quote.maximumMicros) throw new StateConflict("the original request ceiling is exceeded");
   const current = await fenceOf(tx, address);
   if (current.artifacts !== fence.artifacts || current.reviewSequence !== fence.reviewSequence) throw new StateConflict("studio artifacts or reviews moved after admission");
   if (renditions.length > 0) await assertRenditionsCurrent(tx, address, renditions, renditionItems);
   if (options.callerGuard) await options.callerGuard(tx);
   await assertInstrument(tx);
  };
  // The wire clearance minted by the dispatch transaction, held until the send consumes it or the attempt ends.
  const wireMint: { clearance: StudioConsentWireClearance | null } = { clearance: null };
  const authority: OperationAuthority = {
   quote: async (tx, context) => {
    if (preparedMembership) await verifyPreparedActionOperationMembershipInTransaction(tx, address.accountId, preparedMembership);
    await verify(tx);
    if (context.logicalStepId !== options.logicalStepId || context.inputBindingDigest !== prepared.requestDigest) throw new StateConflict("model admission binding changed");
    return { ...prepared.quote, ...(options.gateInstrument === undefined ? {} : { shotInstrument: options.gateInstrument }) };
   },
   dispatch: async (tx, context) => {
    await verify(tx);
    const op = context.operation;
    await assertInstrument(tx, op);
    if (op.operationClass !== request.operationClass || op.requestDigest !== prepared.requestDigest || op.transportDigest !== prepared.transportDigest || op.quoteDigest !== prepared.quote.quoteDigest) throw new StateConflict("model dispatch binding changed");
    // Consuming the dispatch permit releases the wire. Its clearance is minted here, after the consent fence is asserted in this transaction.
    if (op.state === "dispatching" && op.dispatchConsumed === false && op.dispatchNonce !== null) {
     if (wireMint.clearance !== null) revokeStudioConsentWireClearance(wireMint.clearance);
     wireMint.clearance = await issueStudioConsentWireClearance(tx, address, new Date(clock()).toISOString(), options.consent, { operationId: op.id, nonce: op.dispatchNonce, transportDigest: prepared.transportDigest });
    }
   },
   cost: async (tx, operation, digest, kind) => {
    if (kind !== "result") throw new StateConflict("model non-submission is not proven");
    const evidence = await tx.get<InterpretationUsageEvidence>(usagePath(address.accountId, digest));
    if (!evidence || evidence.rawReceiptDigest !== operation.resultDigest || evidence.model !== operation.model || evidence.evidenceDigest !== digest) throw new StateConflict("usage evidence does not settle this operation");
    return { basis: "metered_list_price", micros: evidence.ledgerMicros, evidenceDigest: digest };
   },
  };
  let pendingJudged: { readonly record: StudioJudgedReadRecord; readonly micros: number; readonly evidenceDigest: string } | null = null;
  const operations = new OperationRepository(db, address.accountId, { maxClockSkewMs: skew, clock, authority, onSettled: async (tx, settled) => {
   const pending = pendingJudged;
   const view: ProviderOperation = pending === null ? settled : { ...settled, resultDigest: pending.record.resultDigest,
    costEvidenceDigest: pending.evidenceDigest, actualMicros: null, accounting: { schema: 1, basis: "metered_list_price", provisionalMicros: pending.micros } };
   let create = false;
   if (pending !== null) {
    const existing = await tx.get<unknown>(studioJudgedReadPath(address, settled.id));
    if (existing !== null) {
     let identical = false;
     try { identical = canonicalStateJson(existing) === canonicalStateJson(pending.record); } catch { /* Malformed records are conflicts too. */ }
     if (!identical) throw new StateConflict("judged read record changed");
    }
    create = existing === null;
   }
   const mark = await markStudioShotReadSlotsSettled(tx, address, view, pending?.record);
   return () => {
    if (create && pending !== null) tx.create(studioJudgedReadPath(address, settled.id), pending.record);
    mark();
   };
  } });
  const begun = await operations.beginOperation({ productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, logicalStepId: options.logicalStepId, inputBindingDigest: prepared.requestDigest }).catch((error: unknown) => {
   if (error instanceof StudioCallBudgetExceeded || error instanceof StudioEditorialBudgetUnconfirmed) throw new StudioAdmissionHeld("spend_refused", error.message);
   if (error instanceof StateConflict && error.message === "resume release cap exceeded") throw new StudioAdmissionHeld("spend_refused", "the reviewed Resume spending ceiling has no room for this request");
   throw error;
  });
  cleanupOperationId = begun.operation.id;
  if (begun.disposition !== "send") throw new StateConflict(`the model step already holds an operation in state ${begun.operation.state}`);
  const operation = begun.operation;
  if (operation.transportDigest !== prepared.transportDigest) throw new StateConflict("the model step is already reserved under another transport");
  /** The lease or production may have moved, but this cancellation still owns only its admitted terms and permit. */
  const releaseOwnReservation = (nonce: string | null, extra: { readonly unconsumedDispatch?: boolean; readonly refusedBeforeWire?: { readonly operationId: string; readonly nonce: string }; readonly reason?: "catalog_changed" } = {}): Promise<void> =>
   operations.cancelReservedOperation(operation.id, {
    ...extra,
    guard: async (tx, current) => {
     const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
     if (production && isStudioState(production.state)) {
      if ((current.workEpoch ?? null) !== (claim.lease.workEpoch ?? null)) throw new StateConflict("operation work epoch changed");
      await assertStudioWorkActive(tx, address, claim.lease.workEpoch ?? null);
     }
     if (current.id !== operation.id || current.productionId !== operation.productionId || current.parentActionId !== operation.parentActionId ||
      current.logicalStepId !== operation.logicalStepId || current.inputBindingDigest !== operation.inputBindingDigest ||
      current.requestDigest !== operation.requestDigest || current.transportDigest !== operation.transportDigest || current.quoteDigest !== operation.quoteDigest ||
      current.credentialRevision !== operation.credentialRevision || current.maximumMicros !== operation.maximumMicros || current.stationId !== operation.stationId ||
      current.dispatchNonce !== nonce) throw new StateConflict("the reserved model operation moved");
    },
   });
  let key: string | null;
  try {
   await authorize();
   if (options.callerGuard) await db.transaction((tx) => options.callerGuard!(tx));
   key = await options.keys(address.accountId, operation.provider, operation.credentialRevision);
   if (key) {
    assertNoCredential(key);
    for (const input of new Set(renditions)) {
     await authorize();
     if (options.callerGuard) await db.transaction((tx) => options.callerGuard!(tx));
     validateModelBytes(input, bytes.get(input));
     validateModelBytes(input, await options.readInput(address, claim, input));
    }
   }
  } catch (error) {
   try { await releaseOwnReservation(null); } catch { reportCleanup("studio_model_reservation_release_failed", 1, operation.id); }
   throw error;
  }
  if (!key) {
   try { await releaseOwnReservation(null); } catch { reportCleanup("studio_model_reservation_release_failed", 1, operation.id); }
   throw new StudioAdmissionHeld("credential_unavailable", `no saved key for ${operation.provider}`);
  }
  let permit;
  let minted: StudioConsentWireClearance | null = null;
  try {
   permit = await operations.authorizeDispatch({ operationId: operation.id, productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease });
   await operations.consumeDispatch({ permit, productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, transport: prepared.transport });
   minted = wireMint.clearance;
   wireMint.clearance = null;
  } catch (error) {
   if (wireMint.clearance !== null) { revokeStudioConsentWireClearance(wireMint.clearance); wireMint.clearance = null; }
   try {
    const current = await operations.getOperation(operation.id);
    if (current?.state === "reserved" || (current?.state === "dispatching" && current.dispatchConsumed === false && permit?.nonce === current.dispatchNonce)) await releaseOwnReservation(permit?.nonce ?? null, { unconsumedDispatch: true, ...(error instanceof StudioCatalogChanged ? { reason: "catalog_changed" as const } : {}) });
   } catch { reportCleanup("studio_model_reservation_release_failed", 1, operation.id); }
   throw error;
  }
  let outcome: Awaited<ReturnType<StudioModelPort["send"]>>;
  let unsafeResponse = false;
  const consentRefused: { error: StateConflict | null } = { error: null };
  const checkConsentBeforeWire = async (): Promise<void> => {
   try { await db.transaction(async (tx) => {
    if (options.callerGuard) await options.callerGuard(tx);
    await assertInstrument(tx, operation);
   }); }
   catch (error) {
    if (error instanceof StateConflict) consentRefused.error = error;
    throw error;
   }
  };
  if (minted === null) throw new StateConflict("recording consent wire clearance unavailable");
  const grant: StudioConsentWireGrant = { clearance: minted, address, operationId: operation.id, nonce: permit.nonce, transportDigest: prepared.transportDigest };
  try {
   await authorize();
   await checkConsentBeforeWire();
   outcome = await withHostedExecution(() => withHostedSpendAuthority(async (observed: OperationTransport) => {
    if (operationTransportDigest(observed) !== prepared.transportDigest) throw new StateConflict("the submitted request differs from the permitted transport");
    await authorize();
    await checkConsentBeforeWire();
   }, () => port.send({ operationClass: request.operationClass, transport: prepared.transport, handle: prepared.handle }, { apiKey: key, consent: grant })));
   if (outcome.ok) unsafeResponse = responseContainsCredential(outcome.receipt, key);
   if (outcome.ok && !unsafeResponse && (outcome.model !== prepared.chosen.model || (prepared.chosen.provider === "gemini" && (() => { try { const root: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(outcome.receipt)); return isRecord(root) && typeof root["modelVersion"] === "string" && root["modelVersion"] !== prepared.chosen.model; } catch { return true; } })()))) throw new Error("provider model mismatch");
  } catch (error) {
   if (error instanceof StudioWorkStopped) throw error;
   // A caller guard refusal before the wire, with the grant never spent, proves no request reached the transport.
   if (consentRefused.error !== null && error === consentRefused.error && revokeStudioConsentWireClearance(grant.clearance)) {
    try { await releaseOwnReservation(permit.nonce, { refusedBeforeWire: permit }); } catch { reportCleanup("studio_model_reservation_release_failed", 1, operation.id); }
    throw error;
   }
   try { await markUnresolved(operation.id, permit.nonce); } catch { reportCleanup("studio_model_unknown_record_failed", 1, operation.id); }
   throw new StudioModelCallRefused("submission_unknown", operation.id, `the result was not recorded and the request will not be sent again (${messageOf(error)})`);
  } finally {
   revokeStudioConsentWireClearance(grant.clearance);
  }
  if (!outcome.ok) {
   try { await markUnresolved(operation.id, permit.nonce); } catch { reportCleanup("studio_model_unknown_record_failed", 1, operation.id); }
   throw new StudioModelCallRefused("submission_unknown", operation.id, `the provider answered HTTP ${outcome.status}; its cost is unknown`);
  }
  const digest = `sha256:${createHash("sha256").update(outcome.receipt).digest("hex")}`;
  const jobId = unsafeResponse ? "withheld" : outcome.providerResponseId ?? `receipt-${digest.slice(7, 39)}`;
  const usageField = priced.provider === "openai" ? "usage" : "usageMetadata";
  const parsed = unsafeResponse ? null : parseModelReceipt(outcome.receipt, usageField);
  if (!unsafeResponse && parsed === null) {
   try { await markUnresolved(operation.id, permit.nonce); } catch { reportCleanup("studio_model_unknown_record_failed", 1, operation.id); }
   throw new StudioModelCallRefused("submission_unknown", operation.id, "the provider receipt could not be read");
  }
  const hasUsage = unsafeResponse || (parsed !== null && Object.hasOwn(parsed.root, usageField));
  const value = !unsafeResponse && parsed !== null && hasUsage ? parsed.root[usageField] as Json : null;
  const evidence = unsafeResponse || parsed?.unrepresentable ? null : priced.provider === "openai"
   ? rateOpenAIInterpretationReceipt(outcome.receipt, priced, { model: prepared.chosen.model, responseId: outcome.providerResponseId ?? "" })
   : rateGeminiInterpretationReceipt(outcome.receipt, priced, { model: prepared.chosen.model, ...(outcome.providerResponseId === null ? {} : { responseId: outcome.providerResponseId }), modalities });
  if (!evidence) {
   const reason = hasUsage ? "unrated" as const : "unreported" as const;
   const usage: StudioModelUsageEvidence["usage"] = unsafeResponse ? { present: true, withheld: "credential" } : !hasUsage ? { present: false } : parsed?.unrepresentable ? { present: true, withheld: "unrepresentable" } : { present: true, value };
   if (!operation.endpointId) throw new StateConflict("the model operation has no endpoint");
   const record: StudioModelUsageEvidence = {
    format: "studio-model-usage-evidence-v1", accountId: address.accountId, productionId: address.productionId,
    operationId: operation.id, endpointId: operation.endpointId, provider: operation.provider, model: operation.model,
    credentialRevision: operation.credentialRevision, dispatchNonce: permit.nonce, resultDigest: digest, reason, usage,
   };
   const evidenceDigest = studioDigest(record);
   const path = studioModelUsageEvidencePath(address.accountId, evidenceDigest);
   await db.transaction(async (tx) => {
    const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
    if (!current || current.dispatchNonce !== permit.nonce) throw new StateConflict("the model operation moved");
    const existing = await tx.get<StudioModelUsageEvidence>(path);
    if (existing !== null && studioDigest(existing) !== evidenceDigest) throw new StateConflict("model usage evidence conflict");
    const transition = current.state === "result_ready" ? null : await prepareOperationIndexTransition(tx, address.accountId, current, "result_ready");
    const commitHold = await prepareStudioSettlementHold(tx, address.accountId, current, {
     reason, evidenceDigest, resultDigest: digest, guard,
     acknowledgement: { providerJobId: jobId, acknowledgementDigest: operationInputDigest({ providerJobId: jobId, transportDigest: prepared.transportDigest }) },
    });
    if (existing === null) tx.create(path, record as unknown as Json);
    commitHold();
    transition?.();
   });
   throw new StudioModelCallRefused("cost_unknown", operation.id, "the usage receipt cannot be rated; the reservation remains in place");
  }
  await operations.recordAcknowledgement(permit, jobId, operationInputDigest({ providerJobId: jobId, transportDigest: prepared.transportDigest }), { guard });
  await operations.recordResultPendingCost(permit, digest, { guard });
  await db.transaction(async (tx) => {
   const current = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, operation.id));
   if (!current || current.dispatchNonce !== permit.nonce || current.state !== "result_ready" || current.resultDigest !== digest) throw new StateConflict("the model result is no longer current");
   await guard(tx, current);
   const path = usagePath(address.accountId, evidence.evidenceDigest);
   const existing = await tx.get<InterpretationUsageEvidence>(path);
   if (existing !== null && operationInputDigest(existing as unknown as Json) !== operationInputDigest(evidence as unknown as Json)) throw new StateConflict("usage evidence conflict");
   if (existing === null) tx.create(path, evidence as unknown as Json);
  });
  let answer: unknown;
  try { answer = outcome.answer === null ? undefined : JSON.parse(outcome.answer); } catch { answer = undefined; }
  let invalid: StudioModelCallRefused | null = null;
  if (answer === undefined) invalid = new StudioModelCallRefused("invalid_answer", operation.id, "the answer did not match the requested schema", { kind: "parse" });
  else if (!validate(answer)) {
   const first = validate.errors?.[0];
   const keyword = first && /^[A-Za-z][A-Za-z0-9_$]{0,63}$/.test(first.keyword) ? first.keyword : "schema";
   const schemaPath = first && /^#[A-Za-z0-9_~./%-]{0,240}$/.test(first.schemaPath) ? first.schemaPath : "#";
   invalid = new StudioModelCallRefused("invalid_answer", operation.id, "the answer did not match the requested schema", { kind: "schema", keyword, schemaPath });
  }
  let judged: StudioJudgedReadVerdicts | undefined;
  if (invalid === null && options.judgedRead !== undefined) {
   try {
    judged = options.judgedRead(answer as Json, { operationId: operation.id, provider: prepared.chosen.provider, model: prepared.chosen.model });
    if (instrumentMatch !== null) {
     const record: StudioJudgedReadRecord = { format: "studio-judged-read-v1", accountId: address.accountId, productionId: address.productionId,
      actionId, operationId: operation.id, slotId: studioShotAcceptedWorkIdentity(instrumentMatch.slot), logicalStepId: options.logicalStepId,
      dispatchNonce: permit.nonce, resultDigest: digest, ...judged };
     const view: ProviderOperation = { ...operation, state: "settled", dispatchConsumed: true, dispatchNonce: permit.nonce, resultDigest: digest,
      actualMicros: null, costEvidenceDigest: evidence.evidenceDigest,
      accounting: { schema: 1, basis: "metered_list_price", provisionalMicros: evidence.ledgerMicros } };
     if (studioJudgedReadMatches(record, address, view, instrumentMatch.slot) === null) throw new Error("invalid judged read");
     pendingJudged = { record, micros: evidence.ledgerMicros, evidenceDigest: evidence.evidenceDigest };
    }
   } catch {
    judged = undefined;
    invalid = new StudioModelCallRefused("invalid_answer", operation.id, "the read did not give a complete answer");
   }
  }
  await operations.recordResultAndAccount(permit, digest, evidence.evidenceDigest, { guard });
  if (invalid !== null) throw invalid;
  return { answer: answer as Json, ...(judged === undefined ? {} : { judged }), operationId: operation.id, provider: prepared.chosen.provider, model: prepared.chosen.model, settledMicros: evidence.ledgerMicros, provisional: true };
 } finally {
  const cleanup = await Promise.allSettled(uploaded.map(async (file) => {
   await file.options.authorize();
   return withHostedExecution(() => port.delete(file.name, file.options));
  }));
  const failed = cleanup.filter((item) => item.status === "rejected");
  if (failed.length > 0) reportCleanup("studio_model_file_cleanup_failed", failed.length, cleanupOperationId);
 }
}
