/**
 * Admission of studio generations (DISPATCH.md L28, L29, L36, L37). A still or a take is chosen by the existing
 * `selectProvider` over the routing rule and the catalog, priced by a bounded quote (an estimate is never admitted, L28), and
 * admitted through `OperationRepository.beginOperation` under the studio authority. Preparation reads everything outside the
 * transaction and captures the state fence (artifacts and review head) it read. The quote and the dispatch re-read the fence,
 * the credential revision, the cap, the rights it relies on and the admitted step inside their transactions, so a moved state
 * stops the spend (L18). A production holds its paid media work while a use it recorded cites a grant that no longer covers it (R7).
 */
import type { ProductionPlanShotV3, ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { StudioEscalationApplied } from "../../../../core/src/studio/escalation-applied.ts";
import type { ArtifactRef } from "../../../../core/src/studio/common.ts";
import { knownValue, type CatalogEntry, type ModelCapability } from "../../../../core/src/provider-catalog-entry.ts";
import { resolveRoutingRule, validateRoutingRecord, type RoutingRecordRevision } from "../../../../core/src/routing-record.ts";
import { operationCapFor, validateOperationClassSettings, type OperationCap, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { OPERATION_CLASSES, owningStation, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { selectProvider, type BudgetView, type CandidateResult, type CredentialState, type SelectionInput, type SelectionQuote, type UnitRequirements } from "../../../../core/src/provider-selection.ts";
import { BOUNDED_QUOTE_SOURCES, type ModelRef, type SpendHoldReason } from "../../../../core/src/provider-vocabulary.ts";
import { BudgetRepository, reservationPath, validateReservationBudgetKind, type Budget, type Reservation } from "../budget-state.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { currentHostedOperationId, hostedOperationId, hostedOperationPath, nextStudioAdmissionOrdinal, operationInputDigest, operationTransportDigest, prepareActionOperationMembership, type OperationAuthority, type OperationTransport, type ProviderOperation, type TrustedQuote, type VerifiedAccountingObservation } from "../operation-state.ts";
import { loadProviderCatalog, unitPrice, type ProviderCatalog } from "../provider-catalog.ts";
import { ledgerAmounts, type OperationLedgerLayer } from "../operation-ledger.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { studioShotAttempts } from "./attempts.ts";
import { graphStateOf, type StudioEvaluation } from "./evaluation.ts";
import { studioApprovedShotStudy, studioArtifactInputDigest } from "./graph.ts";
import { studioPictureDesign, studioPictureDesignPrompt } from "./shot-design-render.ts";
import { coverageKey, studioActCoverage, studioActPaths, studioActUseOf } from "./production-authority.ts";
import { studioRetryBlock } from "./retry-prerequisites.ts";
import { StudioControllerRefused, studioProduction, type StudioAddress } from "./controller-core.ts";
import { shotUnit, studioArtifactPointerPath, studioGenerationInputDigest, studioReviewHeadPath, type StudioAdmissionHoldReason, type StudioBindingState, type StudioGenerateActionPayload, type StudioGenerationRequest, type StudioMediaTransport, type StudioPreparedTransport, type StudioPricing, type StudioQuoteSource, type StudioRunValue, type StudioStartFrame } from "./contract.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "./kind.ts";
import { readStudioArtifact, studioArtifactFence } from "./artifact-store.ts";
import { authorizeStudioQuoteRead, studioQuoteDigest, verifyStudioQuoteInTransaction, type StudioQuoteBinding, type StudioQuoteSourceKind, type StudioQuotedSettlementRate } from "./quotes.ts";
import { probeCredentialState, readProviderProbe } from "./probe-record.ts";
import type { StudioReviewHead } from "./review-records.ts";
import type { StudioReviewState } from "./review.ts";
import { studioClassHold } from "./class-holds.ts";
import { studioRequestShape, type StudioRequestShapeResult } from "./request-shape.ts";
import { isStudioChecks, isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { STUDIO_CONFIRMED_PRICE_REQUIRED, StudioCallBudgetExceeded, studioCallBudgetRoom, studioSpendNeedsConfirmedPrice } from "./call-budget.ts";
import { readStudioAssetRightsHold, readStudioRightsHold, readStudioSpeakerRightsHold, studioClassExercisesRights, type StudioSpeakerVoiceUse } from "./production-rights.ts";
import { readStudioAssetGenerationRequest } from "./asset-generation-request.ts";
import { readStudioCommission } from "./commission-store.ts";
import { StudioRightsHeld, studioRightsHoldDetail } from "./rights-ledger.ts";

/** The studio state an admission reads: the binding state with its qualified table, the run and the reviews. */
export interface StudioAdmissionContext {
 readonly state: StudioBindingState;
 readonly run: StudioRunValue;
 readonly review: StudioReviewState;
 readonly evaluation?: StudioEvaluation | null;
 readonly applied?: readonly StudioEscalationApplied[];
}

/** A selection that spends nothing: the cap, the route, the credential, the quote, the budget or a right held it. */
export class StudioAdmissionHeld extends Error {
 constructor(
  readonly reason: StudioAdmissionHoldReason,
  readonly detail: string,
 ) {
  super(`admission held (${reason}): ${detail}`);
  this.name = "StudioAdmissionHeld";
 }
}

/** A quote must be rebuilt when the catalog that priced it is no longer current. */
export class StudioCatalogChanged extends StateConflict {
 constructor() { super("provider catalog changed after the admission"); this.name = "StudioCatalogChanged"; }
}

/** The state a preparation read (L18): the artifact fence and the review head's sequence, null while no review head exists. */
export interface StudioStateFence {
 readonly artifacts: string;
 readonly reviewSequence: number | null;
}

/** A re-admission keeps the original request ceiling and its previously admitted operations. */
export interface StudioReadmissionBound {
 readonly ceilingMicros: number;
 readonly operationIds: readonly string[];
}

/** Reads every prior liability using the same accounting amounts as the budgets. */
export async function studioReadmissionRemaining(reader: Pick<StateTransaction, "get">, address: StudioAddress, actionId: string, bound: StudioReadmissionBound): Promise<number> {
 if (!Number.isSafeInteger(bound.ceilingMicros) || bound.ceilingMicros < 0 || new Set(bound.operationIds).size !== bound.operationIds.length) throw new StateConflict("invalid request ceiling");
 let spent = 0;
 for (const id of bound.operationIds) {
  const operation = await reader.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
  const reservation = await reader.get<Reservation>(reservationPath(address.accountId, id));
  if (!operation || !reservation || operation.id !== id || operation.productionId !== address.productionId || operation.parentActionId !== actionId || reservation.actionId !== id || reservation.productionId !== address.productionId || reservation.maximumMicros !== operation.maximumMicros) throw new StateConflict("request accounting unavailable");
  validateReservationBudgetKind(reservation);
  if (operation.state !== "settled" && operation.state !== "not_submitted") throw new StateConflict("an earlier request may have been submitted");
  const amounts = ledgerAmounts(reservation);
  if (amounts.reservedMicros !== 0 || (operation.state === "not_submitted" && amounts.spentMicros !== 0)) throw new StateConflict("request accounting unavailable");
  spent += amounts.spentMicros;
  if (!Number.isSafeInteger(spent)) throw new StateConflict("request accounting overflow");
 }
 return Math.max(0, bound.ceilingMicros - spent);
}

/**
 * What is left of the ceiling a person's passkey allowed for the new tries of one shot and context after a model was pinned. Every
 * operation admitted for those tries counts what it holds and what it spent, so a request still in flight costs the ceiling its
 * reservation, and one that was never sent costs it nothing.
 */
export async function studioSignedCeilingRemaining(reader: Pick<StateTransaction, "get">, address: StudioAddress, bound: { readonly ceilingMicros: number; readonly operationIds: readonly string[] }): Promise<number> {
 if (!Number.isSafeInteger(bound.ceilingMicros) || bound.ceilingMicros < 1 || new Set(bound.operationIds).size !== bound.operationIds.length) throw new StateConflict("invalid signed ceiling");
 let held = 0;
 for (const id of bound.operationIds) {
  const reservation = await reader.get<Reservation>(reservationPath(address.accountId, id));
  if (!reservation || reservation.productionId !== address.productionId) throw new StateConflict("request accounting unavailable");
  validateReservationBudgetKind(reservation);
  const amounts = ledgerAmounts(reservation);
  held += amounts.reservedMicros + amounts.spentMicros;
  if (!Number.isSafeInteger(held)) throw new StateConflict("request accounting overflow");
 }
 return Math.max(0, bound.ceilingMicros - held);
}

/** The studio fields a quote carries beyond the outbox's (L42, L44): its endpoint, its source and the record that bounds it, the catalog it ran under, and its transport. */
export interface StudioOperationExtras {
 readonly operationClass: OperationClass;
 readonly endpointId: string;
 readonly quoteSource: StudioQuoteSourceKind;
 readonly quoteRef: string;
 /** Interpretation only (IN3): how many candidate models were quoted for the request this operation priced. Absent on generation. */
 readonly quotedCandidates?: number;
 readonly catalogRevision: string;
 readonly transportDigest: string;
 readonly studioFence: StudioStateFence;
 /** Absent on operations admitted before layer attribution. */
 readonly scope?: OperationLedgerLayer | null;
 readonly settlementRate?: StudioQuotedSettlementRate;
 readonly readmissionBound?: StudioReadmissionBound;
}

/** A bounded quote and the state fence it was prepared against. beginOperation spreads its fields onto the operation, so the reservation keeps them. */
export type StudioTrustedQuote = TrustedQuote & StudioOperationExtras;

export interface StudioAdmissionFacts {
 readonly accountId: string;
 readonly productionId: string;
 readonly operationClass: OperationClass;
 /** The class's owning station, whose budget the reservation also draws on. */
 readonly stationId: string | null;
 readonly catalog: ProviderCatalog;
 readonly nowDate: string;
 readonly cap: OperationCap;
 /** Credential metadata for each provider of the class that holds a valid record. A provider without one is absent. */
 readonly credentials: ReadonlyMap<string, { readonly revision: number; readonly state: string }>;
 readonly budgets: { readonly production: BudgetView; readonly station?: BudgetView };
 /** Whether the production has a budget row. The Checks address reads its row; an unset Checks budget is refused as unset, not as spent. */
 readonly productionBudgetSet?: boolean;
}

function budgetView(budget: Budget | null): BudgetView {
 if (budget === null) return { availableMicroUsd: 0, breached: false };
 return { availableMicroUsd: Math.max(0, budget.limitMicros - budget.spentMicros - budget.reservedMicros), breached: budget.breached };
}

function credentialStateOf(state: string): CredentialState["state"] {
 if (state === "active" || state === "revoked" || state === "failing") return state;
 return "missing";
}

/** The cap of one class as it stands in the settings document. A stored document that does not validate is refused. */
export async function capIn(reader: Pick<StateTransaction, "get">, accountId: string, operationClass: OperationClass): Promise<OperationCap> {
 const stored = await reader.get<OperationClassSettings>(operationClassSettingsPath(accountId));
 if (stored === null) return operationCapFor(null, operationClass);
 const checked = validateOperationClassSettings(stored);
 if (!checked.valid) throw new StateConflict("operation class settings are invalid");
 return operationCapFor(checked.settings, operationClass);
}

/**
 * The facts an admission reads from storage: the production (which must be studio-v1), the class's cap, the credential
 * metadata of its providers with the state the latest probe implies (L53), and the production and owning-station
 * budgets. The catalog is the one given, or the process catalog, and the date is the clock's.
 */
export async function loadStudioAdmissionFacts(db: StateDatabase, address: StudioAddress, operationClass: OperationClass, clock: () => number = Date.now, catalog: ProviderCatalog = loadProviderCatalog(), requestingStation?: string | null): Promise<StudioAdmissionFacts> {
 const production = await db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
 const library = isStudioLibrary(production);
 const checks = isStudioChecks(production);
 if (library || checks) {
  if (requestingStation !== null) throw new StateConflict("a shared address requires no station");
  if (library && !OPERATION_CLASSES[operationClass].sharedLibrary) throw new StateConflict("operation is not permitted at the shared library");
  if (checks && operationClass !== "gate-instrument") throw new StateConflict("operation is not permitted at the checks address");
 } else {
  await studioProduction(db, address);
  if (requestingStation === null) throw new StateConflict("a production operation requires a station");
 }
 const providers = [...new Set(catalog.forClass(operationClass).map((entry) => entry.provider))].sort();
 const credentials = new Map<string, { readonly revision: number; readonly state: string }>();
 for (const provider of providers) {
  const record = await db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`);
  if (record !== null && record.schema === 1 && Number.isSafeInteger(record.revision) && record.revision >= 1) {
   const probe = probeCredentialState(await readProviderProbe(db, address.accountId, provider), record.revision);
   // A failing probe at the current revision marks an active credential failing. Any other probe leaves the stored state.
   credentials.set(provider, { revision: record.revision, state: probe === "failing" && record.state === "active" ? "failing" : record.state });
  }
 }
 const budgets = new BudgetRepository(db, address.accountId);
 const medium = library || checks ? undefined : (await readStudioCommission(db, address))?.medium;
 const stationId = library || checks ? null : owningStation(operationClass, requestingStation ?? undefined, medium);
const productionBudget = library ? null : await budgets.getProductionBudget(address.productionId);
 const stationBudget = stationId === null ? null : await budgets.getStationBudget(address.productionId, stationId);
 return {
  accountId: address.accountId,
  productionId: address.productionId,
  operationClass,
  stationId,
  catalog,
  nowDate: new Date(clock()).toISOString().slice(0, 10),
  cap: await capIn(db, address.accountId, operationClass),
  credentials,
  productionBudgetSet: productionBudget !== null,
  budgets: {
   production: budgetView(productionBudget),
   ...(stationBudget === null ? {} : { station: budgetView(stationBudget) }),
  },
 };
}

function planOf(state: StudioBindingState): ProductionPlanV3 {
 if (!state.plan.ok) throw new StudioControllerRefused("the production plan does not compile", state.plan.failures.map((failure) => `${failure.field}: ${failure.reason}`));
 return state.plan.plan;
}

function shotOf(plan: ProductionPlanV3, shotId: string): ProductionPlanShotV3 {
 const shot = plan.shots.find((item) => item.id === shotId);
 if (shot === undefined) throw new StudioControllerRefused(`the plan has no shot ${shotId}`, []);
 return shot;
}

/** A routing record stored at its artifact. Absent is null; a record that does not validate is refused. */
function routingOf(state: StudioBindingState, artifactId: string): RoutingRecordRevision | null {
 const snapshot = state.artifacts.get(artifactId);
 if (snapshot === undefined) return null;
 if (snapshot.type !== "routing") throw new StudioControllerRefused(`${artifactId} is not a routing record`, []);
 const checked = validateRoutingRecord(snapshot.content);
 if (!checked.valid) throw new StudioControllerRefused(`${artifactId} is not a valid routing record`, checked.failures.map((failure) => `${failure.field}: ${failure.reason}`));
 return { record: checked.record, revision: snapshot.revision, digest: snapshot.digest };
}

/** The class routing record stored in the production at `artifactId`, read from storage. Absent is null; an invalid record is refused. */
export async function storedRoutingOf(db: StateDatabase, address: StudioAddress, artifactId: string): Promise<RoutingRecordRevision | null> {
 const read = await readStudioArtifact(db, { accountId: address.accountId, productionId: address.productionId, artifactId });
 if (read === null || read.content === null) return null;
 if (read.revision.type !== "routing") throw new StudioControllerRefused(`${artifactId} is not a routing record`, []);
 const checked = validateRoutingRecord(read.content);
 if (!checked.valid) throw new StudioControllerRefused(`${artifactId} is not a valid routing record`, checked.failures.map((failure) => `${failure.field}: ${failure.reason}`));
 return { record: checked.record, revision: read.pointer.revision, digest: read.pointer.digest };
}

/** The approved still of a shot, from the qualified table: its artifact and digest, or the reason it is absent. */
export function approvedStartFrame(state: StudioBindingState, shotId: string): StudioStartFrame | { readonly unavailable: string } {
 const unit = shotUnit(shotId).id;
 const entry = state.qualified?.get("approved")?.get(unit);
 if (entry === undefined) return { unavailable: `@approved for ${unit}: the binding state holds no @approved entry` };
 if ("unavailable" in entry) return { unavailable: entry.unavailable };
 return { artifactId: entry.artifactId, digest: entry.digest };
}

export interface StudioGenerationRequestInput {
 readonly state: StudioBindingState;
 readonly shotId: string;
 readonly operationClass: OperationClass;
 readonly model: ModelRef;
 readonly startFrame: StudioStartFrame | null;
 readonly steering: readonly string[];
 /** The transitions lane supplies this only after its bridge continuity check is armed. */
 readonly endFrame?: StudioStartFrame;
}

/**
 * The typed request for one model. A still names the plan's resolution and carries the reject reasons as steering.
 * A take carries the approved still as its start frame and the plan's frames, fps, duration and audio mode.
 */
export function studioGenerationRequest(input: StudioGenerationRequestInput): StudioGenerationRequest {
 const plan = planOf(input.state);
 const shot = shotOf(plan, input.shotId);
 const video = input.operationClass === "shot-video";
 if (video) {
  const approved = approvedStartFrame(input.state, input.shotId);
  const frame = input.startFrame;
  const still = frame === null ? undefined : input.state.artifacts.get(frame.artifactId);
  if (shot.stillSource !== "generated" || shot.requirements.startFrame !== "required" || frame === null
   || "unavailable" in approved || approved.artifactId !== frame.artifactId || approved.digest !== frame.digest
   || (frame.revision !== undefined && (still === undefined || still.type !== "shot-still" || still.revision !== frame.revision || still.digest !== frame.digest))) {
   throw new StudioControllerRefused("a generated take requires its approved still", [`${input.shotId} has no current approved start frame`]);
  }
 } else if (input.operationClass !== "shot-still" || input.startFrame !== null) {
  throw new StudioControllerRefused("a still takes no start frame", [input.shotId]);
 }
 if (input.endFrame !== undefined) throw new StudioControllerRefused("a bridge take is unavailable until its continuity check is armed", ["unarmed"]);
 const design = studioPictureDesign(input.state, input.shotId, video ? "take" : "shot-still");
 if (!design.ok) throw new StudioControllerRefused("the shot design is unavailable", [design.reason]);
 return {
  schemaVersion: 1,
  operationClass: input.operationClass,
  shotId: input.shotId,
  provider: input.model.provider,
  model: input.model.model,
  prompt: studioPictureDesignPrompt(shot.prompt, design.elements),
  steering: [...input.steering],
  width: plan.resolution.width,
  height: plan.resolution.height,
  aspect: plan.aspectRatio,
  fps: video ? plan.fps : null,
  frames: video ? shot.targetFrames + 2 * shot.handleFrames : null,
  durationSeconds: video ? shot.requirements.durationSeconds : null,
  audioMode: video ? shot.requirements.audioMode : null,
  startFrame: video ? input.startFrame : null,
  seed: null,
 };
}

/** The selection input without its quotes, and the models the quote source must price for it. */
export interface StudioSelectionDraft {
 readonly input: Omit<SelectionInput, "quotes">;
 readonly quoteCandidates: readonly ModelRef[];
}

export type StudioSelectionPlan = { readonly status: "held"; readonly reason: SpendHoldReason; readonly detail: string } | { readonly status: "ready"; readonly draft: StudioSelectionDraft };

/**
 * The inputs of `selectProvider` for one shot and class (L28): the capabilities and limits the plan states, the
 * generator prohibition, the commercial mark, the rule of the routing records, the catalog, the credentials, the cap
 * and the budgets. A class with no cap, or with no routing record, is held before any quote is asked for.
 */
export function studioSelectionInput(input: { readonly state: StudioBindingState; readonly shotId: string; readonly operationClass: OperationClass; readonly accountId: string; readonly facts: StudioAdmissionFacts }): StudioSelectionPlan {
 const plan = planOf(input.state);
 const shot = shotOf(plan, input.shotId);
 if (shot.stillSource !== "generated") throw new StudioControllerRefused(`${input.shotId} is a ${shot.stillSource} shot, which never selects a model`, []);
 // A still needs no video capability: image models never carry the plan's video capabilities.
 const video = input.operationClass === "shot-video";
 const names: string[] = video ? [...shot.requirements.capabilities] : [];
 if (video && shot.requirements.startFrame === "required") names.push("startFrame");
 const requirements: UnitRequirements = {
  generatorProhibited: plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === input.shotId)),
  capabilities: names as ModelCapability[],
  limits: { aspectRatio: plan.aspectRatio, resolution: plan.resolution, ...(video ? { durationSeconds: shot.requirements.durationSeconds } : {}) },
  commercialUse: input.state.policy.nonCommercial !== true,
 };
 return selectionDraftOver({
  accountId: input.accountId,
  operationClass: input.operationClass,
  facts: input.facts,
  requirements,
  routing: () => ({ classRecord: routingOf(input.state, `routing/class/${input.operationClass}`), shotRecord: routingOf(input.state, `routing/shot/${input.shotId}`), shotId: input.shotId }),
 });
}

/**
 * The selection of one operation class from the facts it reads and its routing (L28, L80). The cap is checked first, then the
 * routing rule, then the class's catalog members, each with the credentials, the budgets and the models the rule permits. The
 * caller gives the requirements of its request. A held selection names its reason before any quote is asked for.
 */
export function selectionDraftOver(input: {
 readonly accountId: string;
 readonly operationClass: OperationClass;
 readonly facts: StudioAdmissionFacts;
 readonly requirements: UnitRequirements;
 /** Read only once the cap is set, so a class with no cap never reads its routing. */
 readonly routing: () => { readonly classRecord: RoutingRecordRevision | null; readonly shotRecord: RoutingRecordRevision | null; readonly shotId?: string };
}): StudioSelectionPlan {
 const { facts, operationClass } = input;
 const cap = facts.cap;
 if (cap.kind === "unset") return { status: "held", reason: "spend_refused", detail: `no operation cap is set for ${operationClass} at station ${facts.stationId}` };
 const routing = input.routing();
 const resolution = resolveRoutingRule({ operationClass, shotId: routing.shotId, classRecord: routing.classRecord, shotRecord: routing.shotRecord });
 if (resolution.status === "unrouted") return { status: "held", reason: "route_unavailable", detail: `no routing record permits ${operationClass}${routing.shotId === undefined ? "" : ` for ${routing.shotId}`}` };
 const rule = resolution.rule;

 const entries = facts.catalog.forClass(operationClass);
 const candidates: ModelRef[] = entries.map((entry) => ({ provider: entry.provider, model: entry.model }));
 const selectionRule: SelectionInput["rule"] = {
  mode: rule.mode,
  permitted: rule.permitted,
  fallback: rule.fallback,
  // Studio admission never admits an estimate (L28): the routing rule's flag does not reach the selection.
  estimates: false,
  ...(rule.pin === undefined ? {} : { pin: rule.pin }),
 };
 const draft: Omit<SelectionInput, "quotes"> = {
  accountId: input.accountId,
  candidates,
  rule: selectionRule,
  requirements: { ...input.requirements, capabilities: [...new Set([...OPERATION_CLASSES[operationClass].requiredCapabilities, ...input.requirements.capabilities])] },
  catalog: { kind: "consulted", revision: facts.catalog.revision, entries, nowDate: facts.nowDate },
  credentials: [...facts.credentials].map(([provider, record]) => ({ provider, state: credentialStateOf(record.state) })),
  maxOperationMicroUsd: cap.maxOperationMicroUsd,
  budgets: { kind: "consulted", production: facts.budgets.production, ...(facts.budgets.station === undefined ? {} : { station: facts.budgets.station }) },
 };
 // Only permitted models are priced; a model the rule does not permit is excluded at its step without a quote.
 const quoteCandidates = candidates.filter((model) => rule.permitted.some((item) => item.provider === model.provider && item.model === model.model));
 return { status: "ready", draft: { input: draft, quoteCandidates } };
}

/**
 * The selection of a shared address, the library or the checks address: every catalog model of the class is permitted and
 * no routing record is read. A pin narrows it to that model. A model call and a quote select this way, so a quote prices
 * exactly the models a call may send.
 */
export function sharedAddressDraftOver(input: { readonly accountId: string; readonly operationClass: OperationClass; readonly facts: StudioAdmissionFacts; readonly requirements: UnitRequirements; readonly pin: ModelRef | { readonly identity: string } | null; readonly maxOperationMicroUsd: number }): StudioSelectionPlan {
 const { facts, operationClass } = input;
 const entries = facts.catalog.forClass(operationClass);
 const candidates = entries.map(({ provider, model }) => ({ provider, model }));
 const rule: SelectionInput["rule"] = { mode: input.pin === null ? "cheapest_eligible" : "pinned", permitted: candidates, fallback: false, estimates: false, ...(input.pin === null ? {} : { pin: input.pin }) };
 return { status: "ready", draft: { quoteCandidates: candidates, input: { accountId: input.accountId, candidates, rule, requirements: { ...input.requirements, capabilities: [...new Set([...OPERATION_CLASSES[operationClass].requiredCapabilities, ...input.requirements.capabilities])] }, catalog: { kind: "consulted", revision: facts.catalog.revision, entries, nowDate: facts.nowDate }, credentials: [...facts.credentials].map(([provider, value]) => ({ provider, state: value.state === "active" || value.state === "revoked" || value.state === "failing" ? value.state : "missing" })), maxOperationMicroUsd: input.maxOperationMicroUsd, budgets: { kind: "consulted", production: facts.budgets.production, ...(facts.budgets.station ? { station: facts.budgets.station } : {}) } } } };
}

function heldDetail(considered: readonly CandidateResult[], facts: StudioAdmissionFacts): string {
 const excluded = considered.flatMap((item) => (item.excluded === undefined ? [] : [`${item.provider}/${item.model} ${item.excluded.code}`]));
 return `${facts.operationClass} at station ${facts.stationId}: ${excluded.slice(0, 3).join("; ") || "no candidate is eligible"}`;
}

/** The state fence read through a database or a transaction: the artifact fence and the review head's sequence (L18). */
async function fenceOf(reader: Pick<StateTransaction, "get">, accountId: string, productionId: string): Promise<StudioStateFence> {
 const artifacts = await studioArtifactFence(reader, { accountId, productionId });
 const head = await reader.get<StudioReviewHead>(studioReviewHeadPath(accountId, productionId));
 return { artifacts, reviewSequence: head === null ? null : head.sequence };
}

/** Recheck the current human-approved study and the exact graph binding queued for this still. */
export function studioBoundStillStudy(
 context: Pick<StudioAdmissionContext, "state" | "review" | "evaluation">,
 payload: StudioGenerateActionPayload,
): ArtifactRef | null {
 if (payload.artifact !== "shot-still") return null;
 const approved = studioApprovedShotStudy({ state: context.state, review: context.review, evaluation: context.evaluation ?? null }, payload.shotId);
 if (!approved.ok) throw new StudioControllerRefused(`a still of ${payload.shotId} needs its approved board study`, [approved.reason]);
 const input = studioArtifactInputDigest(graphStateOf(context.state), `${payload.artifact}/${payload.shotId}/${payload.attempt}`);
 if (!input.ok || input.digest !== (payload.contextDigest ?? payload.inputDigest)
  || studioGenerationInputDigest(input.digest, payload.steering ?? [], payload.technique ?? null) !== payload.inputDigest) {
  throw new StudioControllerRefused("the input of this action moved after it was queued", [payload.logicalStepId]);
 }
 return approved.study;
}

/**
 * The start frame and the steering of one step, read from the state the step is admitted against (L28, L21). A resumed
 * operation rebuilds its request from the same reads, so the request is the one the preparation made. A take binds the
 * exact still it was queued with: it is refused unless that still is the approved one now, so a take never starts from a
 * still no person approved. A repair carries the steering it was queued with (the measured words of what failed). An
 * action stored before the binding existed has none, and keeps the shape it was queued with.
 */
export function studioStepInputs(context: StudioAdmissionContext, payload: StudioGenerateActionPayload): { readonly startFrame: StudioStartFrame | null; readonly steering: readonly string[] } {
 if (payload.unitId !== shotUnit(payload.shotId).id
  || (payload.artifact === "take" ? payload.operationClass !== "shot-video" : payload.artifact !== "shot-still" || payload.operationClass !== "shot-still")) {
  throw new StudioControllerRefused("the action's artifact and class disagree", [payload.shotId]);
 }
 if (payload.endFrame != null) throw new StudioControllerRefused("a bridge take is unavailable until its continuity check is armed", ["unarmed"]);
 const steering = payload.steering ?? [];
 if (!Array.isArray(steering) || steering.some((line) => typeof line !== "string" || line.trim().length === 0)
  || (payload.technique != null && (typeof payload.technique !== "string" || payload.technique.trim().length === 0))) {
  throw new StudioControllerRefused("invalid generation steering", [payload.shotId]);
 }
 studioBoundStillStudy(context, payload);
 if (payload.artifact === "take") {
  const input = studioArtifactInputDigest(graphStateOf(context.state), `take/${payload.shotId}/${payload.attempt}`);
  if (!input.ok || input.digest !== (payload.contextDigest ?? payload.inputDigest)
   || studioGenerationInputDigest(input.digest, steering, payload.technique ?? null) !== payload.inputDigest) {
   throw new StudioControllerRefused("the input of this action moved after it was queued", [payload.logicalStepId]);
  }
 }
 if (payload.artifact === "take" && payload.authority?.kind === "retry") {
  const blocked = studioRetryBlock(context, payload.shotId, "take");
  if (blocked !== null) throw new StudioControllerRefused(`a take retry of ${payload.shotId} needs its current approvals`, [blocked]);
 }
 const attempts = studioShotAttempts({ state: context.state, run: context.run, review: context.review, policy: context.state.policy, shotId: payload.shotId, applied: context.applied });
 const counted = payload.artifact === "shot-still" ? attempts.still : attempts.take;
 let startFrame: StudioStartFrame | null = null;
 if (payload.operationClass === "shot-video") {
  const shot = shotOf(planOf(context.state), payload.shotId);
  const approved = approvedStartFrame(context.state, payload.shotId);
  if (shot.stillSource !== "generated" || shot.requirements.startFrame !== "required" || "unavailable" in approved) {
   throw new StudioControllerRefused(`a take of ${payload.shotId} needs its approved still`, ["unavailable" in approved ? approved.unavailable : "the shot does not require an approved start frame"]);
  }
  if (payload.startFrame === null) throw new StudioControllerRefused(`a take of ${payload.shotId} needs its approved still`, ["the bound still is missing"]);
  if (payload.startFrame !== undefined) {
   const bound = payload.startFrame;
   const still = context.state.artifacts.get(bound.artifactId);
   if (!bound.artifactId.startsWith(`shot-still/${payload.shotId}/`) || approved.artifactId !== bound.artifactId || approved.digest !== bound.digest
    || still === undefined || still.type !== "shot-still" || still.digest !== bound.digest || still.revision !== bound.revision) {
    throw new StudioControllerRefused(`a take of ${payload.shotId} needs its approved still`, ["the bound still is no longer approved and current"]);
   }
   startFrame = bound;
  } else {
   if (payload.steering !== undefined || payload.technique !== undefined || payload.contextDigest !== undefined || payload.endFrame !== undefined) {
    throw new StudioControllerRefused(`a take of ${payload.shotId} needs its approved still`, ["the bound still is missing"]);
   }
   startFrame = approved;
  }
 } else if (payload.startFrame != null) {
  throw new StudioControllerRefused("a still takes no start frame", [payload.shotId]);
 }
 return { startFrame, steering: payload.artifact === "shot-still" ? [...counted.rejects.map((reject) => reject.reason), ...steering] : [...steering] };
}

/** Checks the bound pointer in the same transaction that reserves or dispatches the operation. */
async function verifyBoundStartFrame(reader: Pick<StateTransaction, "get">, address: { readonly accountId: string; readonly productionId: string }, payload: StudioGenerateActionPayload): Promise<void> {
 if (payload.operationClass !== "shot-video" || payload.startFrame === undefined) return;
 const frame = payload.startFrame;
 if (frame === null || !frame.artifactId.startsWith(`shot-still/${payload.shotId}/`)) throw new StateConflict("the take has no bound approved still");
 const current = await reader.get<{ artifactId: string; type: string; revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, frame.artifactId));
 if (current === null || current.artifactId !== frame.artifactId || current.type !== "shot-still" || current.revision !== frame.revision || current.digest !== frame.digest) {
  throw new StateConflict("the bound approved still moved");
 }
}

export interface StudioAdmissionInput {
 readonly db: StateDatabase;
 readonly accountId: string;
 readonly productionId: string;
 readonly actionId: string;
 readonly context: (productionId: string) => Promise<StudioAdmissionContext>;
 readonly transport: StudioMediaTransport;
 readonly quotes: StudioQuoteSource;
 readonly clock: () => number;
 /** The action's claim. Each quote read is authorized against it (L48). Absent, a quote read is refused. */
 readonly lease?: Lease;
 readonly maxClockSkewMs?: number | undefined;
 /** The catalog the admission reads. Absent, the process catalog. */
 readonly catalog?: (() => ProviderCatalog) | undefined;
}

/** A candidate that was prepared and priced: the request it sends, and the transport and handle its preparation made. */
interface PricedCandidate<Request> {
 readonly request: Request;
 readonly requestDigest: string;
 readonly transport: OperationTransport;
 readonly transportDigest: string;
 readonly handle: unknown;
 readonly endpointId: string;
}

/** What preparation fixes before the transaction. The quote and the dispatch check it against the live credential and cap. */
export interface PreparedStudioAdmission<Request = StudioGenerationRequest, Payload = StudioGenerateActionPayload> {
 readonly actionId: string;
 readonly operationClass: OperationClass;
 readonly payload: Payload;
 readonly request: Request;
 readonly requestDigest: string;
 readonly transport: OperationTransport;
 readonly transportDigest: string;
 /** The handle the transport's send needs. Only the process that prepared it holds it. */
 readonly handle: unknown;
 readonly chosen: ModelRef;
 readonly quote: StudioTrustedQuote;
 /** The state the preparation read. The quote and the dispatch re-read it inside their transactions. */
 readonly fence: StudioStateFence;
}

/** Inputs common to admission of any request. The caller supplies request-specific preparation and pricing. */
export interface StudioAdmitInput<Request, Payload> {
 readonly db: StateDatabase;
 readonly address: StudioAddress;
 readonly actionId: string;
 readonly operationClass: OperationClass;
 readonly scope?: OperationLedgerLayer | null;
 readonly payload: Payload;
 readonly facts: StudioAdmissionFacts;
 readonly plan: StudioSelectionPlan;
 readonly fence: StudioStateFence;
 readonly logicalStepId: string;
 readonly expectedOrdinal: number;
 readonly readmissionBound?: StudioReadmissionBound | undefined;
 /** What is left of the ceiling the person allowed for a pinned model's tries. Absent when no ceiling binds this request. */
 readonly signedRemaining?: number | null | undefined;
 /** Null keeps language-model reader and judge eligibility with their existing gates. */
 readonly requestShape: ((entry: CatalogEntry, request: Request) => StudioRequestShapeResult) | null;
 readonly requestFor: (model: ModelRef) => Request;
 readonly prepare: (request: Request, operationId: string) => Promise<StudioPreparedTransport>;
 readonly quote: (input: { readonly candidate: ModelRef; readonly request: Request; readonly prepared: StudioPreparedTransport; readonly authorize: (transport: OperationTransport) => Promise<void> }) => Promise<SelectionQuote | null>;
 readonly clock: () => number;
 readonly lease?: Lease | undefined;
 readonly maxClockSkewMs?: number | undefined;
}

/** A hold paid work takes from the rights it relies on, worded for the owner. */
interface RightsRefusal { readonly reason: "rights_missing" | "rights_withdrawn"; readonly detail: string }

/**
 * The hold the rights paid work relies on put on it, or null. A production relies on the uses it recorded. A Shared library
 * make relies on the source licence of the picture it edits, bound from its verified asset request, never from the caller's word.
 * Reading, judging or writing text uses no right, so it is never asked. A listing is a snapshot and never a fence: a caller
 * that spends on it asks again inside the transaction that authorizes the spend.
 */
async function rightsHoldOf(reader: Pick<StateTransaction, "get">, address: StudioAddress, stationId: string | null | undefined, operationClass: OperationClass, payload: unknown, clock: () => number): Promise<RightsRefusal | null> {
 if (!studioClassExercisesRights(operationClass)) return null;
 const at = new Date(clock()).toISOString();
 if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
  const id = typeof payload === "object" && payload !== null ? (payload as Record<string, unknown>)["assetGenerationRequestId"] : undefined;
  const request = typeof id === "string" ? await readStudioAssetGenerationRequest(reader, address.accountId, id) : null;
  if (request === null) throw new StateConflict("a shared library make names no asset request");
  return readStudioAssetRightsHold(reader, address.accountId, request, at);
 }
 if (stationId === null || stationId === undefined) return null;
 const hold = await readStudioRightsHold(reader, address, at);
 if (hold !== null) return { reason: hold.reason, detail: studioRightsHoldDetail(hold) };
 // A spoken line, and a lip sync that joins it to a take, are also covered for the speaker: the voice, the line (and shot), the terms asked for.
 const voiceRights = typeof payload === "object" && payload !== null ? (payload as { readonly voiceRights?: StudioSpeakerVoiceUse }).voiceRights : undefined;
 if ((operationClass === "final-voice" || operationClass === "lip-sync") && voiceRights !== undefined) return readStudioSpeakerRightsHold(reader, address, voiceRights, at);
 return null;
}

/** Prepares and prices the eligible models, then binds the selected request and its exact quote. */
export async function admitStudioRequest<Request, Payload>(input: StudioAdmitInput<Request, Payload>): Promise<PreparedStudioAdmission<Request, Payload>> {
 const { db, actionId, operationClass, facts, plan, fence, clock } = input;
 const { accountId, productionId } = input.address;
 if (plan.status === "held") throw new StudioAdmissionHeld(plan.reason, plan.detail);
 const rights = await rightsHoldOf(db, input.address, facts.stationId, operationClass, input.payload, clock);
 if (rights !== null) throw new StudioAdmissionHeld(rights.reason, rights.detail);
 const remaining = input.readmissionBound === undefined ? null : await studioReadmissionRemaining(db, input.address, actionId, input.readmissionBound);
 if (remaining === 0) throw new StudioAdmissionHeld("spend_refused", "the original request ceiling has no room remaining");
 // The price the person confirmed for the call that started this work: what is left of it caps the request, and none left holds it.
 const callRoom = await studioCallBudgetRoom(db, input.address, actionId, operationClass);
 if (studioSpendNeedsConfirmedPrice(input.address, operationClass) && (callRoom === null || !callRoom.allowed)) throw new StudioAdmissionHeld("spend_refused", STUDIO_CONFIRMED_PRICE_REQUIRED);
 if (callRoom !== null && callRoom.remainingMicros === 0) throw new StudioAdmissionHeld("spend_refused", new StudioCallBudgetExceeded(callRoom.ceilingMicros, 0, null).message);
 const signed = input.signedRemaining ?? null;
 if (signed === 0) throw new StudioAdmissionHeld("spend_refused", "the ceiling you allowed for this shot's new tries has no room remaining");
 const room = [remaining, signed, callRoom?.remainingMicros].filter((value): value is number => value !== null && value !== undefined);
 const baseSelection = { ...plan.draft.input, requirements: { ...plan.draft.input.requirements, capabilities: [...new Set([...OPERATION_CLASSES[operationClass].requiredCapabilities, ...plan.draft.input.requirements.capabilities])] }, ...(room.length === 0 ? {} : { maxOperationMicroUsd: Math.min(plan.draft.input.maxOperationMicroUsd, ...room) }) };
 const keyOf = (model: ModelRef) => JSON.stringify([model.provider, model.model]);
 const permitted = new Set(baseSelection.rule.permitted.map(keyOf));
 const entries = new Map(baseSelection.catalog.kind === "consulted" ? baseSelection.catalog.entries.map((entry) => [keyOf(entry), entry] as const) : []);
 const pin = baseSelection.rule.mode === "pinned" ? baseSelection.rule.pin : undefined;
 if (pin !== undefined && !("identity" in pin) && !permitted.has(keyOf(pin))) {
  throw new StudioAdmissionHeld("route_unavailable", `the pinned model ${pin.provider}/${pin.model} is not permitted`);
 }
 const requests = new Map<string, Request>();
 const excluded = new Map<string, string>();
 const classHold = studioClassHold(operationClass);
 for (const candidate of baseSelection.candidates) {
  const key = keyOf(candidate);
  if (!permitted.has(key) || requests.has(key) || excluded.has(key)) continue;
  if (pin !== undefined && !("identity" in pin) && key !== keyOf(pin)) continue;
  const entry = entries.get(key);
  if (classHold !== null) { excluded.set(key, classHold.reason); continue; }
  if (studioRouteFor(candidate.provider, operationClass) === null) { excluded.set(key, "no provider route"); continue; }
  if (input.requestShape !== null && entry === undefined) { excluded.set(key, "no catalog entry"); continue; }
  const request = input.requestFor(candidate);
  if (input.requestShape !== null) {
   const shape = input.requestShape(entry!, request);
   if (!shape.usable) { excluded.set(key, shape.reason); continue; }
  }
  requests.set(key, request);
 }
 if (pin !== undefined && !("identity" in pin)) {
  const reason = excluded.get(keyOf(pin));
  if (reason !== undefined) throw new StudioAdmissionHeld("route_unavailable", `${pin.provider}/${pin.model} cannot take this request (${reason})`);
 }
 const selectionInput = {
  ...baseSelection,
  candidates: pin !== undefined && !("identity" in pin) ? baseSelection.candidates.filter((model) => keyOf(model) === keyOf(pin)) : baseSelection.candidates,
  rule: { ...baseSelection.rule, permitted: baseSelection.rule.permitted.filter((model) => !excluded.has(keyOf(model))) },
 };
 const unpriced = selectProvider({ ...selectionInput, quotes: [] });
 if (unpriced.status === "refused") throw new StudioControllerRefused(unpriced.detail, [unpriced.reason]);
 const eligible = unpriced.considered.filter((row) => row.excluded?.step === 7 && row.excluded.code === "no_quote");
 const priced = new Map<string, PricedCandidate<Request>>();
 const quotes: SelectionQuote[] = [];
 for (const row of eligible) {
  const candidate: ModelRef = { provider: row.provider, model: row.model };
  const route = studioRouteFor(candidate.provider, operationClass);
  const request = requests.get(keyOf(candidate));
  if (route === null || request === undefined) throw new StateConflict("eligible candidate has no gated request or route");
  let ready: StudioPreparedTransport;
  try {
   ready = await input.prepare(request, hostedOperationId(productionId, input.logicalStepId, input.expectedOrdinal));
  } catch (error) {
   // Only a route-specific preparation refusal can remove one offer without holding the request.
   if (!(error instanceof StudioAdmissionHeld) || error.reason !== "route_unavailable") throw error;
   const reason = `${error.reason}: ${error.detail}`;
   if (pin !== undefined && !("identity" in pin)) throw new StudioAdmissionHeld(error.reason, `${candidate.provider}/${candidate.model} cannot take this request (${reason})`);
   excluded.set(keyOf(candidate), reason);
   continue;
  }
  if (ready.operationClass !== operationClass) throw new StateConflict(`the prepared class ${ready.operationClass} does not match ${operationClass}`);
  const requestDigest = operationInputDigest(request as unknown as Json);
  const transportDigest = operationTransportDigest(ready.transport);
  const quote = await input.quote({
   candidate, request, prepared: ready,
   authorize: async (transport) => {
    if (input.lease === undefined) throw new StateConflict("a quote read needs the action's claim");
    await authorizeStudioQuoteRead(db, input.address, input.lease, operationClass, candidate.provider, transport, { clock, maxClockSkewMs: input.maxClockSkewMs ?? 0 });
   },
  });
  if (quote === null) continue;
  quotes.push(quote);
  priced.set(`${candidate.provider}\u0000${candidate.model}`, { request, requestDigest, transport: ready.transport, transportDigest, handle: ready.handle, endpointId: route.endpointId });
 }
 // Filter only this selection; the stored routing rule remains unchanged.
 const selection = selectProvider({ ...selectionInput, rule: { ...selectionInput.rule, permitted: selectionInput.rule.permitted.filter((model) => !excluded.has(keyOf(model))) }, quotes });
 if (selection.status === "held") {
  const considered = selection.considered.filter((item) => item.excluded?.code !== "not_permitted" || !excluded.has(keyOf(item)));
  const holds = [...excluded].map(([key, reason]) => {
   const [provider, model] = JSON.parse(key) as [string, string];
   return `${provider}/${model}: ${reason}`;
  });
  // A request that no model's quote fits under what is left of the confirmed price is held for that, in words.
  if (callRoom !== null && callRoom.remainingMicros < plan.draft.input.maxOperationMicroUsd) throw new StudioAdmissionHeld("spend_refused", new StudioCallBudgetExceeded(callRoom.ceilingMicros, callRoom.remainingMicros, plan.draft.input.maxOperationMicroUsd).message);
  throw new StudioAdmissionHeld(selection.reason, [heldDetail(considered, facts), ...holds].join("; "));
 }
 if (selection.status === "refused") throw new StudioControllerRefused(selection.detail, [selection.reason]);
 if (selection.status !== "selected") throw new StudioControllerRefused("a studio request selects one model, not a comparison", []);
 const chosen = selection.chosen;
 if (!BOUNDED_QUOTE_SOURCES.includes(chosen.quote.source)) throw new StudioAdmissionHeld("quote_unavailable", `the quote of ${chosen.provider}/${chosen.model} is ${chosen.quote.source}, which bounds no spend`);
 const bound = priced.get(`${chosen.provider}\u0000${chosen.model}`);
 if (bound === undefined) throw new StudioControllerRefused(`no priced preparation of ${chosen.provider}/${chosen.model}`, []);
 const credential = facts.credentials.get(chosen.provider);
 if (credential === undefined) throw new StudioControllerRefused(`no valid credential for ${chosen.provider}`, []);
 const ordinal = await nextStudioAdmissionOrdinal(db, accountId, { productionId, logicalStepId: input.logicalStepId, inputBindingDigest: bound.requestDigest });
 if (ordinal !== input.expectedOrdinal) throw new StudioControllerRefused("the admission ordinal moved after the action was queued", [`expected ${input.expectedOrdinal}, now ${ordinal}`]);
 let settlementRate: StudioQuotedSettlementRate | undefined;
 if (bound.endpointId === "kie.video" || bound.endpointId === "kie.music") {
  const rate = unitPrice("kie", "credit");
  if (rate === undefined || !Number.isSafeInteger(rate.amountMicroUsd) || rate.amountMicroUsd < 0) throw new StudioAdmissionHeld("quote_unavailable", "the KIE credit rate is not sourced");
  settlementRate = { kind: "kie-credit", amountMicros: rate.amountMicroUsd };
 } else if (bound.endpointId === "elevenlabs.tts") {
  const entry = facts.catalog.entry(chosen.provider, chosen.model);
  const rate = entry === undefined ? undefined : knownValue(entry.quoteRate);
  if (rate === undefined || rate.unit !== "per_1k_characters" || !Number.isSafeInteger(rate.amountMicroUsd) || rate.amountMicroUsd <= 0) throw new StudioAdmissionHeld("quote_unavailable", "the speech character rate is not sourced");
  settlementRate = { kind: "elevenlabs-characters", amountMicros: rate.amountMicroUsd };
 }
 const fields = {
  operationClass, provider: chosen.provider, model: chosen.model, endpointId: bound.endpointId, quoteSource: chosen.quote.source,
  quoteRef: chosen.quote.ref, maximumMicros: chosen.quote.maximumMicroUsd, catalogRevision: facts.catalog.revision,
  requestDigest: bound.requestDigest, transportDigest: bound.transportDigest,
  ...(input.scope === undefined ? {} : { scope: input.scope }),
  ...(settlementRate === undefined ? {} : { settlementRate }),
 };
 const quote: StudioTrustedQuote = {
  ...fields, quoteDigest: studioQuoteDigest(fields), credentialRevision: credential.revision, quoteKind: "bounded",
  ...(input.readmissionBound === undefined ? {} : { readmissionBound: input.readmissionBound }),
  ...(facts.stationId === null ? {} : { stationId: facts.stationId }), studioFence: fence,
 };
 return { actionId, operationClass, payload: input.payload, request: bound.request, requestDigest: bound.requestDigest, transport: bound.transport, transportDigest: bound.transportDigest, handle: bound.handle, chosen, quote, fence };
}

/** Checks the shot's state and delegates its request to the common admission core. */
export async function prepareStudioAdmission(input: StudioAdmissionInput): Promise<PreparedStudioAdmission> {
 const { db, accountId, productionId, actionId, clock } = input;
 const action = await db.get<Action>(hostedActionPath(accountId, actionId));
 if (action === null || action.kind !== STUDIO_GENERATE_ACTION_KIND || action.productionId !== productionId) {
  throw new StudioControllerRefused("the action is not a studio generation of this production", [actionId]);
 }
 const payload = action.payload as unknown as StudioGenerateActionPayload;
 if (payload === null || typeof payload !== "object" || payload.format !== STUDIO_GENERATE_ACTION_FORMAT) {
  throw new StudioControllerRefused("the action payload is not a studio generation", [actionId]);
 }
 const operationClass = payload.operationClass;
 if (payload.mode !== "generation" || operationClass === null) throw new StudioControllerRefused("a transform makes no selection and no operation", [actionId]);
 if ((payload.artifact === "take") !== (operationClass === "shot-video")) throw new StudioControllerRefused("the action's artifact and class disagree", [actionId]);

 const fence = await fenceOf(db, accountId, productionId);
 const context = await input.context(productionId);
 const attempts = studioShotAttempts({ state: context.state, run: context.run, review: context.review, policy: context.state.policy, shotId: payload.shotId, applied: context.applied });
 const counted = payload.artifact === "shot-still" ? attempts.still : attempts.take;
 if (counted.inputDigest === null) throw new StudioControllerRefused(`the ${payload.artifact} input digest is unavailable`, counted.reasons);
 if (counted.inputDigest !== (payload.contextDigest ?? payload.inputDigest)
  || studioGenerationInputDigest(counted.inputDigest, payload.steering ?? [], payload.technique ?? null) !== payload.inputDigest) {
  throw new StudioControllerRefused("the input of this action moved after it was queued", [payload.logicalStepId]);
 }
 if (counted.exhausted) throw new StudioControllerRefused(`the ${payload.artifact} attempt budget is used`, [`${counted.used} of ${counted.budget} used`]);

 const { startFrame, steering } = studioStepInputs(context, payload);
 const assertCurrent = async (): Promise<void> => {
  const current = await fenceOf(db, accountId, productionId);
  if (current.artifacts !== fence.artifacts || current.reviewSequence !== fence.reviewSequence) throw new StateConflict("studio artifacts or reviews moved after the admission it was prepared");
  await verifyBoundStartFrame(db, { accountId, productionId }, payload);
 };
 await assertCurrent();

 // A step that ended held or unsent is spent on again only under an act whose call, decision or Try again covers this shot and this kind of spend,
 // and only by the one action that tried the step under it: the use record the queue wrote names that action, so a second action under the
 // same act, one the queue did not write, is held. A Try again names one step and covers no other, held or not: an action that carries one
 // for another shot or another kind of step, one the queue did not write, is held too.
 const priorKind = payload.artifact === "shot-still" ? "still" : "take";
 const prior = (context.run.attempts ?? []).filter((item) => item.unitId === shotUnit(payload.shotId).id && item.kind === priorKind).at(-1);
 const priorHeld = prior !== undefined && (prior.outcome === "held" || prior.outcome === "not_submitted");
 if (payload.authority !== undefined && (priorHeld || payload.authority.kind === "retry")) {
  const covered = await studioActCoverage(db, { accountId, productionId }, context.review, payload.authority);
  if (!covered.has(coverageKey(payload.shotId, priorKind))) throw new StudioAdmissionHeld("spend_refused", priorHeld ? "no call, decision or Try again of yours covers trying this step again" : "no Try again of yours names this step");
 }
 if (payload.authority !== undefined && priorHeld) {
  const spent = studioActUseOf(await db.get<unknown>(studioActPaths.use({ accountId, productionId }, payload.authority, payload.shotId, priorKind)), { accountId, productionId }, payload.authority, payload.shotId, priorKind);
  if (spent === null || spent.actionId !== actionId) throw new StudioAdmissionHeld("spend_refused", "that call, decision or Try again has already tried this step");
 }
 const facts = await loadStudioAdmissionFacts(db, { accountId, productionId }, operationClass, clock, input.catalog?.());
 const plan = studioSelectionInput({ state: context.state, shotId: payload.shotId, operationClass, accountId, facts });
 const currentId = await currentHostedOperationId(db, accountId, productionId, payload.logicalStepId);
 const current = await db.get<ProviderOperation>(hostedOperationPath(accountId, currentId));
 let expectedOrdinal = payload.expectedOrdinal;
 let readmissionBound: StudioReadmissionBound | undefined;
 if (current?.parentActionId === actionId && current.state === "not_submitted" && current.notSubmittedReason === "catalog_changed") {
  const membership = await prepareActionOperationMembership(db, accountId, productionId, actionId);
  const firstId = membership.operationIds[0];
  const first = firstId === undefined ? null : await db.get<ProviderOperation>(hostedOperationPath(accountId, firstId));
  if (!first || !membership.operationIds.includes(current.id)) throw new StateConflict("original request ceiling unavailable");
  readmissionBound = { ceilingMicros: first.maximumMicros, operationIds: membership.operationIds };
  expectedOrdinal = (current.admissionOrdinal ?? 0) + 1;
 }
 // A model the person chose was allowed one ceiling for its new tries together. Each is priced under the lesser of the live class cap and what is left of it.
 let signedRemaining: number | null = null;
 const marker = counted.applied === null ? undefined : context.applied?.find((item) => item.decisionId === counted.applied!.decisionId);
 if (marker?.ceilingMicros !== undefined) {
  const kind = payload.artifact === "shot-still" ? "still" : "take";
  const operationIds = [...new Set((context.run.attempts ?? []).filter((item) => item.unitId === shotUnit(payload.shotId).id && item.kind === kind && item.n > marker.afterAttempt && item.operationId !== null).map((item) => item.operationId!))];
  signedRemaining = await studioSignedCeilingRemaining(db, { accountId, productionId }, { ceilingMicros: marker.ceilingMicros, operationIds });
 }
 return admitStudioRequest({
  db, address: { accountId, productionId }, actionId, operationClass, payload, facts, plan, fence,
  logicalStepId: payload.logicalStepId, expectedOrdinal, readmissionBound, signedRemaining, clock,
  lease: input.lease, maxClockSkewMs: input.maxClockSkewMs,
  requestShape: studioRequestShape,
  requestFor: (candidate) => studioGenerationRequest({ state: context.state, shotId: payload.shotId, operationClass, model: candidate, startFrame, steering }),
  prepare: async (request, operationId) => { await assertCurrent(); return input.transport.prepare(request, { operationId, async publishInput() { throw new StateConflict("shot preparation cannot publish a media input"); } }); },
  quote: async ({ candidate, request, prepared, authorize }) => {
   await assertCurrent();
   return input.quotes.quote({ accountId, productionId, actionId, candidate, operationClass, request, prepared, authorize });
  },
 });
}

export interface StudioOperationAuthorityOptions {
 readonly db: StateDatabase;
 readonly accountId: string;
 readonly transport: StudioMediaTransport;
 readonly quotes: StudioQuoteSource;
 /** The evaluated state, run and reviews of a production, read outside any transaction before admission. */
 readonly context: (productionId: string) => Promise<StudioAdmissionContext>;
 readonly clock?: () => number;
 /** The pricing trust (L43, L44). Absent, no tariff verifies and no provider quote is current at dispatch. */
 readonly pricing?: StudioPricing;
 /** The catalog, read again inside each transaction (L44). Absent, the process catalog. */
 readonly catalog?: (() => ProviderCatalog) | undefined;
 readonly maxClockSkewMs?: number | undefined;
 /** Settlement (E11b). Absent, `cost` refuses. */
 readonly cost?: (tx: StateTransaction, operation: ProviderOperation, evidenceDigest: string, kind: "result" | "not_submitted") => Promise<VerifiedAccountingObservation>;
}

/** The quote binding that verifyStudioQuoteInTransaction reads back, from a quote or an operation admitted under one. */
function bindingOf(quote: StudioTrustedQuote & { readonly createdAtMs?: number | undefined }, productionId: string, actionId: string): StudioQuoteBinding {
 return {
  productionId,
  actionId,
  provider: quote.provider,
  model: quote.model,
  endpointId: quote.endpointId,
  quoteSource: quote.quoteSource,
  quoteRef: quote.quoteRef,
  quoteDigest: quote.quoteDigest,
  catalogRevision: quote.catalogRevision,
  requestDigest: quote.requestDigest,
  transportDigest: quote.transportDigest,
  maximumMicros: quote.maximumMicros,
  ...(quote.scope === undefined ? {} : { scope: quote.scope }),
  ...(quote.settlementRate === undefined ? {} : { settlementRate: quote.settlementRate }),
  createdAtMs: quote.createdAtMs,
 };
}

/**
 * The operation authority of a studio production. `prepare` runs only for a new admission (phase begin). `quote` and
 * `dispatch` re-check, inside the transaction, the credential revision, the operation cap, the state fence, the catalog
 * revision and the quote's own record (L44). A poll checks the credential only (L50), so a cap lowered after dispatch
 * never strands a paid job. Settlement is `cost`, which refuses until E11b supplies it.
 */
export function createStudioOperationAuthority(options: StudioOperationAuthorityOptions): OperationAuthority {
 const { db, accountId } = options;
 const clock = options.clock ?? Date.now;
 const pricing: StudioPricing = options.pricing ?? { trustedTariffKeys: {}, quoteMaxAgeMs: null };
 const catalog = options.catalog ?? loadProviderCatalog;
 async function verifyCredential(tx: StateTransaction, provider: string, credentialRevision: number): Promise<void> {
  const record = await tx.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(accountId, provider)}`);
  if (record === null || record.schema !== 1 || record.state !== "active" || record.revision !== credentialRevision) {
   throw new StateConflict("provider credential unavailable or changed");
  }
 }
 async function verifyCurrent(tx: StateTransaction, operationClass: OperationClass, provider: string, credentialRevision: number, maximumMicros: number): Promise<void> {
  await verifyCredential(tx, provider, credentialRevision);
  const cap = await capIn(tx, accountId, operationClass);
  if (cap.kind !== "set" || cap.maxOperationMicroUsd < maximumMicros) throw new StateConflict("operation cap unavailable or changed");
 }
 async function verifyFence(tx: StateTransaction, productionId: string, expected: StudioStateFence, when: string): Promise<void> {
  const current = await fenceOf(tx, accountId, productionId);
  if (current.artifacts !== expected.artifacts || current.reviewSequence !== expected.reviewSequence) {
   throw new StateConflict(`studio artifacts or reviews moved after the admission ${when}`);
  }
 }
 async function verifyRights(tx: StateTransaction, productionId: string, operationClass: OperationClass, stationId: string | undefined, payload: unknown): Promise<void> {
  const hold = await rightsHoldOf(tx, { accountId, productionId }, stationId, operationClass, payload, clock);
  if (hold !== null) throw new StudioRightsHeld(hold.reason, hold.detail);
 }
 function verifyCatalog(revision: string): void {
  if (catalog().revision !== revision) throw new StudioCatalogChanged();
 }
 return {
  prepare: async (input) => {
   if (input.phase !== "begin") return null;
   return prepareStudioAdmission({
    db,
    accountId,
    productionId: input.productionId,
    actionId: input.lease.actionId,
    lease: input.lease,
    context: options.context,
    transport: options.transport,
    quotes: options.quotes,
    clock,
    catalog: options.catalog,
    maxClockSkewMs: options.maxClockSkewMs,
   });
  },
  quote: async (tx, context) => {
   const prepared = context.preparedAuthority as PreparedStudioAdmission | undefined;
   if (prepared === undefined || prepared.actionId !== context.action.id) throw new StateConflict("studio admission was not prepared for this action");
   if (prepared.quote.operationClass !== prepared.operationClass) throw new StateConflict("studio operation class does not match its action");
   if (context.logicalStepId !== prepared.payload.logicalStepId || context.inputBindingDigest !== prepared.requestDigest) {
    throw new StateConflict("the admitted step is not the one this action prepared");
   }
   await verifyCurrent(tx, prepared.operationClass, prepared.quote.provider, prepared.quote.credentialRevision, prepared.quote.maximumMicros);
   await verifyFence(tx, context.action.productionId, prepared.fence, "it was prepared");
   await verifyBoundStartFrame(tx, { accountId, productionId: context.action.productionId }, prepared.payload);
   await verifyRights(tx, context.action.productionId, prepared.operationClass, prepared.quote.stationId, context.action.payload);
   verifyCatalog(prepared.quote.catalogRevision);
   if (prepared.quote.readmissionBound && await studioReadmissionRemaining(tx, { accountId, productionId: context.action.productionId }, context.action.id, prepared.quote.readmissionBound) < prepared.quote.maximumMicros) throw new StateConflict("the original request ceiling is exceeded");
   await verifyStudioQuoteInTransaction(tx, accountId, bindingOf(prepared.quote, context.action.productionId, prepared.actionId), pricing, "quote", clock);
   return prepared.quote;
  },
  dispatch: async (tx, context) => {
   const payload = context.action.payload as unknown as StudioGenerateActionPayload | undefined;
   const operationClass = payload?.operationClass ?? null;
   if (operationClass === null) throw new StateConflict("studio dispatch has no operation class");
   // A studio operation carries the fields of the quote it was admitted under, spread onto it by beginOperation.
   const operation = context.operation as ProviderOperation & StudioTrustedQuote;
   if (operation.operationClass !== undefined && operation.operationClass !== operationClass) throw new StateConflict("studio operation class does not match its action");
   if (context.phase === "poll") {
    await verifyCredential(tx, operation.provider, operation.credentialRevision);
    return;
   }
   await verifyCurrent(tx, operationClass, operation.provider, operation.credentialRevision, operation.maximumMicros);
   await verifyRights(tx, operation.productionId, operationClass, operation.stationId, context.action.payload);
   verifyCatalog(operation.catalogRevision);
   if (operation.readmissionBound && await studioReadmissionRemaining(tx, { accountId, productionId: operation.productionId }, operation.parentActionId, operation.readmissionBound) < operation.maximumMicros) throw new StateConflict("the original request ceiling is exceeded");
   if (operation.state !== "reserved" && (operation.state !== "dispatching" || (operationClass !== "shot-video" && operationClass !== "shot-still"))) return;
   if (operation.studioFence === undefined) throw new StateConflict("studio operation carries no state fence");
   await verifyFence(tx, operation.productionId, operation.studioFence, "it was reserved");
   await verifyBoundStartFrame(tx, { accountId, productionId: operation.productionId }, payload!);
   await verifyStudioQuoteInTransaction(tx, accountId, bindingOf(operation, operation.productionId, operation.parentActionId), pricing, "dispatch", clock);
  },
  cost: async (tx, operation, evidenceDigest, kind) => {
   if (options.cost === undefined) throw new StateConflict("studio cost settlement is not implemented (E11)");
   return options.cost(tx, operation, evidenceDigest, kind);
  },
 };
}
