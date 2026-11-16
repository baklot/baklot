import { createHash } from "node:crypto";
import Ajv2020 from "ajv/dist/2020";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { selectProvider, type SelectionInput, type SelectionQuote, type UnitRequirements } from "../../../../core/src/provider-selection.ts";
import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { withHostedExecution, withHostedSpendAuthority } from "../../../../core/src/spend-authority.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { currentHostedOperationId, hostedOperationPath, operationInputDigest, operationTransportDigest, OperationRepository, prepareActionOperationMembership, type OperationAuthority, type OperationTransport, type ProviderOperation } from "../operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { admitStudioRequest, capIn, loadStudioAdmissionFacts, selectionDraftOver, storedRoutingOf, studioReadmissionRemaining, StudioAdmissionHeld, StudioCatalogChanged, type StudioReadmissionBound, type StudioSelectionPlan, type StudioStateFence } from "./admission.ts";
import { studioArtifactFence } from "./artifact-store.ts";
import { assertStudioLease, type StudioAddress } from "./controller-core.ts";
import { studioReviewHeadPath, type StudioInputRef, type StudioPreparedTransport } from "./contract.ts";
import type { StudioGenerationClaim } from "./generation.ts";
import { interpretationQuote, quoteRefusal, rateGeminiInterpretationReceipt, rateOpenAIInterpretationReceipt, type InterpretationFacts, type InterpretationMediaKind, type InterpretationUsageEvidence } from "./interpretation-pricing.ts";
import { STUDIO_CHECKS_PRODUCTION_ID, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import type { StudioReviewHead } from "./review.ts";

export type StudioModelPart =
 | { readonly kind: "text"; readonly text: string }
 | { readonly kind: "image" | "video" | "audio"; readonly input: StudioInputRef };

export interface StudioModelCallRequest {
 readonly operationClass: OperationClass;
 readonly stationId: CreativeStation | null;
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
 count(call: StudioPreparedTransport, options: { readonly resolveCredential: () => Promise<string | null>; readonly authorize: () => Promise<void> }): Promise<{ readonly ok: true; readonly inputTokens: number; readonly evidenceDigest: string } | { readonly ok: false; readonly status: number | null }>;
 send(call: StudioPreparedTransport, options: { readonly apiKey: string }): Promise<{ readonly ok: true; readonly providerResponseId: string | null; readonly answer: string | null; readonly receipt: Uint8Array; readonly model: string } | { readonly ok: false; readonly status: number }>;
 upload(bytes: Uint8Array, mediaType: string, options: { readonly apiKey: string; readonly authorize: () => Promise<void> }): Promise<{ readonly name: string; readonly uri: string }>;
 delete(name: string, apiKey: string): Promise<void>;
}

export interface StudioModelCallOptions {
 /** A unique logical step for this paid attempt. A caller's retry must use a new step. */
 readonly logicalStepId: string;
 readonly expectedOrdinal?: number;
 readonly keys: (accountId: string, provider: string, credentialRevision: number) => Promise<string | null>;
 /** Resolves only content this address and action may use, including granted shared-library media. */
 readonly readInput: (address: StudioAddress, claim: StudioGenerationClaim, input: StudioInputRef) => Promise<Uint8Array>;
 readonly commercial?: boolean;
 readonly catalog?: () => ProviderCatalog;
 readonly clock?: () => number;
 readonly maxClockSkewMs?: number;
}

export class StudioModelCallRefused extends Error {
 constructor(readonly code: "submission_unknown" | "invalid_answer" | "cost_unknown", readonly operationId: string, message: string) {
  super(message);
  this.name = "StudioModelCallRefused";
 }
}

const usagePath = (accountId: string, digest: string): string => `hostedAccounts/${hostedAccountKey(accountId)}/interpretationUsage/${digest.replace(/^sha256:/, "")}`;
const modelKey = (model: ModelRef): string => `${model.provider}\u0000${model.model}`;
const messageOf = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function fenceOf(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioStateFence> {
 const artifacts = await studioArtifactFence(reader, address);
 const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(address.accountId, address.productionId));
 return { artifacts, reviewSequence: head?.sequence ?? null };
}

function readerDetail(parts: readonly StudioModelPart[]): string {
 const kind = parts.some((part) => part.kind === "video") ? "video" : parts.some((part) => part.kind === "audio") ? "sound" : "pictures";
 return `no model on your keys can read ${kind}`;
}

/** One call on the account's key, admitted and settled by the operation repository. */
export async function callStudioModel(db: StateDatabase, address: StudioAddress, claim: StudioGenerationClaim, request: StudioModelCallRequest, port: StudioModelPort, options: StudioModelCallOptions): Promise<StudioModelCallResult> {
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
 if (!Number.isSafeInteger(request.maxOutputTokens) || request.maxOutputTokens < 1 || request.maxOutputTokens > 8192) throw new StateConflict("the output cap must be from 1 to 8192");
 if (typeof request.instructions !== "string" || !request.instructions || !Array.isArray(request.parts) || request.parts.length === 0) throw new StateConflict("the model request is incomplete");
 if (!request.stationId ? request.stationId !== null : !creativeStationSchema.safeParse(request.stationId).success) throw new StateConflict("invalid stage");
 if (!definition.routedByPrice && request.pin === null) throw new StateConflict("this class requires a model pin");
 if (!options.logicalStepId || Buffer.byteLength(options.logicalStepId) > 500) throw new StateConflict("invalid logical step");
 if (!isRecord(request.schema)) throw new StateConflict("the answer schema must be an object");
 if (request.schema["$async"] === true) throw new StateConflict("asynchronous answer schemas are not supported");
 let validate: (answer: unknown) => boolean;
 try { validate = new Ajv2020({ strict: false, allErrors: false }).compile(request.schema); }
 catch { throw new StateConflict("the answer schema is invalid"); }
 const authorize = async () => {
  assertStudioLease(await db.get<Action>(hostedActionPath(address.accountId, actionId)), claim.lease, address.productionId, clock(), skew);
  const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (!production || production.status !== "active" || production.revision !== claim.expectedRevision) throw new StateConflict("production revision or status conflict");
 };
 await authorize();
 const previousId = await currentHostedOperationId(db, address.accountId, address.productionId, options.logicalStepId);
 const previous = await db.get<ProviderOperation>(hostedOperationPath(address.accountId, previousId));
 if (previous !== null && previous.parentActionId === actionId && previous.state !== "not_submitted") throw new StateConflict("this model step already has an operation and is not sent again");
 let readmissionBound: StudioReadmissionBound | undefined;
 let expectedOrdinal = options.expectedOrdinal ?? 0;
 if (previous !== null && previous.parentActionId === actionId && previous.state === "not_submitted") {
  if (previous.inputBindingDigest !== operationInputDigest({ provider: previous.provider, model: previous.model, request } as unknown as Json)) throw new StateConflict("the model step request changed after its first admission");
  const membership = await prepareActionOperationMembership(db, address.accountId, address.productionId, actionId);
  const firstId = membership.operationIds[0];
  const first = firstId === undefined ? null : await db.get<ProviderOperation>(hostedOperationPath(address.accountId, firstId));
  if (!first || !membership.operationIds.includes(previous.id)) throw new StateConflict("original request ceiling unavailable");
  readmissionBound = { ceilingMicros: first.maximumMicros, operationIds: membership.operationIds };
  expectedOrdinal = options.expectedOrdinal ?? (previous.admissionOrdinal ?? 0) + 1;
 }
 const media = request.parts.filter((part): part is Extract<StudioModelPart, { input: StudioInputRef }> => part.kind !== "text");
 for (const part of request.parts) {
  if (part.kind === "text" && (typeof part.text !== "string" || part.text.length === 0)) throw new StateConflict("an empty text part is not allowed");
  if (part.kind !== "text" && (!part.input || !Number.isSafeInteger(part.input.revision) || part.input.revision < 1 || !/^sha256:[a-f0-9]{64}$/.test(part.input.digest) || !part.input.mediaType.startsWith(`${part.kind}/`))) throw new StateConflict("invalid media input");
 }
 const modalities: InterpretationMediaKind[] = [...new Set(media.flatMap((part) => part.kind === "video" ? ["video", "image", "audio"] as InterpretationMediaKind[] : [part.kind]))];
 const required = [...new Set(media.map((part) => part.kind === "image" ? "readsImages" as const : part.kind === "video" ? "readsVideo" as const : "readsAudio" as const))];
 const fence = await fenceOf(db, address);
 const facts = await loadStudioAdmissionFacts(db, address, request.operationClass, clock, catalog(), request.stationId);
 const requirements: UnitRequirements = { generatorProhibited: false, capabilities: required, limits: {}, commercialUse: options.commercial !== false };
 let plan: StudioSelectionPlan;
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID || address.productionId === STUDIO_CHECKS_PRODUCTION_ID) {
  if (facts.cap.kind === "unset") throw new StudioAdmissionHeld("spend_refused", `no operation cap is set for ${request.operationClass}`);
  const entries = facts.catalog.forClass(request.operationClass);
  const candidates = entries.map(({ provider, model }) => ({ provider, model }));
  const rule: SelectionInput["rule"] = { mode: request.pin === null ? "cheapest_eligible" : "pinned", permitted: candidates, fallback: false, estimates: false, ...(request.pin === null ? {} : { pin: request.pin }) };
  plan = { status: "ready", draft: { quoteCandidates: candidates, input: { accountId: address.accountId, candidates, rule, requirements: { ...requirements, capabilities: [...new Set([...definition.requiredCapabilities, ...required])] }, catalog: { kind: "consulted", revision: facts.catalog.revision, entries, nowDate: facts.nowDate }, credentials: [...facts.credentials].map(([provider, value]) => ({ provider, state: value.state === "active" || value.state === "revoked" || value.state === "failing" ? value.state : "missing" })), maxOperationMicroUsd: facts.cap.maxOperationMicroUsd, budgets: { kind: "consulted", account: facts.budgets.account, production: facts.budgets.production, ...(facts.budgets.station ? { station: facts.budgets.station } : {}) } } } };
 } else {
  const routing = await storedRoutingOf(db, address, `routing/class/${request.operationClass}`);
  plan = selectionDraftOver({ accountId: address.accountId, operationClass: request.operationClass, facts, requirements, routing: () => ({ classRecord: routing, shotRecord: null }) });
  if (plan.status === "ready" && request.pin !== null) plan = { ...plan, draft: { ...plan.draft, input: { ...plan.draft.input, rule: { ...plan.draft.input.rule, mode: "pinned", pin: request.pin, fallback: false } } } };
 }
 if (plan.status === "held") throw new StudioAdmissionHeld(plan.reason, plan.detail);
 const selectionPin = plan.draft.input.rule.mode === "pinned" ? plan.draft.input.rule.pin : undefined;
 if (selectionPin !== undefined && !("identity" in selectionPin)) {
  plan = { ...plan, draft: { ...plan.draft, input: { ...plan.draft.input, candidates: plan.draft.input.candidates.filter((candidate) => candidate.provider === selectionPin.provider && candidate.model === selectionPin.model) } } };
 }
 const preliminary = selectProvider({ ...plan.draft.input, quotes: [] });
 if (preliminary.status === "refused") throw new StateConflict(preliminary.detail);
 const eligible = preliminary.considered.filter((row) => row.excluded?.step === 7 && row.excluded.code === "no_quote").filter((model) => {
  const modelFacts = port.factsOf(model.provider, model.model);
  return modelFacts !== null && quoteRefusal(modelFacts, facts.nowDate, { outputCap: request.maxOutputTokens, modalities }) === null;
 });
 if (eligible.length === 0 && media.length > 0) throw new StudioAdmissionHeld("route_unavailable", readerDetail(request.parts));
 const currentFence = await fenceOf(db, address);
 if (currentFence.artifacts !== fence.artifacts || currentFence.reviewSequence !== fence.reviewSequence) throw new StateConflict("studio artifacts or reviews moved during admission");
 const uploaded: { readonly name: string; readonly key: string }[] = [];
 let failure: unknown;
 try {
  const bytes = new Map<StudioInputRef, Uint8Array>();
  if (eligible.length > 0) for (const part of media) {
   if (bytes.has(part.input)) continue;
   const value = await options.readInput(address, claim, part.input);
   if (!(value instanceof Uint8Array) || value.byteLength === 0 || `sha256:${createHash("sha256").update(value).digest("hex")}` !== part.input.digest) throw new StateConflict("the model input is missing or does not match its digest");
   bytes.set(part.input, value);
  }
  const providerParts = new Map<string, readonly StudioModelWirePart[]>();
  for (const provider of [...new Set(eligible.map((item) => item.provider))]) {
   const credential = facts.credentials.get(provider);
   if (!credential) continue;
   const key = await options.keys(address.accountId, provider, credential.revision);
   if (!key) continue;
   const current = async () => {
    await authorize();
    const record = await db.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`);
    if (!record || record.schema !== 1 || record.state !== "active" || record.revision !== credential.revision) throw new StateConflict("provider credential unavailable or changed");
   };
   const converted: StudioModelWirePart[] = [];
   for (const part of request.parts) {
    if (part.kind === "text") { converted.push(part); continue; }
    const data = bytes.get(part.input);
    if (!data) throw new StateConflict("the model input is unavailable");
    if (part.kind === "image") { converted.push({ kind: "image", mediaType: part.input.mediaType, base64: Buffer.from(data).toString("base64") }); continue; }
    if (provider !== "gemini") throw new StateConflict("this provider cannot read video or audio");
    const file = await withHostedExecution(() => port.upload(data, part.input.mediaType, { apiKey: key, authorize: current }));
    uploaded.push({ name: file.name, key });
    converted.push({ kind: part.kind, mediaType: part.input.mediaType, fileUri: file.uri });
   }
   providerParts.set(provider, converted);
  }
  const pricedFacts = new Map<string, InterpretationFacts>();
  const prepared = await admitStudioRequest({
   db, address, actionId, operationClass: request.operationClass, payload: { logicalStepId: options.logicalStepId }, facts, plan, fence,
   logicalStepId: options.logicalStepId, expectedOrdinal, readmissionBound, clock, lease: claim.lease, maxClockSkewMs: skew,
   requestFor: (model) => ({ provider: model.provider, model: model.model, request }),
   prepare: async (candidate) => {
    const model = { provider: candidate.provider, model: candidate.model };
    const modelFacts = port.factsOf(model.provider, model.model);
    const parts = providerParts.get(model.provider);
    if (!modelFacts || !parts || quoteRefusal(modelFacts, facts.nowDate, { outputCap: request.maxOutputTokens, modalities }) !== null) throw new StateConflict("no sourced rate for the requested model input");
    pricedFacts.set(modelKey(model), modelFacts);
    return port.prepare(model, request.operationClass, { instructions: request.instructions, parts, schema: request.schema, maxOutputTokens: request.maxOutputTokens });
   },
   quote: async ({ candidate, prepared: call }) => {
    const modelFacts = pricedFacts.get(modelKey(candidate));
    const credential = facts.credentials.get(candidate.provider);
    if (!modelFacts || !credential) return null;
    const check = async () => {
     await authorize();
     const current = await db.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, candidate.provider)}`);
     if (!current || current.schema !== 1 || current.state !== "active" || current.revision !== credential.revision) throw new StateConflict("provider credential unavailable or changed");
    };
    const count = await withHostedExecution(() => port.count(call, { resolveCredential: () => options.keys(address.accountId, candidate.provider, credential.revision), authorize: check }));
    if (!count.ok) return null;
    const maximum = interpretationQuote(modelFacts, { countedInput: count.inputTokens, today: facts.nowDate, outputCap: request.maxOutputTokens, modalities });
    if (maximum === null || maximum < 1) return null;
    return { ...candidate, ref: `quote:${operationInputDigest({ evidence: count.evidenceDigest, maximum, model: modelKey(candidate) })}`, accountId: address.accountId, maximumMicroUsd: maximum, source: "provider_facts", current: true } satisfies SelectionQuote;
   },
  });
  const priced = pricedFacts.get(modelKey(prepared.chosen));
  if (!priced) throw new StateConflict("the selected model has no source facts");
  const route = studioRouteFor(prepared.chosen.provider, request.operationClass);
  if (!route || route.endpointId !== prepared.transport.endpointId) throw new StateConflict("the selected model has no route");
  const verify = async (tx: StateTransaction): Promise<void> => {
   const credential = await tx.get<{ schema: number; state: string; revision: number }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, prepared.chosen.provider)}`);
   if (!credential || credential.schema !== 1 || credential.state !== "active" || credential.revision !== prepared.quote.credentialRevision) throw new StateConflict("provider credential unavailable or changed");
   const cap = await capIn(tx, address.accountId, request.operationClass);
   if (cap.kind !== "set" || cap.maxOperationMicroUsd < prepared.quote.maximumMicros) throw new StateConflict("operation cap unavailable or changed");
   if (catalog().revision !== facts.catalog.revision) throw new StudioCatalogChanged();
   if (prepared.quote.readmissionBound && await studioReadmissionRemaining(tx, address, actionId, prepared.quote.readmissionBound) < prepared.quote.maximumMicros) throw new StateConflict("the original request ceiling is exceeded");
   const current = await fenceOf(tx, address);
   if (current.artifacts !== fence.artifacts || current.reviewSequence !== fence.reviewSequence) throw new StateConflict("studio artifacts or reviews moved after admission");
  };
  const authority: OperationAuthority = {
   quote: async (tx, context) => {
    await verify(tx);
    if (context.logicalStepId !== options.logicalStepId || context.inputBindingDigest !== prepared.requestDigest) throw new StateConflict("model admission binding changed");
    return prepared.quote;
   },
   dispatch: async (tx, context) => {
    await verify(tx);
    const op = context.operation;
    if (op.operationClass !== request.operationClass || op.requestDigest !== prepared.requestDigest || op.transportDigest !== prepared.transportDigest || op.quoteDigest !== prepared.quote.quoteDigest) throw new StateConflict("model dispatch binding changed");
   },
   cost: async (tx, operation, digest, kind) => {
    if (kind !== "result") throw new StateConflict("model non-submission is not proven");
    const evidence = await tx.get<InterpretationUsageEvidence>(usagePath(address.accountId, digest));
    if (!evidence || evidence.rawReceiptDigest !== operation.resultDigest || evidence.model !== operation.model || evidence.evidenceDigest !== digest) throw new StateConflict("usage evidence does not settle this operation");
    return { basis: "metered_list_price", micros: evidence.ledgerMicros, evidenceDigest: digest };
   },
  };
  const operations = new OperationRepository(db, address.accountId, { maxClockSkewMs: skew, clock, authority });
  const begun = await operations.beginOperation({ productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, logicalStepId: options.logicalStepId, inputBindingDigest: prepared.requestDigest });
  if (begun.disposition !== "send") throw new StateConflict(`the model step already holds an operation in state ${begun.operation.state}`);
  const operation = begun.operation;
  if (operation.transportDigest !== prepared.transportDigest) throw new StateConflict("the model step is already reserved under another transport");
  const key = await options.keys(address.accountId, operation.provider, operation.credentialRevision);
  if (!key) {
   await operations.cancelReservedOperation(operation.id);
   throw new StudioAdmissionHeld("credential_unavailable", `no saved key for ${operation.provider}`);
  }
  let permit;
  try {
   permit = await operations.authorizeDispatch({ operationId: operation.id, productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease });
   await operations.consumeDispatch({ permit, productionId: address.productionId, expectedRevision: claim.expectedRevision, lease: claim.lease, transport: prepared.transport });
  } catch (error) {
   const current = await operations.getOperation(operation.id);
   if (current?.state === "reserved" || (current?.state === "dispatching" && current.dispatchConsumed === false && permit?.nonce === current.dispatchNonce)) await operations.cancelReservedOperation(operation.id, { unconsumedDispatch: true, ...(error instanceof StudioCatalogChanged ? { reason: "catalog_changed" as const } : {}) });
   throw error;
  }
  let outcome: Awaited<ReturnType<StudioModelPort["send"]>>;
  try {
   outcome = await withHostedExecution(() => withHostedSpendAuthority(async (observed: OperationTransport) => {
    if (operationTransportDigest(observed) !== prepared.transportDigest) throw new StateConflict("the submitted request differs from the permitted transport");
    await authorize();
   }, () => port.send({ operationClass: request.operationClass, transport: prepared.transport, handle: prepared.handle }, { apiKey: key })));
   if (outcome.ok && (outcome.model !== prepared.chosen.model || (prepared.chosen.provider === "gemini" && (() => { try { const root: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(outcome.receipt)); return isRecord(root) && typeof root["modelVersion"] === "string" && root["modelVersion"] !== prepared.chosen.model; } catch { return true; } })()))) throw new Error("provider model mismatch");
  } catch (error) {
   await operations.markUnknown(permit);
   throw new StudioModelCallRefused("submission_unknown", operation.id, `the result was not recorded and the request will not be sent again (${messageOf(error)})`);
  }
  if (!outcome.ok) {
   await operations.markUnknown(permit);
   throw new StudioModelCallRefused("submission_unknown", operation.id, `the provider answered HTTP ${outcome.status}; its cost is unknown`);
  }
  const digest = `sha256:${createHash("sha256").update(outcome.receipt).digest("hex")}`;
  const jobId = outcome.providerResponseId ?? `receipt-${digest.slice(7, 39)}`;
  await operations.recordAcknowledgement(permit, jobId, operationInputDigest({ providerJobId: jobId, transportDigest: prepared.transportDigest }));
  await operations.recordResultPendingCost(permit, digest);
  const evidence = priced.provider === "openai"
   ? rateOpenAIInterpretationReceipt(outcome.receipt, priced, { model: prepared.chosen.model, responseId: outcome.providerResponseId ?? "" })
   : rateGeminiInterpretationReceipt(outcome.receipt, priced, { model: prepared.chosen.model, ...(outcome.providerResponseId === null ? {} : { responseId: outcome.providerResponseId }), modalities });
  if (!evidence) throw new StudioModelCallRefused("cost_unknown", operation.id, "the usage receipt cannot be rated; the reservation remains in place");
  await db.transaction(async (tx) => {
   const path = usagePath(address.accountId, evidence.evidenceDigest);
   const existing = await tx.get<InterpretationUsageEvidence>(path);
   if (existing !== null && operationInputDigest(existing as unknown as Json) !== operationInputDigest(evidence as unknown as Json)) throw new StateConflict("usage evidence conflict");
   if (existing === null) tx.create(path, evidence as unknown as Json);
  });
  await operations.recordResultAndAccount(permit, digest, evidence.evidenceDigest);
  let answer: unknown;
  try { answer = outcome.answer === null ? undefined : JSON.parse(outcome.answer); } catch { answer = undefined; }
  if (answer === undefined || !validate(answer)) throw new StudioModelCallRefused("invalid_answer", operation.id, "the answer did not match the requested schema");
  return { answer: answer as Json, operationId: operation.id, provider: prepared.chosen.provider, model: prepared.chosen.model, settledMicros: evidence.ledgerMicros, provisional: true };
 } catch (error) {
  failure = error;
  throw error;
 } finally {
  const cleanup = await Promise.allSettled(uploaded.map((file) => withHostedExecution(() => port.delete(file.name, file.key))));
  const failed = cleanup.filter((item): item is PromiseRejectedResult => item.status === "rejected");
  if (failed.length > 0) throw new AggregateError([...(failure === undefined ? [] : [failure]), ...failed.map((item) => item.reason)], "Gemini input files could not be deleted");
 }
}
