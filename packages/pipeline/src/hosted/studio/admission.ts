/**
 * Admission of studio generations (DISPATCH.md L28, L29, L36, L37). A still or a take is chosen by the existing
 * `selectProvider` over the routing rule and the catalog, priced by a bounded quote (an estimate is never admitted, L28), and
 * admitted through `OperationRepository.beginOperation` under the studio authority. Preparation reads everything outside the
 * transaction and captures the state fence (artifacts and review head) it read. The quote and the dispatch re-read the fence,
 * the credential revision, the cap and the admitted step inside their transactions, so a moved state stops the spend (L18).
 */
import type { ProductionPlanShotV3, ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { ModelCapability } from "../../../../core/src/provider-catalog-entry.ts";
import { resolveRoutingRule, validateRoutingRecord, type RoutingRecordRevision } from "../../../../core/src/routing-record.ts";
import { operationCapFor, validateOperationClassSettings, type OperationCap, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import { operationClassSettingsPath } from "../operation-class-settings.ts";
import { owningStation, type OperationClass } from "../../../../core/src/operation-classes.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import { selectProvider, type BudgetView, type CandidateResult, type CredentialState, type SelectionInput, type SelectionQuote, type UnitRequirements } from "../../../../core/src/provider-selection.ts";
import { BOUNDED_QUOTE_SOURCES, type ModelRef, type SpendHoldReason } from "../../../../core/src/provider-vocabulary.ts";
import { BudgetRepository, type Budget } from "../budget-state.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { nextStudioAdmissionOrdinal, operationInputDigest, operationTransportDigest, type OperationAuthority, type OperationTransport, type ProviderOperation, type TrustedQuote, type VerifiedAccountingObservation } from "../operation-state.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { hostedActionPath, StateConflict, type Action, type Json, type Lease, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { studioShotAttempts } from "./attempts.ts";
import { StudioControllerRefused, studioProduction, type StudioAddress } from "./controller-core.ts";
import { shotUnit, studioReviewHeadPath, type StudioBindingState, type StudioGenerateActionPayload, type StudioGenerationRequest, type StudioMediaTransport, type StudioPreparedTransport, type StudioPricing, type StudioQuoteSource, type StudioRunValue, type StudioStartFrame } from "./contract.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "./kind.ts";
import { readStudioArtifact, studioArtifactFence } from "./artifact-store.ts";
import { authorizeStudioQuoteRead, studioQuoteDigest, verifyStudioQuoteInTransaction, type StudioQuoteBinding, type StudioQuoteSourceKind } from "./quotes.ts";
import { probeCredentialState, readProviderProbe } from "./probe-record.ts";
import type { StudioReviewHead, StudioReviewState } from "./review.ts";

/** The studio state an admission reads: the binding state with its qualified table, the run and the reviews. */
export interface StudioAdmissionContext {
 readonly state: StudioBindingState;
 readonly run: StudioRunValue;
 readonly review: StudioReviewState;
}

/** A selection that spends nothing: the cap, the route, the credential, the quote or the budget held it. */
export class StudioAdmissionHeld extends Error {
 constructor(
  readonly reason: SpendHoldReason,
  readonly detail: string,
 ) {
  super(`admission held (${reason}): ${detail}`);
  this.name = "StudioAdmissionHeld";
 }
}

/** The state a preparation read (L18): the artifact fence and the review head's sequence, null while no review head exists. */
export interface StudioStateFence {
 readonly artifacts: string;
 readonly reviewSequence: number | null;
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
}

/** A bounded quote and the state fence it was prepared against. beginOperation spreads its fields onto the operation, so the reservation keeps them. */
export type StudioTrustedQuote = TrustedQuote & StudioOperationExtras;

export interface StudioAdmissionFacts {
 readonly accountId: string;
 readonly productionId: string;
 readonly operationClass: OperationClass;
 /** The class's owning station, whose budget the reservation also draws on. */
 readonly stationId: string;
 readonly catalog: ProviderCatalog;
 readonly nowDate: string;
 readonly cap: OperationCap;
 /** Credential metadata for each provider of the class that holds a valid record. A provider without one is absent. */
 readonly credentials: ReadonlyMap<string, { readonly revision: number; readonly state: string }>;
 readonly budgets: { readonly account: BudgetView; readonly production: BudgetView; readonly station: BudgetView };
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
 * metadata of its providers with the state the latest probe implies (L53), and the account, production and owning-station
 * budgets. The catalog is the one given, or the process catalog, and the date is the clock's.
 */
export async function loadStudioAdmissionFacts(db: StateDatabase, address: StudioAddress, operationClass: OperationClass, clock: () => number = Date.now, catalog: ProviderCatalog = loadProviderCatalog(), requestingStation?: string): Promise<StudioAdmissionFacts> {
 await studioProduction(db, address);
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
 const stationId = owningStation(operationClass, requestingStation);
 return {
  accountId: address.accountId,
  productionId: address.productionId,
  operationClass,
  stationId,
  catalog,
  nowDate: new Date(clock()).toISOString().slice(0, 10),
  cap: await capIn(db, address.accountId, operationClass),
  credentials,
  budgets: {
   account: budgetView(await budgets.getAccountBudget()),
   production: budgetView(await budgets.getProductionBudget(address.productionId)),
   station: budgetView(await budgets.getStationBudget(address.productionId, stationId)),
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
}

/**
 * The typed request for one model. A still names the plan's resolution and carries the reject reasons as steering.
 * A take carries the approved still as its start frame and the plan's frames, fps, duration and audio mode.
 */
export function studioGenerationRequest(input: StudioGenerationRequestInput): StudioGenerationRequest {
 const plan = planOf(input.state);
 const shot = shotOf(plan, input.shotId);
 const video = input.operationClass === "shot-video";
 if (video && shot.requirements.startFrame === "required" && input.startFrame === null) {
  throw new StudioControllerRefused("a generated take requires its approved still", [`${input.shotId} has no start frame`]);
 }
 if (!video && input.startFrame !== null) throw new StudioControllerRefused("a still takes no start frame", [input.shotId]);
 return {
  schemaVersion: 1,
  operationClass: input.operationClass,
  shotId: input.shotId,
  provider: input.model.provider,
  model: input.model.model,
  prompt: shot.prompt,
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
  requirements: input.requirements,
  catalog: { kind: "consulted", revision: facts.catalog.revision, entries, nowDate: facts.nowDate },
  credentials: [...facts.credentials].map(([provider, record]) => ({ provider, state: credentialStateOf(record.state) })),
  maxOperationMicroUsd: cap.maxOperationMicroUsd,
  budgets: { kind: "consulted", account: facts.budgets.account, production: facts.budgets.production, station: facts.budgets.station },
 };
 // Only permitted models are priced; a model the rule does not permit is excluded at its step without a quote.
 const quoteCandidates = candidates.filter((model) => rule.permitted.some((item) => item.provider === model.provider && item.model === model.model));
 return { status: "ready", draft: { input: draft, quoteCandidates } };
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

/**
 * The start frame and the reject steering of one step, read from the state the step is admitted against (L28, L21). A
 * resumed operation rebuilds its request from the same reads, so the request is the one the preparation made.
 */
export function studioStepInputs(context: StudioAdmissionContext, payload: StudioGenerateActionPayload): { readonly startFrame: StudioStartFrame | null; readonly steering: readonly string[] } {
 const attempts = studioShotAttempts({ state: context.state, run: context.run, review: context.review, policy: context.state.policy, shotId: payload.shotId });
 const counted = payload.artifact === "shot-still" ? attempts.still : attempts.take;
 const shot = shotOf(planOf(context.state), payload.shotId);
 let startFrame: StudioStartFrame | null = null;
 if (payload.operationClass === "shot-video" && shot.requirements.startFrame === "required") {
  const approved = approvedStartFrame(context.state, payload.shotId);
  if ("unavailable" in approved) throw new StudioControllerRefused(`a take of ${payload.shotId} needs its approved still`, [approved.unavailable]);
  startFrame = approved;
 }
 return { startFrame, steering: payload.artifact === "shot-still" ? counted.rejects.map((reject) => reject.reason) : [] };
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
interface PricedCandidate {
 readonly request: StudioGenerationRequest;
 readonly requestDigest: string;
 readonly transport: OperationTransport;
 readonly transportDigest: string;
 readonly handle: unknown;
 readonly endpointId: string;
}

/** What preparation fixes before the transaction. The quote and the dispatch check it against the live credential and cap. */
export interface PreparedStudioAdmission {
 readonly actionId: string;
 readonly operationClass: OperationClass;
 readonly payload: StudioGenerateActionPayload;
 readonly request: StudioGenerationRequest;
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

/**
 * Prepares one generation: reads the action, refuses a take whose input does not resolve, a stale input, a spent budget
 * or an admission ordinal that moved, and runs the selection in the order of L45. The selection first runs with no quotes
 * to find the eligible set. Each eligible candidate is prepared (credential-free) and then priced by the quote source with
 * its prepared request, under an authorization bound to the action's claim. The selection runs over the quotes. The chosen
 * candidate's own preparation is the one bound and dispatched. A held selection throws StudioAdmissionHeld with the
 * station and the candidates that held it.
 */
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
 const attempts = studioShotAttempts({ state: context.state, run: context.run, review: context.review, policy: context.state.policy, shotId: payload.shotId });
 const counted = payload.artifact === "shot-still" ? attempts.still : attempts.take;
 if (counted.inputDigest === null) throw new StudioControllerRefused(`the ${payload.artifact} input digest is unavailable`, counted.reasons);
 if (counted.inputDigest !== payload.inputDigest) throw new StudioControllerRefused("the input of this action moved after it was queued", [payload.logicalStepId]);
 if (counted.exhausted) throw new StudioControllerRefused(`the ${payload.artifact} attempt budget is used`, [`${counted.used} of ${counted.budget} used`]);

 const { startFrame, steering } = studioStepInputs(context, payload);

 const facts = await loadStudioAdmissionFacts(db, { accountId, productionId }, operationClass, clock, input.catalog?.());
 const plan = studioSelectionInput({ state: context.state, shotId: payload.shotId, operationClass, accountId, facts });
 if (plan.status === "held") throw new StudioAdmissionHeld(plan.reason, plan.detail);

 // L45: the eligible set is what the selection leaves when it is asked for quotes. Only those are prepared or priced.
 const unpriced = selectProvider({ ...plan.draft.input, quotes: [] });
 if (unpriced.status === "refused") throw new StudioControllerRefused(unpriced.detail, [unpriced.reason]);
 const eligible = unpriced.considered.filter((row) => row.excluded?.step === 7 && row.excluded.code === "no_quote");

 const priced = new Map<string, PricedCandidate>();
 const quotes: SelectionQuote[] = [];
 const holds: string[] = [];
 for (const row of eligible) {
  const candidate: ModelRef = { provider: row.provider, model: row.model };
  const route = studioRouteFor(candidate.provider, operationClass);
  if (route === null) continue;
  const request = studioGenerationRequest({ state: context.state, shotId: payload.shotId, operationClass, model: candidate, startFrame, steering });
  let ready: StudioPreparedTransport;
  try {
   ready = await input.transport.prepare(request);
   if (ready.operationClass !== operationClass) throw new StateConflict(`the prepared class ${ready.operationClass} does not match ${operationClass}`);
  } catch (error) {
   holds.push(`${candidate.provider}/${candidate.model}: ${error instanceof Error ? error.message : String(error)}`);
   continue;
  }
  const requestDigest = operationInputDigest(request as unknown as Json);
  const transportDigest = operationTransportDigest(ready.transport);
  const quoteRequest: Parameters<StudioQuoteSource["quote"]>[0] = {
   accountId,
   productionId,
   actionId,
   candidate,
   operationClass,
   request,
   prepared: ready,
   authorize: async (transport) => {
    if (input.lease === undefined) throw new StateConflict("a quote read needs the action's claim");
    await authorizeStudioQuoteRead(db, { accountId, productionId }, input.lease, operationClass, candidate.provider, transport, { clock, maxClockSkewMs: input.maxClockSkewMs ?? 0 });
   },
  };
  const quote = await input.quotes.quote(quoteRequest);
  if (quote === null) continue;
  quotes.push(quote);
  priced.set(`${candidate.provider}\u0000${candidate.model}`, { request, requestDigest, transport: ready.transport, transportDigest, handle: ready.handle, endpointId: route.endpointId });
 }

 const selection = selectProvider({ ...plan.draft.input, quotes });
 if (selection.status === "held") throw new StudioAdmissionHeld(selection.reason, [heldDetail(selection.considered, facts), ...holds].join("; "));
 if (selection.status === "refused") throw new StudioControllerRefused(selection.detail, [selection.reason]);
 if (selection.status !== "selected") throw new StudioControllerRefused("a studio generation selects one model, not a comparison", []);

 const chosen = selection.chosen;
 if (!BOUNDED_QUOTE_SOURCES.includes(chosen.quote.source)) throw new StudioAdmissionHeld("quote_unavailable", `the quote of ${chosen.provider}/${chosen.model} is ${chosen.quote.source}, which bounds no spend`);
 const bound = priced.get(`${chosen.provider}\u0000${chosen.model}`);
 if (bound === undefined) throw new StudioControllerRefused(`no priced preparation of ${chosen.provider}/${chosen.model}`, []);
 const credential = facts.credentials.get(chosen.provider);
 if (credential === undefined) throw new StudioControllerRefused(`no valid credential for ${chosen.provider}`, []);
 const ordinal = await nextStudioAdmissionOrdinal(db, accountId, { productionId, logicalStepId: payload.logicalStepId, inputBindingDigest: bound.requestDigest });
 if (ordinal !== payload.expectedOrdinal) throw new StudioControllerRefused("the admission ordinal moved after the action was queued", [`expected ${payload.expectedOrdinal}, now ${ordinal}`]);

 const fields = {
  operationClass,
  provider: chosen.provider,
  model: chosen.model,
  endpointId: bound.endpointId,
  quoteSource: chosen.quote.source,
  quoteRef: chosen.quote.ref,
  maximumMicros: chosen.quote.maximumMicroUsd,
  catalogRevision: facts.catalog.revision,
  requestDigest: bound.requestDigest,
  transportDigest: bound.transportDigest,
 };
 // Estimates never reach here: BOUNDED_QUOTE_SOURCES was checked above, so the quote is bounded by construction.
 const quote: StudioTrustedQuote = {
  ...fields,
  quoteDigest: studioQuoteDigest(fields),
  credentialRevision: credential.revision,
  quoteKind: "bounded",
  stationId: facts.stationId,
  studioFence: fence,
 };
 return { actionId, operationClass, payload, request: bound.request, requestDigest: bound.requestDigest, transport: bound.transport, transportDigest: bound.transportDigest, handle: bound.handle, chosen, quote, fence };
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
 function verifyCatalog(revision: string): void {
  if (catalog().revision !== revision) throw new StateConflict("provider catalog changed after the admission");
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
   verifyCatalog(prepared.quote.catalogRevision);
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
   if (operation.state !== "reserved") return; // consume: the issued permit already passed these checks (L18)
   if (operation.studioFence === undefined) throw new StateConflict("studio operation carries no state fence");
   await verifyFence(tx, operation.productionId, operation.studioFence, "it was reserved");
   verifyCatalog(operation.catalogRevision);
   await verifyStudioQuoteInTransaction(tx, accountId, bindingOf(operation, operation.productionId, operation.parentActionId), pricing, "dispatch", clock);
  },
  cost: async (tx, operation, evidenceDigest, kind) => {
   if (options.cost === undefined) throw new StateConflict("studio cost settlement is not implemented (E11)");
   return options.cost(tx, operation, evidenceDigest, kind);
  },
 };
}
