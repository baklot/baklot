import { operationCapFor, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { StudioAgentWorkIndex, StudioAgentWorkOpen, StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { validateStudioRevision } from "../../../../core/src/studio/revision.ts";
import { productionBudgetPath, reservationPath, stationBudgetPath, validateReservationBudgetKind, type Budget, type Reservation } from "../budget-state.ts";
import { validateAccountedOperation } from "../operation-accounting.ts";
import { readOperationLedger, ledgerAmounts } from "../operation-ledger.ts";
import { readOperationClassSettingsInTransaction } from "../operation-class-settings.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { hostedActionId } from "../controller.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { readStudioActJournal } from "./act-journal-store.ts";
import { studioActionSetRecorder, studioActionSetsHold, type StudioActionSetFact } from "./action-fence.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import { readAgentExecutor, type AgentExecutorChoice } from "./agent-executor.ts";
import { readStudioCallBudget, studioCallBudgetId, studioShotInstrumentStep } from "./call-budget.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import type { StudioAgentAct, StudioAgentContinuationPreview } from "./agent-work.ts";
import { agentWorkOpenFits, effectiveAgentExecutor, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "./agent-records.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioHeadPath, type StudioCompileFailure, type StudioGateActionPayload, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioShotAcceptance, studioShotAcceptanceDigest, studioShotAcceptedWorkIdentity } from "./shot-acceptance.ts";
import type { StudioResumeShotAcceptance } from "./resume-hold.ts";
import { readStudioHoldFollowOn } from "./follow-on.ts";
import { STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { parseStudioGateActionPayload } from "./held-gates.ts";
import { parseStudioIndex, studioIndexPath } from "./production-index.ts";
import { studioOutstandingWire } from "./outstanding-wire.ts";
import type { StudioRendererWaitProjection } from "./generation.ts";
import type { StudioIntentContinuationProjection } from "./loop.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { readStudioRendererWait } from "./renderer-wait.ts";
import { STUDIO_RESUME_APPROVAL_READ_LIMIT, STUDIO_RESUME_MANIFEST_MAX_BYTES, STUDIO_RESUME_MANIFEST_MAX_ENTRIES, readStudioResumeAct, readStudioResumeBalance, readStudioResumeHold, readStudioWorkFence, studioResumeActPath, studioResumeBalancePath, studioResumeHoldPath, type StudioResumeAgent, type StudioResumeAfterWork, type StudioResumeApprovalRead, type StudioResumeBalance, type StudioResumeGate, type StudioResumeHold, type StudioResumeIntent, type StudioResumeItem, type StudioResumeJournal, type StudioResumeRefusalCode, type StudioResumeRenderer, type StudioResumeView } from "./resume-hold.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";
import { readStudioAfterWork } from "./work-index.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";
import { hasPendingReviewNotices } from "./review-notice-record.ts";
import { readStudioStudyRequest, readStudioStudyRequests, studioStudyRequestPath, type StudioStudyRequest } from "./study-request.ts";
import type { StudioStudyContinuation } from "./study-work.ts";
import { STUDIO_ACT_JOURNAL_OWNER_RESERVE } from "./act-journal-store.ts";
import { STUDIO_AFTER_WORK_LIMIT } from "./work-index.ts";
import { STUDIO_RESUME_DEFERRAL_FAILURE_LIMIT, STUDIO_RESUME_STUDY_LIMIT, type StudioResumeDeferral, type StudioResumeStudy } from "./resume-hold.ts";
import { prepareStudioDeliveryContinuation, studioDeliveryResumePath, type StudioDeliveryContinuation, type StudioDeliveryResumeRecord } from "./delivery/resume.ts";

export class StudioResumeRefused extends Error {
  readonly links: readonly { readonly text: string; readonly path: string }[];
  constructor(readonly code: StudioResumeRefusalCode | "not_found", message: string, links: readonly { readonly text: string; readonly path: string }[] = []) {
    super(message);
    this.name = "StudioResumeRefused";
    this.links = links;
  }
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const digest = /^sha256:[0-9a-f]{64}$/;
const money = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);

function owner(address: StudioAddress, person: StudioPerson): void {
  if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioResumeRefused("not_found", "Production not found.");
}
function limitsLink(address: StudioAddress): readonly { readonly text: string; readonly path: string }[] {
  return [{ text: "Review limits", path: `/account/limits?${new URLSearchParams({ productionId: address.productionId })}` }];
}

function refusal(address: StudioAddress, code: StudioResumeRefusalCode, message?: string): StudioResumeRefused {
  const messages: Record<StudioResumeRefusalCode, string> = {
    archived: "Restore this production before reviewing its waiting work.",
    not_paused: "This production is not paused.",
    hold_changed: "The production's hold changed. Review its waiting work before resuming.",
    preview_changed: "Waiting work or limits changed. Review the updated information before resuming.",
    budget_unavailable: "The current Studio limits do not allow this work to start.",
    unresolved_work: "Some earlier work could not be verified. Resolve it before resuming.",
  };
  const productionPath = `/studio/${encodeURIComponent(address.productionId)}`;
  const links = code === "budget_unavailable" ? limitsLink(address)
    : code === "hold_changed" || code === "preview_changed"
      ? [{ text: "Review waiting work", path: `${productionPath}/resume` }]
      : [{ text: "Open the production", path: productionPath }];
  return new StudioResumeRefused(code, message ?? messages[code], links);
}
function validBudget(value: unknown): value is Budget {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const b = value as Budget;
  return money(b.limitMicros) && money(b.reservedMicros) && money(b.spentMicros) && typeof b.breached === "boolean"
    && (b.revision === undefined || money(b.revision)) && Number.isSafeInteger(b.spentMicros + b.reservedMicros);
}
function room(budget: Budget): number {
  return Math.max(0, budget.limitMicros - budget.spentMicros - budget.reservedMicros);
}
function accountListed(value: unknown, productionId: string): boolean {
  if (value === null) return false;
  try { return parseStudioIndex(value).some((entry) => entry.productionId === productionId); }
  catch { throw new StateConflict("invalid studio production index"); }
}
function stageLabel(stageId: string | null): string {
  return stageId === null ? "Production" : loadStudioStageRegistry().inPhaseOrder.find((stage) => stage.id === stageId)?.label ?? stageId;
}
/** Text the release stores is bounded like every manifest text: not empty and at most 500 bytes, cut on a code point. */
function deferralText(value: unknown, fallback: string): string {
  let points = [...(typeof value === "string" && value.trim() !== "" ? value.trim() : fallback)];
  while (Buffer.byteLength(points.join(""), "utf8") > 500) points = points.slice(0, Math.max(1, Math.floor(points.length * 0.9)));
  return points.join("");
}
/** The compiler's own findings, the first few, each naming its document and its reason. */
function deferralOf(failures: readonly StudioCompileFailure[], sharedEditable: boolean): StudioResumeDeferral {
  return {
    failures: failures.slice(0, STUDIO_RESUME_DEFERRAL_FAILURE_LIMIT).map((failure) => ({
      artifactId: typeof failure.artifactId === "string" && failure.artifactId.trim() !== "" ? deferralText(failure.artifactId, "") : null,
      field: deferralText(failure.field, "the plan"), reason: deferralText(failure.reason, "the compiler gave no reason"),
    })),
    omitted: Math.max(0, failures.length - STUDIO_RESUME_DEFERRAL_FAILURE_LIMIT), sharedEditable,
  };
}
const DEFERRAL_SENTENCE = " Resuming without the plan update starts nothing and keeps all of this waiting work held. Once the production is resumed you can correct the documents named here; then pause and resume it again to apply the corrected plan.";
interface WorkRow {
  readonly item: StudioResumeItem;
  readonly stageId: string | null;
  readonly operationClass: OperationClass | null;
}
interface ResumeSnapshot {
  readonly view: StudioResumeView;
  readonly hold: StudioResumeHold;
  readonly instrumentGates: readonly StudioResumeGate[];
  readonly journal: readonly StudioResumeJournal[];
  readonly afterWork: readonly StudioResumeAfterWork[];
  readonly rendererWaits: readonly StudioResumeRenderer[];
  readonly agentWork: readonly StudioResumeAgent[];
  readonly intent: StudioResumeIntent;
  readonly approvalReads: readonly StudioResumeApprovalRead[];
  readonly studies: readonly StudioResumeStudy[];
  readonly shotAcceptances: readonly StudioResumeShotAcceptance[];
  readonly delivery: StudioDeliveryContinuation["entries"];
  readonly executor: AgentExecutorChoice;
  readonly agentIndex: StudioAgentWorkIndex;
  readonly accountOpen: StudioAgentWorkOpen;
  readonly agentRecords: readonly (StudioAgentWorkRecord | null)[];
  readonly hasMeteredWork: boolean;
}
interface PreparedResumeSnapshot {
  readonly production: Production;
  readonly actions: readonly Action[];
  readonly journalDigest: string;
  readonly agentEffects: readonly { readonly key: string; readonly projection: StudioAgentContinuationPreview }[];
  readonly gateProjection: StudioAgentContinuationPreview | null;
  readonly waitDigest: string;
  readonly rendererEffects: readonly { readonly key: string; readonly projection: StudioRendererWaitProjection }[];
  readonly intentProjection: StudioIntentContinuationProjection;
  readonly afterWorkDigest: string;
  readonly studyEffects: readonly { readonly request: StudioStudyRequest; readonly projection: StudioStudyContinuation | null; readonly order: readonly { readonly logicalStepId: string; readonly inputDigest: string }[] | null }[];
  readonly studyRequestsDigest: string;
  readonly delivery: StudioDeliveryContinuation;
  readonly actionFacts?: readonly StudioActionSetFact[];
}

/** Pending paid Shot list checks require every preview action query to be fenced in the Resume transaction. */
async function prepareSnapshot(rt: StudioRuntime, address: StudioAddress): Promise<PreparedResumeSnapshot> {
  const original = rt.db;
  const production = await original.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || production.id !== address.productionId) throw new StudioResumeRefused("not_found", "Production not found.");
  const journal = await readStudioActJournal(original, address);
  let needsActionFence = false;
  for (const entry of Object.values(journal?.entries ?? {})) {
    if (entry.act.kind !== "version" || entry.act.stageId !== "shot-plan") continue;
    const raw = await original.get<unknown>(studioArtifactRevisionPath(address.accountId, address.productionId, entry.act.artifactId, entry.act.revision));
    const revision = validateStudioRevision(raw);
    if (!revision.valid) { needsActionFence = true; continue; }
    if (revision.value.origin !== "agent_proposal" || revision.value.proposalId === undefined) continue;
    const acceptance = await readStudioShotAcceptance(original, address, revision.value.proposalId);
    if (acceptance?.state === "pending" && acceptance.slots?.some((slot) => slot.kind === "gate_instrument")) needsActionFence = true;
  }
  const recorder = needsActionFence ? studioActionSetRecorder(address) : null;
  if (recorder !== null) {
    const observed: StateDatabase = {
      get: original.get.bind(original),
      async listActions(accountKey, productionId) {
        const actions = await original.listActions(accountKey, productionId);
        try { recorder.record(accountKey, productionId, actions); }
        catch { throw new StateConflict("resume snapshot moved"); }
        return actions;
      },
      transaction: original.transaction.bind(original),
    };
    rt = { ...rt, db: studioRecordingsThrough(observed, original) };
  }
  const actions = await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId);
  if (actions.some((action) => typeof action.id !== "string" || action.id.length === 0 || Buffer.byteLength(action.id, "utf8") > 500)
    || new Set(actions.map((action) => action.id)).size !== actions.length) throw refusal(address, "unresolved_work");
  const acts = Object.values(journal?.entries ?? {}).filter((entry) =>
    entry.act.kind !== "proposal_accepted" && entry.act.kind !== "plan_assessed" && entry.act.kind !== "retry");
  const agentEffects: { key: string; projection: StudioAgentContinuationPreview }[] = [];
  const hasAgentGate = actions.some((action) => action.kind === STUDIO_GATE_ACTION_KIND
    && typeof action.payload === "object" && action.payload !== null && !Array.isArray(action.payload) && action.payload.authority === "agent");
  let gateProjection: StudioAgentContinuationPreview | null = null;
  if (acts.length > 0 || hasAgentGate) {
    // The agent-work graph reads the journal; defer it to avoid a module initialization cycle.
    const { prepareStudioAgentContinuation } = await import("./agent-work.ts");
    const tasks = loadStudioAgentTasks();
    for (const entry of acts) {
      const projection = await prepareStudioAgentContinuation(rt, address, entry.act as StudioAgentAct, (stageId) => tasks[stageId]);
      agentEffects.push({ key: entry.key, projection });
    }
    if (hasAgentGate) gateProjection = await prepareStudioAgentContinuation(rt, address, null, (stageId) => tasks[stageId]);
  }
  const waits = await readStudioRendererWait(rt.db, address);
  const rendererEffects: { key: string; projection: StudioRendererWaitProjection }[] = [];
  if (waits.length > 0) {
    // Generation imports the journal's controller graph; defer this read-only selector to avoid its initialization cycle.
    const { prepareStudioRendererWait } = await import("./generation.ts");
    for (const wait of waits) {
      const projection = await prepareStudioRendererWait(rt.db, address, wait, {
        release: rt.release ?? STUDIO_GATE_RELEASE(), ...(rt.clock === undefined ? {} : { clock: rt.clock }),
      });
      rendererEffects.push({ key: wait.logicalStepId, projection });
    }
  }
  const afterWork = await readStudioAfterWork(rt.db, address);
  // Intent advancement imports the journal graph; defer its read-only selector to avoid an initialization cycle.
  const { prepareStudioIntentContinuation } = await import("./loop.ts");
  let intentProjection: StudioIntentContinuationProjection;
  try {
    intentProjection = await prepareStudioIntentContinuation(rt, address);
  } catch (error) {
    if (error instanceof StateConflict && error.message === "intent preview moved") throw new StateConflict("resume snapshot moved");
    throw error;
  }
  const studyRequests = await readStudioStudyRequests(rt.db, address);
  const studyEffects: { readonly request: StudioStudyRequest; readonly projection: StudioStudyContinuation | null; readonly order: readonly { readonly logicalStepId: string; readonly inputDigest: string }[] | null }[] = [];
  if (studyRequests.some((request) => request.state !== "complete")) {
    // The study engine loads on demand, as the other read-only selectors here do, to keep the front-door closure clean.
    const { prepareStudioStudyContinuation } = await import("./study-work.ts");
    // The sweep walks each plan in its own order, so a named prefix must follow that order, not the projection's identity sort.
    const { planStudioStudies } = await import("./intent-generation.ts");
    for (const request of studyRequests) {
      if (request.state === "complete") continue;
      const projection = await prepareStudioStudyContinuation(rt, address, request);
      const plan = projection?.availability === "ready" ? await planStudioStudies(rt, address, request.stageId, { preview: true }) : null;
      const order = plan?.kind === "jobs" ? plan.jobs.slice(0, projection?.jobs.length).map(({ logicalStepId, inputDigest }) => ({ logicalStepId, inputDigest })) : null;
      studyEffects.push({ request, projection, order });
    }
  }
  const delivery = await prepareStudioDeliveryContinuation(rt, address);
  return {
    production, actions, journalDigest: studioDigest(journal), agentEffects, gateProjection, waitDigest: studioDigest(waits), rendererEffects,
    intentProjection, afterWorkDigest: studioDigest(afterWork), studyEffects, studyRequestsDigest: studioDigest(studyRequests), delivery,
    ...(recorder === null ? {} : { actionFacts: recorder.facts() }),
  };
}

/** Reads all authoritative inputs in one transaction; never contacts a provider or writes. */
async function snapshotInTransaction(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, prepared: PreparedResumeSnapshot): Promise<ResumeSnapshot> {
  if (prepared.actionFacts !== undefined) {
    const status = await studioActionSetsHold(tx, prepared.actionFacts);
    if (status === "unsupported") throw refusal(address, "unresolved_work");
    if (status === "moved") throw new StateConflict("resume snapshot moved");
  }
  const [index, production, fence, hold, rawTitle, budget, executor, settings, agentIndex, accountOpen, waits, journal, afterWork, head, plan] = await Promise.all([
    tx.get<unknown>(studioIndexPath(address.accountId)), tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    readStudioWorkFence(tx, address), readStudioResumeHold(tx, address), tx.get<unknown>(studioTitlePath(address.accountId, address.productionId)),
    tx.get<unknown>(productionBudgetPath(address.accountId, address.productionId)), readAgentExecutor(tx, address.accountId),
    readOperationClassSettingsInTransaction(tx, address.accountId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId),
    readStudioRendererWait(tx, address), readStudioActJournal(tx, address), readStudioAfterWork(tx, address),
    tx.get<unknown>(studioHeadPath(address.accountId, address.productionId)),
    tx.get<unknown>(studioArtifactPointerPath(address.accountId, address.productionId, "production-plan")),
  ]);
  if (!accountListed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioResumeRefused("not_found", "Production not found.");
  if (fence.state === "archived") throw refusal(address, "archived");
  if (fence.state !== "paused" || hold === null || hold.state !== "held") throw refusal(address, "not_paused");
  if (!Number.isSafeInteger(production.revision) || production.revision < 0 || production.revision !== prepared.production.revision) throw new StateConflict("resume snapshot moved");
  if (studioDigest(await readStudioStudyRequests(tx, address)) !== prepared.studyRequestsDigest) throw new StateConflict("resume snapshot moved");
  if (studioDigest(journal) !== prepared.journalDigest) throw new StateConflict("resume snapshot moved");
  for (const item of prepared.agentEffects) if (!await item.projection.revalidate(tx)) throw new StateConflict("resume snapshot moved");
  if (prepared.gateProjection !== null && !await prepared.gateProjection.revalidate(tx)) throw new StateConflict("resume snapshot moved");
  if (studioDigest(waits) !== prepared.waitDigest) throw new StateConflict("resume snapshot moved");
  for (const item of prepared.rendererEffects) if (!await item.projection.revalidate(tx)) throw new StateConflict("resume snapshot moved");
  if (studioDigest(afterWork) !== prepared.afterWorkDigest) throw new StateConflict("resume snapshot moved");
  if (!await prepared.intentProjection.revalidate(tx)) throw new StateConflict("resume snapshot moved");
  if (!await prepared.delivery.revalidate(tx)) throw new StateConflict("resume snapshot moved");
  if (!validBudget(budget)) throw refusal(address, "budget_unavailable");
  if (rawTitle === null) throw refusal(address, "unresolved_work");
  let title: string;
  try { title = parseStudioTitle(rawTitle); } catch { throw refusal(address, "unresolved_work"); }
  const stages = loadStudioStageRegistry().inPhaseOrder;
  const [actions, agentRecords, stageBudgets, ledger] = await Promise.all([
    Promise.all(prepared.actions.map((action) => tx.get<Action>(hostedActionPath(address.accountId, action.id)))),
    Promise.all(agentIndex.open.map((entry) => readAgentWork(tx, address, entry.workId))),
    Promise.all(stages.map((stage) => tx.get<unknown>(stationBudgetPath(address.accountId, address.productionId, stage.id)))),
    readOperationLedger(tx, address.accountId, address.productionId),
  ]);
  const obligationIds = Object.keys(afterWork?.obligations ?? {});
  const [waitActions, obligationActions, operations, reservations] = await Promise.all([
    Promise.all(waits.map((wait) => tx.get<Action>(hostedActionPath(address.accountId, wait.actionId)))),
    Promise.all(obligationIds.map((id) => tx.get<Action>(hostedActionPath(address.accountId, id)))),
    Promise.all(ledger.map((entry) => tx.get<ProviderOperation>(hostedOperationPath(address.accountId, entry.operationId)))),
    Promise.all(ledger.map((entry) => tx.get<Reservation>(reservationPath(address.accountId, entry.operationId)))),
  ]);
  let unresolved = budget.reservedMicros > 0;
  let ledgerSpent = 0, ledgerReserved = 0;
  const releaseTotals = new Map<string, { spentMicros: number; reservedMicros: number }>();
  for (let i = 0; i < ledger.length; i++) {
    const entry = ledger[i]!, operation = operations[i], reservation = reservations[i];
    if (!operation || operation.id !== entry.operationId || operation.productionId !== address.productionId || operation.parentActionId !== entry.actionId
      || !reservation || reservation.actionId !== entry.operationId || reservation.productionId !== address.productionId
      || reservation.maximumMicros !== operation.maximumMicros || (operation.stationId !== undefined && operation.stationId !== entry.stationId)
      || (reservation.stationId !== undefined && reservation.stationId !== entry.stationId)) { unresolved = true; continue; }
    try {
      validateReservationBudgetKind(reservation);
      validateAccountedOperation(operation, reservation);
      const amount = ledgerAmounts(reservation);
      ledgerSpent += amount.spentMicros;
      ledgerReserved += amount.reservedMicros;
      const releaseId = (reservation as Reservation & { releaseHoldId?: string }).releaseHoldId;
      if (releaseId !== (operation as ProviderOperation & { releaseHoldId?: string }).releaseHoldId) unresolved = true;
      if (releaseId !== undefined) {
        const total = releaseTotals.get(releaseId) ?? { spentMicros: 0, reservedMicros: 0 };
        total.spentMicros += amount.spentMicros;
        total.reservedMicros += amount.reservedMicros;
        if (!Number.isSafeInteger(total.spentMicros) || !Number.isSafeInteger(total.reservedMicros)) unresolved = true;
        releaseTotals.set(releaseId, total);
      }
      if (!Number.isSafeInteger(ledgerSpent) || !Number.isSafeInteger(ledgerReserved)) unresolved = true;
    } catch { unresolved = true; continue; }
    if ((operation.state !== "settled" && operation.state !== "not_submitted") || reservation.status !== "settled") unresolved = true;
  }
  if (ledgerSpent > budget.spentMicros || ledgerReserved > budget.reservedMicros) unresolved = true;
  const priorReleaseBalances: { holdId: string; balance: StudioResumeBalance | null; actDigest: string | null }[] = [];
  for (const [holdId, total] of [...releaseTotals.entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    try {
      const [act, balance] = await Promise.all([readStudioResumeAct(tx, address, holdId), readStudioResumeBalance(tx, address, holdId)]);
      priorReleaseBalances.push({ holdId, balance, actDigest: act === null ? null : studioDigest(act) });
      if (act?.format !== "studio-resume-act-v2" || balance === null || balance.approvedHeadroomMicros !== act.approvedHeadroomMicros
        || balance.reservedMicros !== 0 || total.reservedMicros !== 0 || balance.spentMicros !== total.spentMicros) unresolved = true;
    } catch {
      priorReleaseBalances.push({ holdId, balance: null, actDigest: null });
      unresolved = true;
    }
  }
  const now = (rt.clock ?? Date.now)(), skew = rt.maxClockSkewMs;
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime()) || !Number.isSafeInteger(skew) || skew < 0) throw new StateConflict("invalid resume clock");
  const accountIds = new Set(accountOpen.items.filter((item) => item.productionId === address.productionId).map((item) => item.workId));
  const indexedIds = new Set(agentIndex.open.map((item) => item.workId));
  if ([...accountIds].some((id) => !indexedIds.has(id))) unresolved = true;
  const continuationEffects = prepared.agentEffects.flatMap((item) => item.projection.effects);
  const gateEffects = prepared.gateProjection?.effects ?? [];
  const effects = [...continuationEffects, ...gateEffects];
  if (continuationEffects.some((effect) => effect.state === "orphan")) unresolved = true;
  if (gateEffects.some((effect) => effect.state === "orphan" && !prepared.agentEffects.some(({ projection }) =>
    projection.gateOrigin === "valid" && projection.effects.some((candidate) =>
      candidate.actionId === effect.actionId && (candidate.state === "ready" || candidate.state === "waiting"))))) unresolved = true;
  const approvedAgents = new Map<string, StudioResumeAgent>();
  const addAgent = (candidate: StudioResumeAgent): void => {
    const prior = approvedAgents.get(candidate.workId);
    if (prior !== undefined && (prior.inputBindingDigest !== candidate.inputBindingDigest || prior.executor !== candidate.executor)) unresolved = true;
    else approvedAgents.set(candidate.workId, candidate);
  };
  for (const effect of continuationEffects) {
    if (effect.state !== "ready" && effect.state !== "waiting") continue;
    if (effect.workId === null || effect.inputBindingDigest === null || effect.executor === null) unresolved = true;
    else addAgent({ workId: effect.workId, inputBindingDigest: effect.inputBindingDigest, executor: effect.executor });
  }
  const rows: WorkRow[] = [];
  for (let i = 0; i < agentIndex.open.length; i++) {
    const entry = agentIndex.open[i]!, work = agentRecords[i];
    if (!work || work.workId !== entry.workId || work.stageId !== entry.stageId || work.state !== entry.state || work.executor !== entry.executor || work.kind !== entry.kind) { unresolved = true; continue; }
    const requeue = effects.find((effect) => effect.workId === work.workId && (effect.state === "ready" || effect.state === "waiting"));
    const blocked = (work.state === "held" || work.state === "unusable") && requeue === undefined;
    const claimable = work.state === "queued" || work.state === "running";
    if (accountIds.has(work.workId) !== claimable) unresolved = true;
    if (work.state === "running" && (work.lease === null || work.lease.expiresAtMs > now - skew)) unresolved = true;
    const selected = requeue?.executor ?? (claimable ? effectiveAgentExecutor(work, executor.choice, now, skew) : null);
    if ((claimable || requeue !== undefined) && selected === null) unresolved = true;
    if (!blocked && selected !== null) addAgent({ workId: work.workId, inputBindingDigest: work.inputBindingDigest, executor: selected });
    const external = (selected ?? executor.choice) === "assistant";
    rows.push({
      stageId: requeue?.stationId ?? work.stageId, operationClass: external ? null : requeue?.operationClass ?? (work.kind === "read" ? "model-review" : "agent-authoring"), item: {
        id: `agent:${work.workId}`, kind: "agent", label: `${stageLabel(work.stageId)}: ${work.kind === "read" ? "review" : work.kind === "revise" ? "revision" : "work"}`,
        availability: blocked ? "blocked" : requeue?.state === "waiting" || selected === null ? "waiting" : "ready", cost: external ? "external" : "priced_at_start",
      }
    });
  }
  const rendererWaits: StudioResumeRenderer[] = [];
  for (const wait of waits) {
    const projection = prepared.rendererEffects.find((item) => item.key === wait.logicalStepId)?.projection;
    if (!projection || projection.availability === "unresolved") { unresolved = true; continue; }
    if (projection.availability !== "blocked") rendererWaits.push({ logicalStepId: wait.logicalStepId, actionId: wait.actionId, inputDigest: wait.inputDigest });
    rows.push({
      stageId: null, operationClass: null, item: {
        id: `renderer:${wait.logicalStepId}`, kind: "renderer",
        label: `Shot ${wait.shotId}: ${wait.artifact === "shot-still" ? "still" : "take"} renderer`,
        availability: projection.availability, cost: "no_studio_charge"
      }
    });
  }
  // Study requests: one row each. A ready request names the leading jobs in plan order that fit the free study capacity, which keeps
  // the owner's journal reserve free. The sweep walks the plan in that order and stops at the first unnamed job, so the rest stay
  // outstanding in the request and appear on the next review.
  const freeStudySlots = Math.max(0, STUDIO_AFTER_WORK_LIMIT - Object.keys(afterWork?.obligations ?? {}).length - STUDIO_ACT_JOURNAL_OWNER_RESERVE);
  const studies: StudioResumeStudy[] = [];
  let studyJobs = 0;
  for (const { request, projection, order } of prepared.studyEffects) {
    if (projection === null) continue;
    await projection.revalidate(tx);
    const storyboard = request.stageId === "storyboard";
    const count = projection.jobs.length;
    // The projection's jobs are sorted by identity. Only the planned order can be named as a prefix, so the planned set must be the same.
    const planned = order ?? [];
    const sameJobs = planned.length === count && planned.every((job) => projection.jobs.some((item) => item.logicalStepId === job.logicalStepId && item.inputDigest === job.inputDigest));
    if (projection.availability === "ready" && !sameJobs) unresolved = true;
    const named = projection.availability === "ready" && sameJobs ? planned.slice(0, Math.max(0, freeStudySlots - studyJobs)) : [];
    const noun = storyboard ? "Storyboard" : "Proof of concept";
    let availability: "ready" | "waiting" | "blocked" = projection.availability;
    let cost: "priced_at_start" | "no_studio_charge" = "priced_at_start";
    let label: string;
    if (projection.reason === "price") {
      cost = "no_studio_charge";
      label = `${noun}: study waiting for a confirmed price`;
    } else if (projection.availability !== "ready") label = `${noun}: ${projection.availability === "waiting" ? "study waiting for the current action" : "study blocked"}`;
    else if (named.length === 0) {
      availability = "waiting";
      cost = "no_studio_charge";
      label = `${noun}: study waiting for capacity`;
    } else if (named.length < count) label = `${noun}: ${named.length} of ${count} ${count === 1 ? "study" : "studies"}`;
    else label = storyboard ? `Storyboard: ${count} ${count === 1 ? "study" : "studies"}` : "Proof of concept: 1 study";
    rows.push({
      stageId: storyboard ? "storyboard" : "proof-of-concept", operationClass: storyboard ? "board-study" : "poc-study", item: {
        id: `study:${request.stageId}`, kind: "study", label, availability, cost,
      },
    });
    if (named.length > 0) {
      studies.push({ stageId: request.stageId, trigger: request.trigger, jobs: [...named].sort((a, b) => (a.logicalStepId < b.logicalStepId ? -1 : a.logicalStepId > b.logicalStepId ? 1 : 0)) });
      studyJobs += named.length;
    }
  }
  studies.sort((a, b) => (`${a.stageId}\n${a.trigger}` < `${b.stageId}\n${b.trigger}` ? -1 : 1));
  if (studies.length > STUDIO_RESUME_STUDY_LIMIT || studyJobs > freeStudySlots) unresolved = true;
  const continuationScopes: { operationClass: OperationClass; stationId: string }[] = [];
  const continuing = Object.keys(journal?.entries ?? {}).length > 0 || obligationIds.length > 0;
  const intent: { compile: StudioResumeIntent["compile"]; start: StudioResumeIntent["start"]; replan: StudioResumeIntent["replan"] } = { compile: null, start: null, replan: null };
  const projection = prepared.intentProjection;
  let planFailures: readonly StudioCompileFailure[] | null = null;
  let planUpdateFailures: readonly string[] | null = null;
  let planSharedEditable = false;
  let planInputsChanged: boolean | null | undefined;
  let savedPlanUnverified = false;
  if (production.status !== "completed" && production.status !== "cancelled") {
    const compiler = projection.compiler;
    const settled = compiler !== null && compiler.effectiveDigest === (compiler.pointer?.digest ?? null);
    const update: StudioResumeIntent["compile"] = compiler !== null && settled && compiler.willChange
      && compiler.compiledDigest !== null && compiler.inputDigest !== null && compiler.compiledDigest !== compiler.pointer?.digest
      && Number.isSafeInteger((compiler.pointer?.revision ?? 0) + 1)
      ? { base: compiler.pointer, inputDigest: compiler.inputDigest, compiledDigest: compiler.compiledDigest }
      : null;
    if (!settled && (plan !== null || (compiler !== null && compiler.effectiveDigest !== null))) {
      savedPlanUnverified = true;
      unresolved = true;
    } else if (settled && compiler !== null && compiler.compiledDigest === null && (continuing || compiler.pointer !== null)) {
      planFailures = compiler.failures;
      planSharedEditable = compiler.sharedEditable;
      if (compiler.pointer !== null) planInputsChanged = compiler.inputsChanged;
      if (projection.state === "unresolved") unresolved = true;
    } else if (compiler !== null && settled && compiler.willChange && update === null && (continuing || compiler.pointer !== null)) {
      planSharedEditable = compiler.sharedEditable;
      planUpdateFailures = compiler.inputFailures.length > 0 ? compiler.inputFailures
        : !Number.isSafeInteger((compiler.pointer?.revision ?? 0) + 1) ? ["the plan revision cannot be advanced"]
          : ["the required plan input digest could not be established"];
    } else if (!continuing) intent.compile = update;
    else if (projection.state === "unresolved" || !settled || compiler === null || compiler.compiledDigest === null
      || (compiler.willChange && update === null)) unresolved = true;
    else {
      intent.compile = update;
      const target = update === null ? compiler.pointer : { revision: (compiler.pointer?.revision ?? 0) + 1, digest: update.compiledDigest };
      const rawState = production.state;
      const engine = record(rawState) ? rawState.engine : undefined;
      if (engine === null) {
        if (head !== null) unresolved = true;
        else if (target !== null) intent.start = { plan: target };
      } else if (record(engine) && record(head)
        && typeof head.planRevision === "number" && Number.isSafeInteger(head.planRevision) && head.planRevision > 0
        && typeof head.planDigest === "string" && digest.test(head.planDigest)
        && engine.planRevision === head.planRevision && engine.planDigest === head.planDigest) {
        if (target !== null && (head.planRevision !== target.revision || head.planDigest !== target.digest)) {
          intent.replan = { from: { planRevision: head.planRevision, planDigest: head.planDigest }, to: target };
        }
      } else unresolved = true;
    }
  }
  if (intent.compile !== null) rows.push({ stageId: null, operationClass: null, item: { id: "intent:compile", kind: "continuation", label: "Update the production plan", availability: "ready", cost: "no_studio_charge" } });
  if (intent.start !== null) rows.push({ stageId: null, operationClass: null, item: { id: "intent:start", kind: "continuation", label: "Start the production", availability: "ready", cost: "no_studio_charge" } });
  if (intent.replan !== null) rows.push({ stageId: null, operationClass: null, item: { id: "intent:replan", kind: "continuation", label: "Re-plan onto the updated plan", availability: actions.some((action) => action?.status === "pending" || action?.status === "running") ? "waiting" : "ready", cost: "no_studio_charge" } });
  for (const entry of Object.values(journal?.entries ?? {})) {
    const stageId = "stageId" in entry.act ? entry.act.stageId : null;
    const projection = prepared.agentEffects.find((item) => item.key === entry.key)?.projection;
    const hasAgentStep = entry.act.kind !== "proposal_accepted" && entry.act.kind !== "plan_assessed" && entry.act.kind !== "retry";
    if (hasAgentStep && (projection === undefined || projection.gateOrigin === "unresolved")) unresolved = true;
    const releasable = projection?.effects.filter((effect) => effect.state === "ready" || effect.state === "waiting") ?? [];
    if (releasable.some((effect) => effect.executor === null)) unresolved = true;
    for (const effect of releasable) if (effect.executor === "studio") {
      if (effect.operationClass === null || effect.stationId === null) unresolved = true;
      else continuationScopes.push({ operationClass: effect.operationClass, stationId: effect.stationId });
    }
    const intent = prepared.intentProjection;
    if (intent.state === "unresolved") unresolved = true;
    const potentialGates = projection?.gateOrigin === "valid" && intent.state === "possible" ? intent.gates : [];
    if (executor.choice === "studio") for (const gate of potentialGates) continuationScopes.push({ operationClass: gate.operationClass, stationId: gate.stationId });
    const paid = releasable.some((effect) => effect.executor === "studio") || (potentialGates.length > 0 && executor.choice === "studio");
    const external = !paid && (releasable.some((effect) => effect.executor === "assistant") || (potentialGates.length > 0 && executor.choice === "assistant"));
    rows.push({
      stageId, operationClass: null, item: {
        id: `continuation:${entry.key}`, kind: "continuation",
        label: `${stageLabel(stageId)}: continue accepted work`,
        availability: releasable.length > 0 && releasable.every((effect) => effect.state === "waiting") ? "waiting" : "ready",
        cost: paid ? "priced_at_start" : external ? "external" : "no_studio_charge"
      }
    });
  }
  const approvedAfterWork: StudioResumeAfterWork[] = [];
  for (let i = 0; i < obligationIds.length; i++) {
    const id = obligationIds[i]!, action = obligationActions[i];
    if (!action || action.id !== id || action.productionId !== address.productionId || typeof action.fingerprint !== "string"
      || action.fingerprint.length === 0 || Buffer.byteLength(action.fingerprint, "utf8") > 500) { unresolved = true; continue; }
    approvedAfterWork.push({ actionId: id, tokenId: afterWork!.obligations[id]!.tokenId, fingerprint: action.fingerprint });
    if (prepared.intentProjection.state === "unresolved") unresolved = true;
    rows.push({ stageId: null, operationClass: null, item: { id: `after-work:${id}`, kind: "continuation", label: "Continue finished work", availability: action.status === "succeeded" || action.status === "failed" ? "ready" : "waiting", cost: "no_studio_charge" } });
  }
  const approvedJournal = Object.values(journal?.entries ?? {}).map(({ key, tokenId }) => ({ key, tokenId })).sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
  const shotAcceptances: StudioResumeShotAcceptance[] = [];
  for (const entry of Object.values(journal?.entries ?? {})) {
    if (entry.act.kind !== "version" || entry.act.stageId !== "shot-plan") continue;
    const act = entry.act;
    const raw = await tx.get<unknown>(studioArtifactRevisionPath(address.accountId, address.productionId, entry.act.artifactId, entry.act.revision));
    const revision = validateStudioRevision(raw);
    if (!revision.valid || revision.value.artifactId !== entry.act.artifactId || revision.value.revision !== entry.act.revision) { unresolved = true; continue; }
    if (revision.value.origin !== "agent_proposal" || revision.value.proposalId === undefined) continue;
    const accepted = await readStudioShotAcceptance(tx, address, revision.value.proposalId);
    if (accepted === null || accepted.state !== "pending") continue;
    if (!accepted.shotRefs.some((ref) => ref.artifactId === act.artifactId && ref.revision === act.revision && ref.digest === revision.value.digest)) { unresolved = true; continue; }
    shotAcceptances.push({ candidateId: accepted.candidateId, callId: accepted.callId, acceptanceDigest: studioShotAcceptanceDigest(accepted), journal: { key: entry.key, tokenId: entry.tokenId } });
  }
  shotAcceptances.sort((a, b) => a.candidateId.localeCompare(b.candidateId));
  if (new Set(shotAcceptances.map((item) => item.candidateId)).size !== shotAcceptances.length || new Set(shotAcceptances.map((item) => item.callId)).size !== shotAcceptances.length) unresolved = true;
  // Pending priced checks keep their original Shot list budget; Resume only supplies the separate release headroom.
  const paidShotGates = new Map<string, { readonly origin: StudioResumeShotAcceptance; readonly ready: boolean }>();
  let remainingShotChecks = 0;
  for (const origin of shotAcceptances) {
    const accepted = await readStudioShotAcceptance(tx, address, origin.candidateId);
    if (accepted === null || accepted.state !== "pending" || studioShotAcceptanceDigest(accepted) !== origin.acceptanceDigest) { unresolved = true; continue; }
    const slots = (accepted.slots ?? []).filter((slot) => slot.kind === "gate_instrument");
    if (slots.length === 0) continue;
    const budgetId = studioCallBudgetId("stage_call", accepted.callId);
    const callBudget = await readStudioCallBudget(tx, address, budgetId);
    if (callBudget === null || callBudget.ceilingMicros !== accepted.ceilingMicros || studioDigest(callBudget.items ?? []) !== studioDigest(accepted.items)) { unresolved = true; continue; }
    for (const slot of slots) {
      const actionId = hostedActionId(address.productionId, `gate/${slot.unitId}/${slot.gate}/instrument`, slot.bindingDigest);
      const step = studioShotInstrumentStep(actionId, slot);
      const slotId = studioShotAcceptedWorkIdentity(slot);
      const usage = callBudget.shotSlotCharges?.find((entry) => entry.slotId === slotId);
      let remaining = slot.maximumMicros;
      if (usage !== undefined) {
        if (usage.admissions.length !== 1 || usage.admissions[0]?.step !== step) remaining = 0;
        else {
          const prior = await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, usage.admissions[0].operationId));
          if (prior?.state !== "not_submitted" || prior.actualMicros !== 0 || prior.accounting?.basis !== "proven_not_submitted"
            || prior.productionId !== address.productionId || prior.parentActionId !== actionId || prior.logicalStepId !== step
            || prior.maximumMicros !== usage.committedMicros) remaining = 0;
          else remaining = Math.max(0, Math.min(slot.maxAdmissionMicros, slot.maximumMicros - usage.committedMicros));
        }
      }
      const ready = remaining > 0;
      const priorGate = paidShotGates.get(actionId);
      if (priorGate !== undefined && studioDigest(priorGate.origin) !== studioDigest(origin)) unresolved = true;
      paidShotGates.set(actionId, { origin, ready: ready && (priorGate?.ready ?? true) });
      remainingShotChecks += remaining;
      if (!Number.isSafeInteger(remainingShotChecks)) unresolved = true;
      rows.push({ stageId: slot.stageId, operationClass: "gate-instrument", item: {
        id: `shot-check:${slotId}`, kind: "gate", label: `${slot.unitId}: ${slot.gate} check`,
        availability: ready ? "ready" : "blocked", cost: "priced_at_start",
      } });
    }
  }
  const instrumentGates: StudioResumeGate[] = [];
  const approvalReads: StudioResumeApprovalRead[] = [];
  for (let i = 0; i < prepared.actions.length; i++) {
    const original = prepared.actions[i]!, action = actions[i];
    if (!action || action.id !== original.id || action.productionId !== address.productionId) { unresolved = true; continue; }
    if (action.status !== "pending" && action.status !== "running") continue;
    const payload: StudioGateActionPayload | null = parseStudioGateActionPayload(action.payload);
    if (action.kind !== STUDIO_GATE_ACTION_KIND || payload === null || typeof action.fingerprint !== "string" || action.fingerprint.length === 0) { unresolved = true; continue; }
    if (action.status === "running" && (!Number.isSafeInteger(action.expiresAtMs) || action.expiresAtMs === null || action.expiresAtMs > now - skew)) unresolved = true;
    if (payload.authority === "agent") {
      const linked = agentRecords.filter((work) => work?.kind === "read" && work.subject?.kind === "gate" && work.subject.actionId === action.id);
      const current = gateEffects.find((effect) => effect.actionId === action.id);
      const proposed = prepared.agentEffects.flatMap(({ projection }) => projection.effects.map((effect) => ({ effect, origin: projection.gateOrigin })))
        .find(({ effect, origin }) => effect.actionId === action.id && (effect.state === "ready" || effect.state === "waiting")
          && (linked.length > 0 || origin === "valid"))?.effect;
      if (!current || linked.length > 1) { unresolved = true; continue; }
      if (linked.length === 0 && proposed === undefined) {
        if (current.state === "blocked") {
          rows.push({
            stageId: null, operationClass: null, item: {
              id: `gate:${action.id}`, kind: "gate",
              label: `${payload.unitId}: ${payload.gate} check`, availability: "blocked", cost: executor.choice === "assistant" ? "external" : "priced_at_start"
            }
          });
          continue;
        }
        if (current.state !== "ready" || current.approval === undefined || current.workId === null || current.inputBindingDigest === null
          || current.executor === null || current.executor !== executor.choice || action.status !== "pending"
          || action.studioWorkHandoff !== undefined || (action.studioWorkId !== undefined && action.studioWorkId !== current.workId)
          || current.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) { unresolved = true; continue; }
        addAgent({ workId: current.workId, inputBindingDigest: current.inputBindingDigest, executor: current.executor });
        approvalReads.push({
          workId: current.workId, actionId: action.id, fingerprint: action.fingerprint, inputBindingDigest: current.inputBindingDigest,
          executor: current.executor, stageId: current.approval.stageId, role: current.approval.role
        });
        const external = current.executor === "assistant";
        rows.push({
          stageId: current.approval.stageId, operationClass: external ? null : "model-review", item: {
            id: `gate:${action.id}`, kind: "gate", label: `${payload.unitId}: ${payload.gate} check`, availability: "ready",
            cost: external ? "external" : "priced_at_start",
          }
        });
        continue;
      }
      const work = linked[0];
      if (work && work.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) { unresolved = true; continue; }
      const blocked = (current.state === "blocked" || (work !== null && work !== undefined && (work.state === "held" || work.state === "unusable"))) && proposed === undefined;
      const selected = proposed?.executor ?? current.executor ?? (work ? effectiveAgentExecutor(work, executor.choice, now, skew) : null);
      if (!blocked && selected === null) unresolved = true;
      const external = (selected ?? executor.choice) === "assistant";
      rows.push({
        stageId: proposed?.stationId ?? work?.stageId ?? null, operationClass: external || blocked ? null : "model-review", item: {
          id: `gate:${action.id}`, kind: "gate", label: `${payload.unitId}: ${payload.gate} check`,
          availability: blocked ? "blocked" : "waiting", cost: external ? "external" : "priced_at_start",
        }
      });
      continue;
    }
    const free = payload.cost === "free";
    const paidGate = paidShotGates.get(action.id);
    const paid = payload.cost === "judged" && paidGate?.ready === true && payload.shotAcceptance !== undefined
      && studioDigest(payload.shotAcceptance) === studioDigest(paidGate.origin)
      && action.spendBudgetId === studioCallBudgetId("stage_call", paidGate.origin.callId);
    const blocked = !free && !paid;
    if (free) instrumentGates.push({ actionId: action.id, fingerprint: action.fingerprint });
    rows.push({
      stageId: null, operationClass: null, item: {
        id: `gate:${action.id}`, kind: "gate", label: `${payload.unitId}: ${payload.gate} check`,
        availability: blocked ? "blocked" : "ready", cost: free ? "no_studio_charge" : "priced_at_start",
      }
    });
  }
  instrumentGates.sort((a, b) => a.actionId < b.actionId ? -1 : a.actionId > b.actionId ? 1 : 0);
  if (instrumentGates.length > 32) unresolved = true;
  rows.push(...prepared.delivery.rows.map(({ stageId, item }) => ({ stageId, item, operationClass: null })));
  rows.sort((a, b) => a.item.kind.localeCompare(b.item.kind) || a.item.label.localeCompare(b.item.label) || a.item.id.localeCompare(b.item.id));
  const releasableMetered = rows.filter((row) => row.item.availability !== "blocked" && row.item.cost === "priced_at_start");
  let unavailable = budget.breached || budget.spentMicros + budget.reservedMicros > budget.limitMicros
    || remainingShotChecks > room(budget) || (releasableMetered.length > 0 && room(budget) <= 0);
  const byStage = new Map(stages.map((stage, i) => [stage.id as string, stageBudgets[i] ?? null]));
  for (const row of releasableMetered) {
    if (row.operationClass !== null && operationCapFor(settings as OperationClassSettings | null, row.operationClass).kind !== "set") unavailable = true;
    if (row.stageId !== null) {
      const stageBudget = byStage.get(row.stageId);
      if (stageBudget !== undefined && stageBudget !== null && (!validBudget(stageBudget) || stageBudget.breached || room(stageBudget) <= 0)) unavailable = true;
    }
  }
  for (const scope of continuationScopes) {
    if (operationCapFor(settings as OperationClassSettings | null, scope.operationClass).kind !== "set") unavailable = true;
    const stageBudget = byStage.get(scope.stationId);
    if (stageBudget !== undefined && stageBudget !== null && (!validBudget(stageBudget) || stageBudget.breached || room(stageBudget) <= 0)) unavailable = true;
  }
  approvedAfterWork.sort((a, b) => a.actionId < b.actionId ? -1 : a.actionId > b.actionId ? 1 : 0);
  const agentWork = [...approvedAgents.values()].sort((a, b) => a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0);
  approvalReads.sort((a, b) => a.workId < b.workId ? -1 : a.workId > b.workId ? 1 : 0);
  if (approvalReads.length > STUDIO_RESUME_APPROVAL_READ_LIMIT || !agentWorkOpenFits({
    ...accountOpen, items: [...accountOpen.items, ...approvalReads.map((item) => ({ productionId: address.productionId, workId: item.workId }))],
  })) unresolved = true;
  rendererWaits.sort((a, b) => a.logicalStepId < b.logicalStepId ? -1 : a.logicalStepId > b.logicalStepId ? 1 : 0);
  const estimatedManifest = {
    format: "studio-resume-act-v2", act: "resume", holdId: hold.holdId, previewDigest: `sha256:${"0".repeat(64)}`,
    at: new Date(now).toISOString(), by: { kind: "person", accountId: address.accountId }, approvedHeadroomMicros: room(budget),
    instrumentGates, journal: approvedJournal, afterWork: approvedAfterWork, rendererWaits, agentWork, intent, approvalReads, ...(studies.length === 0 ? {} : { studies }), ...(shotAcceptances.length === 0 ? {} : { shotAcceptances }),
  };
  if (agentWork.length > STUDIO_RESUME_MANIFEST_MAX_ENTRIES || rendererWaits.length > STUDIO_RESUME_MANIFEST_MAX_ENTRIES
    || Buffer.byteLength(JSON.stringify(estimatedManifest), "utf8") > STUDIO_RESUME_MANIFEST_MAX_BYTES) unresolved = true;
  const reason: StudioResumeRefusalCode | null = unresolved || planFailures !== null || planUpdateFailures !== null ? "unresolved_work" : unavailable ? "budget_unavailable" : null;
  // A plan that does not compile can be deferred when it is the only thing in doubt: the saved plan's staleness can be compared (or there
  // is no saved plan), and nothing else is unresolved. Where a recorded input digest is missing or a current selector cannot resolve,
  // whether the saved plan is stale cannot be proven, and the refusal stays.
  // The deferral releases the hold with nothing named, so it is also offered only when no change send or review launch is outstanding:
  // the hold a legacy archive was given at Restore is made from a readiness receipt and the fence, and never looked at either.
  const deferral = planFailures !== null && planFailures.length > 0 && !unresolved && planInputsChanged !== null && (await studioOutstandingWire(tx, address, now, skew)).state === "clear" ? deferralOf(planFailures, planSharedEditable) : null;
  const planMessage = planFailures === null ? undefined : (() => {
    const details = planFailures.slice(0, 3).map((failure) =>
      `${failure.artifactId ?? failure.field}: ${failure.reason}${failure.artifactId === undefined ? "" : ` (${failure.field})`}`).join("; ");
    const more = planFailures.length > 3 ? `; and ${planFailures.length - 3} more` : "";
    const recovery = planSharedEditable
      ? "The plan blocker clears when it compiles. While it is paused, its own documents cannot be changed, but the documents it shares with its projects still can."
      : "The plan blocker clears when it compiles, and while it is paused its documents cannot be changed.";
    const comparison = planInputsChanged === null
      ? " The saved plan's recorded inputs could not be compared with the current documents."
      : planInputsChanged === true ? " The saved plan's inputs differ from the current documents."
        : planInputsChanged === false ? " The current inputs match the saved plan, but compilation still fails." : "";
    return `${title}'s plan does not compile${continuing ? ", so its waiting work cannot continue" : ""}: ${details || "the compiler returned no details"}${more}.${comparison} ${recovery} Archiving keeps its waiting work held, but may be blocked by other work or readiness checks.${unresolved ? " Some other earlier work also could not be verified." : ""}${deferral === null ? "" : DEFERRAL_SENTENCE}`;
  })();
  const planUpdateMessage = planUpdateFailures === null ? undefined : (() => {
    const details = planUpdateFailures.slice(0, 3).join("; ");
    const more = planUpdateFailures.length > 3 ? `; and ${planUpdateFailures.length - 3} more` : "";
    const recovery = planSharedEditable
      ? "While it is paused, its own documents cannot be changed, but the documents it shares with its projects still can."
      : "While it is paused, its documents cannot be changed.";
    return `${title}'s plan update cannot be prepared: ${details}${more}. ${recovery} Archiving keeps its waiting work held, but may be blocked by other work or readiness checks.${unresolved ? " Some other earlier work also could not be verified." : ""}`;
  })();
  const unverifiedPlanMessage = savedPlanUnverified
    ? `${title}'s saved plan or its current documents could not be verified. The saved plan's inputs could not be compared with its current documents. While it is paused, its own documents cannot be changed. Archiving keeps its waiting work held, but may be blocked by other work or readiness checks.`
    : undefined;
  const items = rows.map((row) => row.item);
  const budgetView = { spentMicros: budget.spentMicros, reservedMicros: budget.reservedMicros, remainingMicros: room(budget) };
  const previewDigest = studioDigest(JSON.parse(JSON.stringify({
    format: "studio-resume-preview-v1", holdId: hold.holdId, production, title, executor, settings, budget, stageBudgets,
    agentIndex, accountOpen, agentRecords, waits, waitActions, journal, afterWork, obligationActions, actions, ledger, operations, reservations, priorReleaseBalances, head, plan, items, instrumentGates, approvedJournal, approvedAfterWork, agentWork, rendererWaits, intent, approvalReads, measureInstalled: rt.measure !== undefined, reason,
    studies, shotAcceptances, delivery: prepared.delivery.entries, deliveryEvidence: prepared.delivery.evidenceDigest,
    ...(deferral === null ? {} : { deferral }),
    agentEffects: prepared.agentEffects.map(({ key, projection }) => ({ key, gateOrigin: projection.gateOrigin, effects: projection.effects, evidence: projection.evidence })),
    gateEffects: prepared.gateProjection === null ? null : { gateOrigin: prepared.gateProjection.gateOrigin, effects: prepared.gateProjection.effects, evidence: prepared.gateProjection.evidence },
    rendererEffects: prepared.rendererEffects.map(({ key, projection }) => ({ key, availability: projection.availability, evidence: projection.evidence })),
    intentProjection: { state: prepared.intentProjection.state, compiler: prepared.intentProjection.compiler, gates: prepared.intentProjection.gates, evidence: prepared.intentProjection.evidence },
  })));
  return {
    hold, instrumentGates, journal: approvedJournal, afterWork: approvedAfterWork, agentWork, rendererWaits, intent, approvalReads, executor, agentIndex, accountOpen, agentRecords,
    studies, shotAcceptances, delivery: prepared.delivery.entries,
    hasMeteredWork: releasableMetered.length > 0 || continuationScopes.length > 0,
    view: {
      productionId: address.productionId, title, holdId: hold.holdId, previewDigest, items, budget: budgetView,
      refusal: reason === null ? null : { code: reason, message: refusal(address, reason, planMessage ?? planUpdateMessage ?? unverifiedPlanMessage).message },
      deferral,
    }
  };
}

export async function readStudioResumeView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, ownerFence: (tx: StateTransaction) => Promise<boolean>): Promise<StudioResumeView & { readonly followOn: number }> {
  owner(address, person);
  if (typeof ownerFence !== "function") throw new StateConflict("invalid resume owner fence");
  const authorize = async (tx: StateTransaction): Promise<void> => {
    if (!await ownerFence(tx)) throw new StudioResumeRefused("not_found", "Production not found.");
  };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const prepared = await prepareSnapshot(rt, address);
      return await rt.db.transaction(async (tx) => {
        await authorize(tx);
        const { view } = await snapshotInTransaction(tx, rt, address, prepared);
        const followOn = await readStudioHoldFollowOn(tx, address, view.holdId);
        return { ...view, followOn };
      });
    }
    catch (error) {
      // Even preparation failures may expose production-specific refusal details.
      await rt.db.transaction(authorize);
      if (error instanceof StateConflict && error.message === "resume snapshot moved") {
        if (attempt < 2) continue;
        throw refusal(address, "preview_changed");
      }
      if (error instanceof StudioResumeRefused) throw error;
      if (error instanceof StateConflict || error instanceof StateValueIntegrityError) throw refusal(address, "unresolved_work");
      throw error;
    }
  }
  throw refusal(address, "preview_changed");
}

/** Stamps the study requests this Resume names with the hold's epoch, in the same commit that releases the hold. The sweep skips them; only the release starts them. */
async function stampNamedStudyRequests(tx: StateTransaction, address: StudioAddress, studies: readonly StudioResumeStudy[], holdId: string): Promise<readonly { readonly path: string; readonly value: StudioStudyRequest }[]> {
  const writes: { readonly path: string; readonly value: StudioStudyRequest }[] = [];
  for (const study of studies) {
    const request = await readStudioStudyRequest(tx, address, study.stageId);
    if (request === null || request.trigger !== study.trigger) throw new StateConflict("resume snapshot moved");
    const priceWake = request.priceWake;
    if (priceWake !== undefined && !study.jobs.every((job) => priceWake.jobs.some((item) => item.logicalStepId === job.logicalStepId && item.inputDigest === job.inputDigest))) {
      throw new StateConflict("resume snapshot moved");
    }
    writes.push({
      path: studioStudyRequestPath(address, study.stageId),
      value: { ...request, authorizedEpoch: holdId, releaseHoldId: holdId, ...(priceWake === undefined ? {} : { priceWake: { ...priceWake, epoch: holdId } }) },
    });
  }
  return writes;
}

/**
 * The session and standing callback is supplied by the browser route and is rechecked in the committing transaction. `deferPlanUpdate` is
 * the owner's choice to resume without updating a plan that does not compile: it is released only where the preview offered it, names
 * nothing, and starts nothing, so the owner can correct the documents and a later Pause and Resume applies the corrected plan (#285).
 */
export async function resumeStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, input: { readonly holdId: string; readonly previewDigest: string; readonly deferPlanUpdate?: true }, ownerFence: (tx: StateTransaction) => Promise<boolean>): Promise<{ readonly productionId: string; readonly holdId: string; readonly changed: boolean; readonly deferred?: true }> {
  owner(address, person);
  if (!input || typeof input.holdId !== "string" || !uuid.test(input.holdId) || typeof input.previewDigest !== "string" || !digest.test(input.previewDigest) || typeof ownerFence !== "function"
    || (input.deferPlanUpdate !== undefined && input.deferPlanUpdate !== true)) throw new StateConflict("invalid resume request");
  try {
    const before = await readStudioResumeHold(rt.db, address);
    const prepared = before?.state === "released" ? null : await prepareSnapshot(rt, address);
    return await rt.db.transaction(async (tx) => {
      if (!await ownerFence(tx)) throw new StudioResumeRefused("not_found", "Production not found.");
      const [index, production, fence, hold] = await Promise.all([
        tx.get<unknown>(studioIndexPath(address.accountId)), tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
        readStudioWorkFence(tx, address), readStudioResumeHold(tx, address),
      ]);
      if (!accountListed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioResumeRefused("not_found", "Production not found.");
      if (fence.state === "archived") throw refusal(address, "archived");
      if (hold === null || hold.holdId !== input.holdId) throw refusal(address, "hold_changed");
      if (hold.state === "released") {
        if (hold.release.previewDigest !== input.previewDigest) throw refusal(address, "preview_changed");
        // A replay answers the request that released the hold: a deferral is not a plain Resume, and a plain Resume is not a deferral.
        const answered = await readStudioResumeAct(tx, address, hold.holdId);
        const deferred = answered?.format === "studio-resume-act-v2" && answered.deferral !== undefined;
        if (deferred !== (input.deferPlanUpdate === true)) throw refusal(address, "preview_changed");
        return deferred
          ? { productionId: address.productionId, holdId: hold.holdId, changed: false, deferred: true }
          : { productionId: address.productionId, holdId: hold.holdId, changed: false };
      }
      if (prepared === null) throw refusal(address, "preview_changed");
      const current = await snapshotInTransaction(tx, rt, address, prepared);
      if (current.view.previewDigest !== input.previewDigest) throw refusal(address, "preview_changed");
      // A deferral is released only where this preview offered one. Where the plan blocker is in doubt the answer is the preview's own
      // refusal, which names it; where nothing is blocked there is nothing to defer.
      const deferral = input.deferPlanUpdate === true ? current.view.deferral : null;
      if (input.deferPlanUpdate === true && deferral === null) {
        throw current.view.refusal === null ? refusal(address, "preview_changed") : refusal(address, current.view.refusal.code, current.view.refusal.message);
      }
      if (input.deferPlanUpdate !== true && current.view.refusal !== null) throw refusal(address, current.view.refusal.code, current.view.refusal.message);
      const now = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime())) throw new StateConflict("invalid resume clock");
      const eventPath = studioResumeActPath(address, hold.holdId);
      const balancePath = studioResumeBalancePath(address, hold.holdId);
      if (deferral !== null) {
        const [strayAct, strayBalance] = await Promise.all([tx.get(eventPath), tx.get(balancePath)]);
        if (strayAct !== null || strayBalance !== null) throw refusal(address, "unresolved_work");
        const at = new Date(now).toISOString();
        const deferredHold = { ...hold, state: "released" as const, release: { previewDigest: input.previewDigest, at, by: person }, wake: "done" as const };
        const deferredAct = {
          format: "studio-resume-act-v2", act: "resume", holdId: hold.holdId, previewDigest: input.previewDigest, at, by: person,
          approvedHeadroomMicros: 0, instrumentGates: [], journal: [], afterWork: [], rendererWaits: [], agentWork: [],
          intent: { compile: null, start: null, replan: null }, approvalReads: [], deferral,
        } as const;
        assertStateMutationBudget([deferredHold, deferredAct]);
        tx.set(studioResumeHoldPath(address), deferredHold);
        tx.create(eventPath, deferredAct);
        return { productionId: address.productionId, holdId: hold.holdId, changed: true, deferred: true };
      }
      const deliveryPath = studioDeliveryResumePath(address, hold.holdId);
      const [existingEvent, existingBalance, existingDelivery] = await Promise.all([
        tx.get(eventPath), current.hasMeteredWork ? tx.get(balancePath) : Promise.resolve(null),
        current.delivery.length > 0 ? tx.get(deliveryPath) : Promise.resolve(null),
      ]);
      if (existingEvent !== null || existingBalance !== null || existingDelivery !== null) throw refusal(address, "unresolved_work");
      const wake = current.view.items.length > 0 ? "pending" : "done";
      // Mail a Pause left owed is sent after the Resume even when no other work is: the production goes back into discovery for it.
      const markOpen = wake === "pending" || await hasPendingReviewNotices(tx, address) ? await prepareStudioOpenWork(tx, address, now) : null;
      const at = new Date(now).toISOString();
      const released = { ...hold, state: "released" as const, release: { previewDigest: input.previewDigest, at, by: person }, wake };
      const event = {
        format: "studio-resume-act-v2", act: "resume", holdId: hold.holdId, previewDigest: input.previewDigest, at, by: person,
        approvedHeadroomMicros: current.view.budget.remainingMicros, instrumentGates: current.instrumentGates,
        journal: current.journal, afterWork: current.afterWork, rendererWaits: current.rendererWaits, agentWork: current.agentWork, intent: current.intent, approvalReads: current.approvalReads,
        ...(current.studies.length === 0 ? {} : { studies: current.studies }),
        ...(current.shotAcceptances.length === 0 ? {} : { shotAcceptances: current.shotAcceptances }),
      } as const;
      const delivery: StudioDeliveryResumeRecord | null = current.delivery.length === 0 ? null : {
        format: "studio-delivery-resume-v1", holdId: hold.holdId, previewDigest: input.previewDigest, entries: current.delivery,
      };
      const balance: StudioResumeBalance | null = current.hasMeteredWork ? {
        format: "studio-resume-balance-v1", holdId: hold.holdId, approvedHeadroomMicros: current.view.budget.remainingMicros,
        spentMicros: 0, reservedMicros: 0,
      } : null;
      // The staged links and reads share the same owner fence and mutation budget as the release.
      const { prepareStudioApprovalReads } = await import("./agent-work.ts");
      const approvals = await prepareStudioApprovalReads(tx, address, {
        reads: current.approvalReads, agentWork: current.agentWork, holdId: hold.holdId, at, by: person,
        executor: current.executor, index: current.agentIndex, open: current.accountOpen, records: current.agentRecords,
        nowMs: now, maxClockSkewMs: rt.maxClockSkewMs, confirmedHeadroomMicros: current.view.budget.remainingMicros,
      });
      const studyWrites = await stampNamedStudyRequests(tx, address, current.studies, hold.holdId);
      assertStateMutationBudget([released, event, ...(delivery === null ? [] : [delivery]), ...(balance === null ? [] : [balance]), ...(markOpen?.documents ?? []), ...approvals.documents, ...studyWrites.map((write) => write.value)]);
      tx.set(studioResumeHoldPath(address), released);
      tx.create(eventPath, event);
      if (delivery !== null) tx.create(deliveryPath, delivery);
      if (balance !== null) tx.create(balancePath, balance);
      for (const write of studyWrites) tx.set(write.path, write.value);
      markOpen?.();
      approvals.write();
      return { productionId: address.productionId, holdId: hold.holdId, changed: true };
    });
  } catch (error) {
    // Preparation can fail before the committing transaction has checked the owner's current standing.
    await rt.db.transaction(async (tx) => {
      if (!await ownerFence(tx)) throw new StudioResumeRefused("not_found", "Production not found.");
    });
    if (error instanceof StudioResumeRefused) throw error;
    if (error instanceof StateConflict && error.message === "resume snapshot moved") throw refusal(address, "preview_changed");
    if (error instanceof StateConflict || error instanceof StateValueIntegrityError) throw refusal(address, "unresolved_work");
    throw error;
  }
}
