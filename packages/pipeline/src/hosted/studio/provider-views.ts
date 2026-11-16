/**
 * Read models of the provider, routing and cost surfaces (studio-application phase E, slice E12, decision L55). They back
 * the provider mock's Providers, Model catalog, Budgets, Shot routing, admission preview, Operations and Holds surfaces
 * (docs/plans/studio-application/provider-surfaces/README.md). Each view reads the records the engine already writes: the
 * credential and probe records, the verified tariffs, the quote evidence, the operations and their reservations, the
 * budgets, the class caps and the binding state. No view writes, and no view calls a vendor or a quote source. The
 * Evidence and Comparison surfaces wait (DISPATCH section 11).
 */
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { studioRouteFor } from "../../../../core/src/provider-endpoints.ts";
import type { StudioGateRelease } from "../../../../core/src/studio/gate-release.ts";
import { selectProvider, type ProviderSelection, type SelectionQuote } from "../../../../core/src/provider-selection.ts";
import type { ModelRef, SpendHoldReason } from "../../../../core/src/provider-vocabulary.ts";
import type { RoutingRecordRevision } from "../../../../core/src/routing-record.ts";
import { BudgetRepository, reservationPath, type Budget, type BudgetTarget, type Reservation } from "../budget-state.ts";
import { hostedCredentialDocumentId } from "../credential-identity.ts";
import { hostedActionPath, StateConflict, type Action, type Json, type StateDatabase } from "../production-state.ts";
import { hostedOperationPath, operationInputDigest, type ProviderOperation } from "../operation-state.ts";
import { ledgerAmounts, readOperationLedger } from "../operation-ledger.ts";
import { loadProviderCatalog, type ProviderCatalog } from "../provider-catalog.ts";
import { TariffRepository, tariffDigest } from "../tariff-state.ts";
import { approvedStartFrame, capIn, loadStudioAdmissionFacts, storedRoutingOf, studioGenerationRequest, studioSelectionInput, type StudioAdmissionFacts, type StudioOperationExtras } from "./admission.ts";
import { loadStudioBindingState } from "./controller.ts";
import { studioProduction, type StudioAddress } from "./controller-core.ts";
import { type StudioBindingState, type StudioGenerateActionPayload, type StudioPricing, type StudioStartFrame } from "./contract.ts";
import { STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "./kind.ts";
import { probeCredentialState, readProviderProbe, type ProbeCredentialState, type ProviderProbeRecord } from "./probe-record.ts";
import { studioQuoteEvidencePath, type StudioQuoteEvidence } from "./quotes.ts";

/** The operation classes the studio generates. The audio classes wait for their stations (Phase H). */
export const STUDIO_VIEW_CLASSES: readonly OperationClass[] = ["shot-still", "shot-video"];

/** The mock surface each view backs. Evidence and Comparison have no view yet (DISPATCH section 11). */
export const PROVIDER_SURFACE_VIEWS: Readonly<Record<string, string>> = {
 Providers: "studioProviderPanel",
 "Model catalog": "studioModelCatalog",
 Budgets: "studioBudgetPanel",
 "Shot contracts: routing": "studioShotRouting",
 "Admission preview (stills and takes)": "studioAdmissionPreview",
 Operations: "studioOperationLedger",
 Holds: "studioHolds",
};

export interface ViewOptions {
 readonly catalog?: ProviderCatalog;
 readonly clock: () => number;
}

export interface PreviewOptions extends ViewOptions {
 readonly release: StudioGateRelease | null;
 readonly pricing: StudioPricing;
 /** The station the reservation would draw on; the class's owning station when absent. */
 readonly station?: string;
}

export interface BudgetViewOptions extends ViewOptions {
 readonly stationIds: readonly string[];
}

/** The key state a provider's panel shows: the stored state, or failing when a probe fails at the current revision (L53). */
export type ProviderKeyState = "active" | "revoked" | "failing" | "missing";

export interface ProviderPanelRow {
 readonly provider: string;
 readonly credential: { readonly state: ProviderKeyState; readonly revision: number | null };
 readonly probe: { readonly result: ProviderProbeRecord["result"]; readonly credentialRevision: number; readonly httpStatus: number | null; readonly checkedAt: number } | null;
 readonly probeState: ProbeCredentialState;
 readonly models: readonly { readonly model: string; readonly operationClass: OperationClass }[];
}

export interface CatalogRow {
 readonly provider: string;
 readonly model: string;
 readonly operationClasses: readonly OperationClass[];
 readonly capabilities: unknown;
 readonly limits: unknown;
 readonly licence: unknown;
 readonly deprecation: unknown;
 readonly listPrice: unknown;
}

export interface BudgetRow {
 readonly target: BudgetTarget;
 readonly limitMicros: number;
 readonly reservedMicros: number;
 readonly spentMicros: number;
 readonly availableMicros: number;
 readonly breached: boolean;
 /** The settled operations that drew on this budget above their reserved maximum: the evidence of a breach. */
 readonly evidence: readonly string[];
}

export interface BudgetPanel {
 readonly account: BudgetRow | null;
 readonly production: BudgetRow | null;
 readonly stations: readonly BudgetRow[];
}

/** An operation is held only when its submission is unknown; the owner's write-off is its clearing act. */
export type LedgerHold = { readonly reason: "submission_unknown"; readonly clearedBy: "write_off" } | null;

export interface LedgerRow {
 readonly operationId: string;
 readonly logicalStepId: string;
 readonly shotId: string | null;
 readonly artifact: string | null;
 readonly ordinal: number;
 readonly operationClass: string;
 readonly createdAtMs: number | null;
 readonly provider: string;
 readonly model: string;
 readonly endpointId: string;
 readonly state: ProviderOperation["state"];
 readonly actionStatus: Action["status"] | null;
 readonly quoteSource: string | null;
 readonly quoteRef: string;
 readonly maximumMicros: number;
 readonly settledMicros: number | null;
 readonly basis: "pending" | "provisional" | "actual" | "write_off" | null;
 readonly spentMicros: number;
 readonly reservedMicros: number;
 readonly stationId: string | null;
 readonly overrun: boolean;
 readonly hold: LedgerHold;
}

export interface PreviewCandidate {
 readonly provider: string;
 readonly model: string;
 readonly endpointId: string | null;
 /** The bounded quote the candidate is priced at, or null: the preview shows it as priced at admission. */
 readonly quote: { readonly source: SelectionQuote["source"]; readonly maximumMicroUsd: number; readonly ref: string } | null;
}

/** A candidate the selection excludes before its quote, with the step and code that excluded it (the mock's "why not chosen"). */
export interface PreviewExclusion {
 readonly provider: string;
 readonly model: string;
 readonly step: number;
 readonly code: string;
}

/** The selection a preview shows: the process's own selection once every candidate is priced, else the unpriced ones. */
export type PreviewSelection = ProviderSelection | { readonly status: "priced_at_admission"; readonly unpriced: readonly string[] };

export interface PreviewBudget {
 readonly availableMicroUsd: number;
 readonly breached: boolean;
}

export type StudioAdmissionPreview =
 | { readonly status: "held"; readonly reason: SpendHoldReason; readonly detail: string }
 | {
  readonly status: "previewed";
  readonly shotId: string;
  readonly operationClass: OperationClass;
  readonly candidates: readonly PreviewCandidate[];
  readonly excluded: readonly PreviewExclusion[];
  readonly selection: PreviewSelection;
  readonly budgets: { readonly account: PreviewBudget; readonly production: PreviewBudget; readonly station: PreviewBudget | null };
 };

export interface StudioHold {
 readonly reason: "submission_unknown" | "budget_breached" | "credential_unavailable" | "spend_refused";
 readonly shotId: string | null;
 readonly subject: string;
 readonly detail: string;
 readonly clearedBy: "write_off" | "clear_breach" | "credential" | "set_limit";
}

export interface ShotRouting {
 readonly shotId: string;
 readonly stillSource: string;
 /** A shot the plan makes from a composite, or one that prohibits generated imagery, has no generator route. */
 readonly generatorRoute: "none" | "routed";
 readonly shotRecord: RoutingRecordRevision | null;
 readonly classRecords: Readonly<Record<string, RoutingRecordRevision | null>>;
 readonly previews: Readonly<Record<string, StudioAdmissionPreview>> | null;
}

/** Every operation a production admitted, with its reservation. */
export interface LedgerReadout {
 readonly rows: readonly LedgerRow[];
 readonly operations: ReadonlyMap<string, { readonly op: ProviderOperation; readonly reservation: Reservation | null }>;
}

/** An operation as the studio records it: the outbox fields, with the studio extras a quote adds (L42, L44). */
type StudioOperationRecord = ProviderOperation & Partial<StudioOperationExtras>;

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A generation action payload, checked for the fields these views read. */
function isGeneratePayload(value: unknown): value is StudioGenerateActionPayload {
 return isObject(value) && value["format"] === STUDIO_GENERATE_ACTION_FORMAT && typeof value["logicalStepId"] === "string" && typeof value["shotId"] === "string" && typeof value["artifact"] === "string";
}

/** The Providers surface: each provider's key state, its latest probe at the revision it names, and its studio models. */
export async function studioProviderPanel(db: StateDatabase, address: StudioAddress, options: ViewOptions): Promise<ProviderPanelRow[]> {
 const catalog = options.catalog ?? loadProviderCatalog();
 const rows: ProviderPanelRow[] = [];
 for (const provider of [...new Set(STUDIO_VIEW_CLASSES.flatMap((cls) => catalog.forClass(cls).map((entry) => entry.provider)))].sort()) {
  const record = await db.get<{ schema: number; revision: number; state: string }>(`providerCredentials/${hostedCredentialDocumentId(address.accountId, provider)}`);
  const stored = record !== null && record.schema === 1 && Number.isSafeInteger(record.revision) && record.revision >= 1 ? record : null;
  const probe = await readProviderProbe(db, address.accountId, provider);
  const probeState = probeCredentialState(probe, stored?.revision ?? 0);
  let state: ProviderKeyState = "missing";
  if (stored !== null && probeState === "failing" && stored.state === "active") state = "failing";
  else if (stored !== null && (stored.state === "active" || stored.state === "revoked")) state = stored.state;
  const models: { model: string; operationClass: OperationClass }[] = [];
  for (const cls of STUDIO_VIEW_CLASSES) {
   for (const entry of catalog.forClass(cls)) if (entry.provider === provider) models.push({ model: entry.model, operationClass: cls });
  }
  rows.push({
   provider,
   credential: { state, revision: stored?.revision ?? null },
   probe: probe === null ? null : { result: probe.result, credentialRevision: probe.credentialRevision, httpStatus: probe.httpStatus, checkedAt: probe.checkedAt },
   probeState,
   models,
  });
 }
 return rows;
}

/** The Model catalog surface: models as data, each fact as the catalog holds it, with the studio classes it serves. */
export function studioModelCatalog(options: ViewOptions): CatalogRow[] {
 const catalog = options.catalog ?? loadProviderCatalog();
 return catalog.entries.map((entry) => ({
  provider: entry.provider,
  model: entry.model,
  operationClasses: STUDIO_VIEW_CLASSES.filter((cls) => catalog.forClass(cls).some((item) => item.provider === entry.provider && item.model === entry.model)),
  capabilities: entry.capabilities,
  limits: entry.limits,
  licence: entry.licence,
  deprecation: entry.deprecation,
  listPrice: entry.listPrice,
 }));
}

/**
 * The amount a settlement recorded: the reservation's actual figure, else the provisional figure of a metered settlement
 * (its actual stays null until an invoice), else the operation's own figure. Null when nothing is settled.
 */
function settledMicrosOf(op: ProviderOperation, reservation: Reservation | null): number | null {
 if (reservation !== null && reservation.actualMicros !== null) return reservation.actualMicros;
 const accounting = reservation?.accounting;
 if (accounting !== undefined && "provisionalMicros" in accounting && typeof accounting.provisionalMicros === "number") return accounting.provisionalMicros;
 return op.actualMicros;
}

/** Reads the lasting index and each operation's accounting, including finished actions. */
export async function readStudioLedger(db: StateDatabase, address: StudioAddress): Promise<LedgerReadout> {
 const entries = await readOperationLedger(db, address.accountId, address.productionId);
 const records = await Promise.all(entries.map(async (entry) => {
  const [op, reservation, action] = await Promise.all([
   db.get<ProviderOperation>(hostedOperationPath(address.accountId, entry.operationId)),
   db.get<Reservation>(reservationPath(address.accountId, entry.operationId)),
   db.get<Action>(hostedActionPath(address.accountId, entry.actionId)),
  ]);
  if (op === null || op.id !== entry.operationId || op.productionId !== address.productionId || op.parentActionId !== entry.actionId) {
   throw new StateConflict("operation ledger entry does not match its operation");
  }
  if (reservation !== null && (reservation.actionId !== entry.operationId || reservation.productionId !== address.productionId)) {
   throw new StateConflict("operation ledger entry does not match its reservation");
  }
  if (action !== null && (action.id !== entry.actionId || action.productionId !== address.productionId)) {
   throw new StateConflict("operation ledger entry does not match its action");
  }
  const payload = action?.kind === STUDIO_GENERATE_ACTION_KIND && isGeneratePayload(action.payload) ? action.payload : null;
  const amounts = reservation === null ? { spentMicros: 0, reservedMicros: 0 } : ledgerAmounts(reservation);
  const basis: LedgerRow["basis"] = reservation === null ? null
   : reservation.status === "reserved" ? "pending"
   : reservation.accounting?.basis === "metered_list_price" ? "provisional"
   : reservation.accounting?.basis === "owner_write_off" ? "write_off" : "actual";
  const studio: StudioOperationRecord = op;
  const settled = settledMicrosOf(op, reservation);
  const row: LedgerRow = {
   operationId: entry.operationId, logicalStepId: op.logicalStepId,
   shotId: payload?.shotId ?? null, artifact: payload?.artifact ?? null,
   ordinal: op.admissionOrdinal ?? 0, operationClass: entry.operationClass, createdAtMs: entry.createdAtMs,
   provider: op.provider, model: op.model, endpointId: studio.endpointId ?? op.provider, state: op.state, actionStatus: action?.status ?? null,
   quoteSource: op.quoteSource ?? null, quoteRef: studio.quoteRef ?? "", maximumMicros: op.maximumMicros,
   settledMicros: settled, basis, ...amounts, stationId: entry.stationId,
   overrun: reservation !== null && reservation.status === "settled" && settled !== null && settled > reservation.maximumMicros,
   hold: op.state === "unknown" ? { reason: "submission_unknown", clearedBy: "write_off" } : null,
  };
  return { row, op, reservation };
 }));
 return {
  rows: records.map(({ row }) => row),
  operations: new Map(records.map(({ row, op, reservation }) => [row.operationId, { op, reservation }])),
 };
}

/** The Operations surface: each admitted operation with its endpoint, state, quote source, maximum, settled amount, basis and hold. */
export async function studioOperationLedger(db: StateDatabase, address: StudioAddress): Promise<LedgerRow[]> {
 return [...(await readStudioLedger(db, address)).rows];
}

function budgetRow(target: BudgetTarget, budget: Budget | null, evidence: readonly string[]): BudgetRow | null {
 if (budget === null) return null;
 return {
  target,
  limitMicros: budget.limitMicros,
  reservedMicros: budget.reservedMicros,
  spentMicros: budget.spentMicros,
  availableMicros: Math.max(0, budget.limitMicros - budget.spentMicros - budget.reservedMicros),
  breached: budget.breached,
  evidence: budget.breached ? evidence : [],
 };
}

/**
 * The Budgets surface: the account, production and station budgets from integer micro-USD, and a breached budget with the
 * settled operations that drew on it above their reserved maximum (the evidence the owner's clearance reads).
 */
export async function studioBudgetPanel(db: StateDatabase, address: StudioAddress, options: BudgetViewOptions): Promise<BudgetPanel> {
 const budgets = new BudgetRepository(db, address.accountId);
 const overruns = (await readStudioLedger(db, address)).rows.filter((row) => row.overrun);
 const stations: BudgetRow[] = [];
 for (const stationId of options.stationIds) {
  const row = budgetRow(
   { kind: "station", productionId: address.productionId, stationId },
   await budgets.getStationBudget(address.productionId, stationId),
   overruns.filter((item) => item.stationId === stationId).map((item) => item.operationId),
  );
  if (row !== null) stations.push(row);
 }
 const every = overruns.map((item) => item.operationId);
 return {
  account: budgetRow({ kind: "account" }, await budgets.getAccountBudget(), every),
  production: budgetRow({ kind: "production", productionId: address.productionId }, await budgets.getProductionBudget(address.productionId), every),
  stations,
 };
}

/**
 * The Holds surface: an unknown submission, a breached budget, an unavailable credential and an unset class cap, each with
 * the one action that clears it. A credential that is active and not failing holds nothing.
 */
export async function studioHolds(db: StateDatabase, address: StudioAddress, options: BudgetViewOptions): Promise<StudioHold[]> {
 const holds: StudioHold[] = [];
 for (const row of (await readStudioLedger(db, address)).rows) {
  if (row.hold === null) continue;
  holds.push({ reason: row.hold.reason, shotId: row.shotId, subject: row.operationId, detail: `${row.provider}/${row.model} submission is unknown and is never sent again`, clearedBy: row.hold.clearedBy });
 }
 const budgets = await studioBudgetPanel(db, address, options);
 for (const budget of [budgets.account, budgets.production, ...budgets.stations]) {
  if (budget === null || !budget.breached) continue;
  const subject = budget.target.kind === "station" ? `station ${budget.target.stationId}` : budget.target.kind;
  holds.push({ reason: "budget_breached", shotId: null, subject, detail: `breached by ${budget.evidence.length} settled operation(s)`, clearedBy: "clear_breach" });
 }
 for (const provider of await studioProviderPanel(db, address, options)) {
  if (provider.credential.state !== "active") holds.push({ reason: "credential_unavailable", shotId: null, subject: provider.provider, detail: `credential is ${provider.credential.state}`, clearedBy: "credential" });
 }
 const catalog = options.catalog ?? loadProviderCatalog();
 for (const cls of STUDIO_VIEW_CLASSES) {
  if (catalog.forClass(cls).length === 0) continue;
  if ((await capIn(db, address.accountId, cls)).kind === "unset") holds.push({ reason: "spend_refused", shotId: null, subject: cls, detail: `no operation cap is set for ${cls}`, clearedBy: "set_limit" });
 }
 return holds;
}

/** The provider's latest bounded quote evidence for this request, from an operation this production admitted under it (L55). */
async function providerQuoteFor(db: StateDatabase, address: StudioAddress, ledger: LedgerReadout, candidate: ModelRef, requestDigest: string, options: PreviewOptions): Promise<SelectionQuote | null> {
 if (options.pricing.quoteMaxAgeMs === null) return null;
 let latest: { readonly evidence: StudioQuoteEvidence; readonly ref: string } | null = null;
 for (const { op } of ledger.operations.values()) {
  const studio: StudioOperationRecord = op;
  if (op.quoteSource !== "provider_quote" || op.provider !== candidate.provider || op.model !== candidate.model || op.requestDigest !== requestDigest || !studio.quoteRef) continue;
  const evidence = await db.get<StudioQuoteEvidence>(studioQuoteEvidencePath(address.accountId, studio.quoteRef));
  if (evidence === null || evidence.accountId !== address.accountId) continue;
  if (latest === null || evidence.observedAtMs > latest.evidence.observedAtMs) latest = { evidence, ref: studio.quoteRef };
 }
 if (latest === null || options.clock() - latest.evidence.observedAtMs > options.pricing.quoteMaxAgeMs) return null;
 return { provider: candidate.provider, model: candidate.model, ref: latest.ref, accountId: address.accountId, maximumMicroUsd: latest.evidence.maximumMicros, source: "provider_quote", current: true };
}

/** The attested quote of a route: the verified tariff for its endpoint and model (L42). Null when no tariff verifies. */
async function attestedQuoteFor(db: StateDatabase, address: StudioAddress, endpointId: string, candidate: ModelRef, options: PreviewOptions): Promise<SelectionQuote | null> {
 const tariffs = new TariffRepository(db, address.accountId, options.pricing.trustedTariffKeys, options.clock);
 try {
  const signed = await db.transaction((tx) => tariffs.currentInTransaction(tx, endpointId, candidate.model));
  return { provider: candidate.provider, model: candidate.model, ref: tariffDigest(signed), accountId: address.accountId, maximumMicroUsd: signed.statement.maximumMicros, source: "attested", current: true };
 } catch (error) {
  if (error instanceof StateConflict) return null;
  throw error;
 }
}

/** The request digest the candidate's request carries with no steering, or null when the request cannot be formed. */
function requestDigestFor(state: StudioBindingState, shotId: string, operationClass: OperationClass, candidate: ModelRef): string | null {
 let startFrame: StudioStartFrame | null = null;
 if (operationClass === "shot-video") {
  const frame = approvedStartFrame(state, shotId);
  if ("unavailable" in frame) return null;
  startFrame = frame;
 }
 try {
  return operationInputDigest(studioGenerationRequest({ state, shotId, operationClass, model: candidate, startFrame, steering: [] }) as unknown as Json);
 } catch {
  return null;
 }
}

/**
 * The admission preview of one shot and class (the still round or one take): the selection that would run, the candidates
 * and their bounded quotes, and the budgets it would draw on. A class with no cap, no route, no credential or no budget is
 * held with its reason, as admission holds it. Prices come from verified tariffs and from this production's own quote
 * evidence; any other candidate is shown as priced at admission. Nothing is reserved and no vendor is asked.
 */
export async function studioAdmissionPreview(db: StateDatabase, address: StudioAddress, shotId: string, operationClass: OperationClass, options: PreviewOptions): Promise<StudioAdmissionPreview> {
 const catalog = options.catalog ?? loadProviderCatalog();
 await studioProduction(db, address);
 const state = await loadStudioBindingState(db, address, options.release);
 const facts: StudioAdmissionFacts = await loadStudioAdmissionFacts(db, address, operationClass, options.clock, catalog, options.station);
 const plan = studioSelectionInput({ state, shotId, operationClass, accountId: address.accountId, facts });
 if (plan.status === "held") return { status: "held", reason: plan.reason, detail: plan.detail };
 // L45: the eligible set is what the selection leaves when it is asked for quotes. Only those are priced.
 const unquoted = selectProvider({ ...plan.draft.input, quotes: [] });
 if (unquoted.status === "refused") return { status: "held", reason: "route_unavailable", detail: unquoted.detail };
 const eligible = unquoted.considered.filter((row) => row.excluded?.step === 7 && row.excluded.code === "no_quote");
 const excluded = unquoted.considered.flatMap((row) => (row.excluded === undefined || (row.excluded.step === 7 && row.excluded.code === "no_quote") ? [] : [{ provider: row.provider, model: row.model, step: row.excluded.step, code: row.excluded.code }]));
 const ledger = await readStudioLedger(db, address);
 const quotes: SelectionQuote[] = [];
 const candidates: PreviewCandidate[] = [];
 for (const row of eligible) {
  const model: ModelRef = { provider: row.provider, model: row.model };
  const route = studioRouteFor(model.provider, operationClass);
  const digest = requestDigestFor(state, shotId, operationClass, model);
  const attested = route === null ? null : await attestedQuoteFor(db, address, route.endpointId, model, options);
  const quote = attested ?? (digest === null ? null : await providerQuoteFor(db, address, ledger, model, digest, options));
  if (quote !== null) quotes.push(quote);
  candidates.push({ provider: model.provider, model: model.model, endpointId: route?.endpointId ?? null, quote: quote === null ? null : { source: quote.source, maximumMicroUsd: quote.maximumMicroUsd, ref: quote.ref } });
 }
 const awaiting = candidates.filter((candidate) => candidate.quote === null).map((candidate) => `${candidate.provider}/${candidate.model}`);
 return {
  status: "previewed",
  shotId,
  operationClass,
  candidates,
  excluded,
  selection: awaiting.length === 0 ? selectProvider({ ...plan.draft.input, quotes }) : { status: "priced_at_admission", unpriced: awaiting },
  budgets: {
   account: { availableMicroUsd: facts.budgets.account.availableMicroUsd, breached: facts.budgets.account.breached },
   production: { availableMicroUsd: facts.budgets.production.availableMicroUsd, breached: facts.budgets.production.breached },
   station: facts.budgets.station === undefined ? null : { availableMicroUsd: facts.budgets.station.availableMicroUsd, breached: facts.budgets.station.breached },
  },
 };
}

/**
 * The Shot contracts routing surface: the shot's routing record beside its class records, and the admission preview of its
 * still and of its take. A shot the plan makes from a composite, or that prohibits generated imagery, has no generator
 * route and no preview.
 */
export async function studioShotRouting(db: StateDatabase, address: StudioAddress, shotId: string, options: PreviewOptions): Promise<ShotRouting> {
 const state = await loadStudioBindingState(db, address, options.release);
 if (!state.plan.ok) throw new StateConflict("the production plan does not compile");
 const shot = state.plan.plan.shots.find((item) => item.id === shotId);
 if (shot === undefined) throw new StateConflict(`the plan has no shot ${shotId}`);
 const prohibited = state.plan.plan.prohibitions.some((item) => item.kind === "generated_imagery" && (item.scope === "production" || item.shotId === shotId));
 const generated = shot.stillSource === "generated" && !prohibited;
 const classRecords: Record<string, RoutingRecordRevision | null> = {};
 for (const cls of STUDIO_VIEW_CLASSES) classRecords[cls] = await storedRoutingOf(db, address, `routing/class/${cls}`);
 let previews: Record<string, StudioAdmissionPreview> | null = null;
 if (generated) {
  previews = {};
  for (const cls of STUDIO_VIEW_CLASSES) previews[cls] = await studioAdmissionPreview(db, address, shotId, cls, options);
 }
 return {
  shotId,
  stillSource: shot.stillSource,
  generatorRoute: generated ? "routed" : "none",
  shotRecord: await storedRoutingOf(db, address, `routing/shot/${shotId}`),
  classRecords,
  previews,
 };
}
