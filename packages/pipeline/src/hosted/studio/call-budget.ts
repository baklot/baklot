import type { StudioAgentExecutorChoice } from "../../../../core/src/studio/agent-executor.ts";
import type { ControlMedium } from "../../../../core/src/studio/common.ts";
import type { Lease } from "../production-state.ts";
import { readStudioActJournal } from "./act-journal-store.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, studioResumeShotAcceptanceMatches, type StudioResumeShotAcceptance } from "./resume-hold.ts";
import { readStudioPlanPointer } from "./controller-core.ts";
import { studioShotAcceptanceDigest } from "./shot-acceptance.ts";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { studioStageNeedsConfirmedPrice } from "./price-gate.ts";
import { hostedOperationPath } from "../operation-paths.ts";
import type { ProviderOperation } from "../operation-state.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Json, type StateTransaction } from "../production-state.ts";
import { readAgentExecutor, type AgentExecutorChoice } from "./agent-executor.ts";
import { readAgentWork } from "./agent-records.ts";
import { studioReviewDecisionPath } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioPerson } from "./contract.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import type { StudioAllowanceEntry, StudioPricedItem } from "./ceiling-types.ts";
import { studioAgentTaskForMedium } from "../../../../core/src/studio/agent-task.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer, type StudioRevision } from "../../../../core/src/studio/revision.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, type StudioGateActionPayload, type StudioMediaActionPayload } from "./contract.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { readStudioShotAcceptance, readStudioShotAcceptanceReadFence, studioShotAcceptancePath, studioShotAcceptedWorkIdentity, type StudioShotAcceptedWorkSlot, type StudioGateInstrumentSlot, type StudioShotAcceptance } from "./shot-acceptance.ts";
import { readStudioJudgedRead, studioJudgedReadMatches, type StudioJudgedReadRecord } from "./judged-read-record.ts";
import { studioAgentWorkId } from "./agent-work-id.ts";
import { STUDIO_AGENT_WORK_ACTION_FORMAT, STUDIO_AGENT_WORK_ACTION_KIND, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_MEDIA_ACTION_FORMAT, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";

/**
 * The price a person confirmed for a stage call or a decision, carried into the work it starts.
 *
 * The starts line prints the most a call can cost. That number is a prediction of everything the call starts, and a prediction
 * can miss a path. This record makes it a cap: it is written in the transaction that records the call (or the decision) with the
 * amount the person was shown, and every provider operation admitted for work the call started (a study, hosted agent work, a
 * read, a gate read, an animatic source) counts its reservation against it in the transaction that reserves it. An operation
 * that would take the total past the confirmed amount is refused there, and the work is held with a plain sentence.
 *
 * Analysis work that names no budget is not limited here; hosted editorial work always requires a finite call budget. Media work
 * (every class that is not analysis, outside the shared library) always requires one: see `studioSpendNeedsConfirmedPrice`.
 */
export const STUDIO_CALL_BUDGET_FORMAT = "studio-call-budget-v1";

export interface StudioCallBudget {
  readonly format: typeof STUDIO_CALL_BUDGET_FORMAT;
  readonly budgetId: string;
  /** Null on a record written before a price was required: it is no price. Nothing writes one now, and media never counts it as a limit. */
  readonly ceilingMicros: number | null;
  /** The sum of the maximums of every operation admitted under the budget, whatever each went on to cost. */
  readonly committedMicros: number;
  /** Missing on legacy budgets; present budgets only authorize the itemised media classes and counts. */
  readonly allowance?: readonly StudioAllowanceEntry[];
  readonly items?: readonly StudioPricedItem[];
  /** Provenance retained after a decision consumes its owner confirmation. Absent on legacy budgets. */
  readonly confirmedBy?: string;
  readonly confirmedAt?: string;
  readonly round?: string | null;
  readonly confirmedRound?: string | null;
  readonly stageId?: string;
  readonly authorizedEpoch?: string | null;
  /** Identity of the confirmed work and held states, excluding all amounts. */
  readonly whatDigest?: string;
  readonly decisionKind?: "accept" | "send_back" | "choose" | "make_again" | "retry";
  readonly choice?: string | null;
  readonly subjects?: readonly ({ readonly kind: "production" } | { readonly kind: "shot"; readonly shotId: string })[];
  /** Exact replacement studies covered by a storyboard send-back decision. */
  readonly boardStudies?: readonly { readonly artifactId: string; readonly workDigest: string }[];
  /** Reservation usage for immutable Shot list slots, charged with the production reservation. */
  readonly shotSlotCharges?: readonly { readonly slotId: string; readonly committedMicros: number; readonly admissions: readonly { readonly step: string; readonly operationId: string }[] }[];
}

export type StudioCallBudgetKind = "stage_call" | "decision" | "retry" | "study" | "animatic";

/** Recorded on a read of a study made by an action that drew on no budget: the read draws on none either, and is not charged to another call. */
export const STUDIO_UNPRICED_BUDGET = "unpriced";

export function studioCallBudgetId(kind: StudioCallBudgetKind, id: string): string {
  return `${kind}:${id}`;
}

/** What re-prices a held study: `study:<stageId>:<trigger>`, written only by the owner's Make again at the amount the held row showed. */
export function studioStudyBudgetId(stageId: string, trigger: string): string {
  return studioCallBudgetId("study", `${stageId}:${trigger}`);
}

/** What re-prices a held animatic source: `animatic:<greenlightChallengeId>`, written only by the owner's Make again. */
export function studioAnimaticBudgetId(challengeId: string): string {
  return studioCallBudgetId("animatic", challengeId);
}

export function studioCallBudgetPath(address: StudioAddress, budgetId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/callBudgets/${budgetId.replace(":", "-")}`;
}

/** The work held because the confirmed price has no room for it. */
export class StudioCallBudgetExceeded extends StateConflict {
  constructor(readonly ceilingMicros: number, readonly remainingMicros: number, readonly neededMicros: number | null) {
    super(`The price confirmed for this call has no room for this work: ${neededMicros === null ? "" : `up to ${money(neededMicros)} needed, `}${money(remainingMicros)} left of ${money(ceilingMicros)}. Confirm a new price to continue.`);
    this.name = "StudioCallBudgetExceeded";
  }
}

export const STUDIO_EDITORIAL_PRICE_LINE = "Editorial work waits for a confirmed price. Set the Spending limits, then return here to confirm it.";
export class StudioEditorialBudgetUnconfirmed extends StateConflict {
  constructor() { super(STUDIO_EDITORIAL_PRICE_LINE); this.name = "StudioEditorialBudgetUnconfirmed"; }
}

/**
 * Whether a stage's hosted agent work needs a confirmed price. The dependency-free gate is checked against
 * the declarations of both media's stage modules by price-gate-load-order.test.ts.
 */
export function isStudioEditorialStage(stageId: string): boolean {
  return studioStageNeedsConfirmedPrice(stageId);
}

function money(micros: number): string {
  const dollars = Math.floor(micros / 1_000_000);
  const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0+$/, "").padEnd(2, "0");
  return `$${dollars}.${fraction}`;
}

function valid(value: unknown, budgetId: string): value is StudioCallBudget {
  const budget = value as Partial<StudioCallBudget> | null;
  return budget !== null && typeof budget === "object" && budget.format === STUDIO_CALL_BUDGET_FORMAT && budget.budgetId === budgetId
    && (budget.ceilingMicros === null || (Number.isSafeInteger(budget.ceilingMicros) && (budget.ceilingMicros as number) >= 0))
    && Number.isSafeInteger(budget.committedMicros) && (budget.committedMicros as number) >= 0
    && (budget.allowance === undefined || (Array.isArray(budget.allowance)
      && budget.allowance.every((entry) => entry !== null && typeof entry === "object" && Object.hasOwn(OPERATION_CLASSES, entry.operationClass)
        && Number.isSafeInteger(entry.operations) && entry.operations >= 0 && Number.isSafeInteger(entry.used) && entry.used >= 0 && entry.used <= entry.operations)
      && new Set(budget.allowance.map((entry) => entry.operationClass)).size === budget.allowance.length))
    && (budget.boardStudies === undefined || (Array.isArray(budget.boardStudies) && budget.boardStudies.every((study, index) =>
      study !== null && typeof study === "object" && Object.keys(study).sort().join(",") === "artifactId,workDigest"
      && typeof study.artifactId === "string" && /^board-study\/[A-Za-z0-9][A-Za-z0-9._~-]*$/.test(study.artifactId)
      && typeof study.workDigest === "string" && /^sha256:[a-f0-9]{64}$/.test(study.workDigest)
      && (index === 0 || budget.boardStudies![index - 1]!.artifactId < study.artifactId))))
    && (budget.shotSlotCharges === undefined || (Array.isArray(budget.shotSlotCharges)
      && budget.shotSlotCharges.every((charge) => charge !== null && typeof charge === "object"
        && Object.keys(charge).sort().join(",") === "admissions,committedMicros,slotId"
        && typeof charge.slotId === "string" && /^sha256:[a-f0-9]{64}$/.test(charge.slotId)
        && Number.isSafeInteger(charge.committedMicros) && charge.committedMicros >= 0
        && Array.isArray(charge.admissions) && charge.admissions.length > 0 && charge.admissions.length <= 2
        && charge.admissions.every((entry: { readonly step: string; readonly operationId: string }) => entry !== null && typeof entry === "object" && Object.keys(entry).sort().join(",") === "operationId,step"
          && typeof entry.step === "string" && entry.step.length > 0 && typeof entry.operationId === "string" && /^operation-[a-f0-9]{64}$/.test(entry.operationId))
        && new Set(charge.admissions.map((entry: { readonly operationId: string }) => entry.operationId)).size === charge.admissions.length)
      && new Set(budget.shotSlotCharges.map((charge) => charge.slotId)).size === budget.shotSlotCharges.length
      && budget.shotSlotCharges.reduce((sum, charge) => sum + charge.committedMicros, 0) <= (budget.committedMicros as number)));
}

export async function readStudioCallBudget(reader: StudioReader, address: StudioAddress, budgetId: string): Promise<StudioCallBudget | null> {
  const raw = await reader.get<unknown>(studioCallBudgetPath(address, budgetId));
  if (raw === null) return null;
  if (!valid(raw, budgetId)) throw new StateConflict("invalid call budget");
  return raw;
}

/** The record a call or decision writes, in its own transaction, for the amount the person was shown. */
export function studioAllowance(items: readonly StudioPricedItem[]): readonly StudioAllowanceEntry[] {
  const counts = new Map<OperationClass, number>();
  for (const item of items) {
    if (item.state !== "priced") continue;
    const operations = (counts.get(item.operationClass) ?? 0) + item.attempts;
    if (!Number.isSafeInteger(operations) || operations < 1) throw new StateConflict("invalid call budget allowance");
    counts.set(item.operationClass, operations);
  }
  return [...counts].map(([operationClass, operations]) => ({ operationClass, operations, used: 0 }));
}

export function newStudioCallBudget(address: StudioAddress, budgetId: string, ceilingMicros: number, items?: readonly StudioPricedItem[]): { readonly path: string; readonly value: StudioCallBudget } {
  if (!Number.isSafeInteger(ceilingMicros) || ceilingMicros < 0) throw new StateConflict("invalid call budget ceiling");
  return { path: studioCallBudgetPath(address, budgetId), value: { format: STUDIO_CALL_BUDGET_FORMAT, budgetId, ceilingMicros, committedMicros: 0, ...(items === undefined ? {} : { items, allowance: studioAllowance(items) }) } };
}

/** Analysis remains on its standing limits; new media needs an itemized allowance. */
export function studioBudgetAllows(budget: StudioCallBudget, address: StudioAddress, operationClass: OperationClass | undefined): boolean {
  if (!studioSpendNeedsConfirmedPrice(address, operationClass)) return true;
  if (budget.allowance === undefined) return false;
  const entry = budget.allowance.find((item) => item.operationClass === operationClass);
  return entry !== undefined && entry.used < entry.operations;
}

/**
 * The budget of a decision: the one its challenge was recorded with. One challenge can record several decisions (one per
 * subject), and the person confirmed one price for it, so they share a budget named by the challenge. Null for a decision that
 * cannot be read.
 */
export async function studioDecisionBudgetId(reader: StudioReader, address: StudioAddress, decisionId: string): Promise<string | null> {
  const decision = await reader.get<{ readonly challengeId?: unknown } | null>(studioReviewDecisionPath(address.accountId, address.productionId, decisionId));
  return decision !== null && typeof decision.challengeId === "string" ? studioCallBudgetId("decision", decision.challengeId) : null;
}

/**
 * Which budget a piece of work draws on, as a rule on the record alone: its own `budgetId` (a retry's, a generated study's
 * review), else the call or decision that started it. Work a version, a commission or an approval started draws on none. The
 * price preview and admission both use this rule, so the work the price counts is the work the cap debits.
 */
export function studioWorkBudgetSource(work: { readonly startedBy: { readonly kind: string }; readonly budgetId?: string | undefined }): "explicit" | "stage_call" | "decision" | null {
  if (work.budgetId !== undefined) return work.budgetId === STUDIO_UNPRICED_BUDGET ? null : "explicit";
  return work.startedBy.kind === "stage_call" ? "stage_call" : work.startedBy.kind === "decision" ? "decision" : null;
}

/**
 * Whether a piece of work draws on exactly this call's budget, as opposed to some other call's (work that was queued earlier and is
 * found again) or none. The price a call shows counts only the work it bills: a candidate review that inherited an earlier call's
 * budget is paid work, but it is that call's, not part of this price.
 */
export function studioWorkBilledTo(work: { readonly startedBy: { readonly kind: string; readonly id: string }; readonly budgetId?: string | undefined }, budgetId: string): boolean {
  const source = studioWorkBudgetSource(work);
  if (source === "explicit") return work.budgetId === budgetId;
  return source === "stage_call" && studioCallBudgetId("stage_call", work.startedBy.id) === budgetId;
}

/**
 * The budget an action draws on: the one it was enqueued under, or the call or decision that started its agent work. Null when
 * it draws on none.
 */
export async function studioActionBudgetId(reader: StudioReader, address: StudioAddress, action: Pick<Action, "spendBudgetId" | "studioWorkId">): Promise<string | null> {
  if (action.spendBudgetId !== undefined) return action.spendBudgetId;
  if (action.studioWorkId === undefined) return null;
  const work = await readAgentWork(reader, address, action.studioWorkId);
  if (work === null) return null;
  return studioWorkBudgetId(reader, address, work);
}

export async function studioWorkBudgetId(reader: StudioReader, address: StudioAddress, work: { readonly startedBy: { readonly kind: string; readonly id: string }; readonly budgetId?: string | undefined }): Promise<string | null> {
  const source = studioWorkBudgetSource(work);
  if (source === "explicit") return work.budgetId ?? null;
  const { kind, id } = work.startedBy;
  if (source === "stage_call") return studioCallBudgetId("stage_call", id);
  return source === "decision" && kind === "decision" ? studioDecisionBudgetId(reader, address, id) : null;
}

export async function hasFiniteStudioWorkBudget(reader: StudioReader, address: StudioAddress, work: { readonly startedBy: { readonly kind: string; readonly id: string }; readonly budgetId?: string | undefined }): Promise<boolean> {
  const id = await studioWorkBudgetId(reader, address, work);
  return id !== null && (await readStudioCallBudget(reader, address, id))?.ceilingMicros != null;
}

const EDITORIAL_MAKE_BUDGET_PREFIX = "editorial_make:";
const EDITORIAL_MAKE_CONFIRMATION_FORMAT = "studio-editorial-make-confirmation-v1";
interface StudioEditorialMakeConfirmation {
  readonly format: typeof EDITORIAL_MAKE_CONFIRMATION_FORMAT;
  readonly workId: string;
  readonly inputBindingDigest: string;
  readonly budgetId: string;
  readonly ceilingMicros: number;
  readonly priorCommittedMicros: number;
  readonly authorizedEpoch: string | null;
  readonly executor: StudioAgentExecutorChoice;
  readonly executorRevision: number;
  readonly person: StudioPerson;
  readonly at: string;
}
type EditorialMakeWork = Pick<StudioAgentWorkRecord, "workId" | "kind" | "stageId" | "inputBindingDigest" | "budgetId" | "hold" | "authorizedEpoch">;

/** A price-held make names its own budget before confirmation, so retries and executor switches cannot erase the requirement. */
export function studioEditorialMakeBudgetId(workId: string): string {
  return `${EDITORIAL_MAKE_BUDGET_PREFIX}${workId}`;
}

export function studioEditorialMakeNeedsConfirmation(work: EditorialMakeWork): boolean {
  return work.kind === "make" && isStudioEditorialStage(work.stageId)
    && (work.budgetId?.startsWith(EDITORIAL_MAKE_BUDGET_PREFIX) === true || work.hold?.detail === STUDIO_EDITORIAL_PRICE_LINE);
}

export function studioEditorialMakeConfirmationPath(address: StudioAddress, workId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/callBudgets/editorial-confirmation-${workId}`;
}

export function newStudioEditorialMakeConfirmation(address: StudioAddress, work: EditorialMakeWork, person: StudioPerson, epoch: string | null, executor: AgentExecutorChoice, ceilingMicros: number, at: string, priorCommittedMicros = 0): { readonly path: string; readonly value: StudioEditorialMakeConfirmation } {
  return {
    path: studioEditorialMakeConfirmationPath(address, work.workId),
    value: {
      format: EDITORIAL_MAKE_CONFIRMATION_FORMAT, workId: work.workId, inputBindingDigest: work.inputBindingDigest,
      budgetId: studioEditorialMakeBudgetId(work.workId), ceilingMicros, priorCommittedMicros, authorizedEpoch: epoch, executor: executor.choice, executorRevision: executor.revision, person, at,
    },
  };
}

/** Only the owner's confirmation for this work and its exact finite budget authorizes a price-held make. */
export async function hasStudioEditorialMakeConfirmation(reader: StudioReader, address: StudioAddress, work: EditorialMakeWork, executor: StudioAgentExecutorChoice): Promise<boolean> {
  if (!studioEditorialMakeNeedsConfirmation(work)) return true;
  const budgetId = studioEditorialMakeBudgetId(work.workId);
  if (work.budgetId !== budgetId) return false;
  const [confirmation, budget, choice] = await Promise.all([
    reader.get<StudioEditorialMakeConfirmation>(studioEditorialMakeConfirmationPath(address, work.workId)),
    readStudioCallBudget(reader, address, budgetId),
    readAgentExecutor(reader, address.accountId),
  ]);
  return confirmation !== null && confirmation.format === EDITORIAL_MAKE_CONFIRMATION_FORMAT
    && confirmation.workId === work.workId && confirmation.inputBindingDigest === work.inputBindingDigest
    && confirmation.budgetId === budgetId && confirmation.authorizedEpoch === (work.authorizedEpoch ?? null)
    && confirmation.person?.kind === "person" && confirmation.person.accountId === address.accountId
    && confirmation.executor === executor && choice.choice === executor && confirmation.executorRevision === choice.revision
    && typeof confirmation.at === "string" && Number.isFinite(Date.parse(confirmation.at))
    && Number.isSafeInteger(confirmation.ceilingMicros) && confirmation.ceilingMicros >= 0
    && Number.isSafeInteger(confirmation.priorCommittedMicros) && confirmation.priorCommittedMicros >= 0
    && Number.isSafeInteger(confirmation.ceilingMicros + confirmation.priorCommittedMicros)
    && budget !== null && budget.ceilingMicros === confirmation.ceilingMicros + confirmation.priorCommittedMicros
    && budget.committedMicros >= confirmation.priorCommittedMicros;
}

/** The budget of the action that admitted an operation: what a study's revision, which records its operation, was made under. Null when none. */
export async function studioOperationBudgetId(reader: StudioReader, address: StudioAddress, operationId: string): Promise<string | null> {
  const operation = await reader.get<{ readonly parentActionId?: unknown; readonly productionId?: unknown } | null>(hostedOperationPath(address.accountId, operationId));
  if (operation === null || operation.productionId !== address.productionId || typeof operation.parentActionId !== "string") return null;
  const action = await reader.get<Action>(hostedActionPath(address.accountId, operation.parentActionId));
  return action === null ? null : studioActionBudgetId(reader, address, action);
}

/** The room left under the budget an action draws on, or null when it draws on none (or the record was never written). */
export async function studioCallBudgetRoom(reader: StudioReader, address: StudioAddress, actionId: string, operationClass?: OperationClass): Promise<{ readonly budgetId: string; readonly ceilingMicros: number; readonly remainingMicros: number; readonly allowed?: boolean } | null> {
  const action = await reader.get<Action>(hostedActionPath(address.accountId, actionId));
  if (action === null) return null;
  const budgetId = await studioActionBudgetId(reader, address, action);
  if (budgetId === null) return null;
  const budget = await readStudioCallBudget(reader, address, budgetId);
  return budget === null || budget.ceilingMicros === null ? null : { budgetId, ceilingMicros: budget.ceilingMicros, remainingMicros: Math.max(0, budget.ceilingMicros - budget.committedMicros), ...(operationClass === undefined ? {} : { allowed: studioBudgetAllows(budget, address, operationClass) }) };
}
/** The same task definition is bound at quotation and when a hosted read reserves. */
export function studioShotReadTaskDigest(stageId: StudioAgentWorkRecord["stageId"]): string {
  return studioDigest(studioAgentTaskForMedium(loadStudioAgentTasks()[stageId], "picture"));
}

/** The hosted executor and reservation guard must agree on the two permitted model attempts. */
export function studioHostedAgentStepOf(work: StudioAgentWorkRecord, attempt: number): string {
  return `agent/${work.stageId}/${work.kind}/${work.role}/${work.workId}/${work.attempt}/${attempt}`;
}

/** Facts built from the actual judged request, not from a client-supplied budget. */
export interface StudioGateInstrumentAuthority {
 readonly stationId: string;
 readonly instrument: string;
 readonly medium: ControlMedium;
 readonly operation: string;
 readonly checks: readonly string[];
 readonly armingDigest: string;
 readonly identityDigest: string;
 readonly requestDigest: string;
}

export function studioShotInstrumentStep(actionId: string, slot: StudioGateInstrumentSlot): string {
 return `gate-instrument/${studioDigest({ actionId, slot: studioShotAcceptedWorkIdentity(slot) })}`;
}

/** Validate the original owner act, including a separately reviewed release after an epoch change. */
export async function assertStudioShotAcceptanceOrigin(reader: StudioReader, address: StudioAddress, origin: StudioResumeShotAcceptance, epoch: string | null): Promise<StudioShotAcceptance> {
 const [acceptance, journal] = await Promise.all([
  readStudioShotAcceptance(reader, address, origin.candidateId), readStudioActJournal(reader, address),
 ]);
 const entry = journal?.entries[origin.journal.key];
 if (acceptance === null || acceptance.state === "obsolete" || acceptance.callId !== origin.callId
  || studioShotAcceptanceDigest(acceptance) !== origin.acceptanceDigest || entry?.tokenId !== origin.journal.tokenId
  || (entry.authorizedEpoch ?? null) !== acceptance.authorizedEpoch
  || entry.key !== studioDigest(entry.act) || entry.act.kind !== "version" || entry.act.stageId !== "shot-plan") {
  throw new StateConflict("the accepted Shot list origin is unavailable");
 }
 const revision = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, entry.act.artifactId, entry.act.revision));
 if (revision === null || !validateStudioRevision(revision).valid || revision.artifactId !== entry.act.artifactId
  || revision.revision !== entry.act.revision || revision.origin !== "agent_proposal" || revision.proposalId !== acceptance.candidateId
  || !acceptance.shotRefs.some((ref) => ref.artifactId === revision.artifactId && ref.revision === revision.revision && ref.digest === revision.digest)) {
  throw new StateConflict("the accepted Shot list version is unavailable");
 }
 await assertStudioWorkActive(reader, address, epoch);
 if (acceptance.authorizedEpoch !== epoch) {
  const release = await readStudioReviewedRelease(reader, address, epoch);
  if (release === null || !studioResumeShotAcceptanceMatches(release, epoch, origin)) throw new StateConflict("the accepted Shot list was not released");
 }
 return acceptance;
}

/** Load the action and its original acceptance again at every provider boundary. */
export async function assertStudioGateInstrumentAuthority(
 reader: StudioReader, address: StudioAddress, actionId: string, lease: Lease, evidence?: StudioGateInstrumentAuthority,
): Promise<{ readonly budgetId: string; readonly acceptance: StudioShotAcceptance; readonly slot: StudioGateInstrumentSlot } | null> {
 const action = await reader.get<Action>(hostedActionPath(address.accountId, actionId));
 if (action === null || action.id !== actionId || action.productionId !== address.productionId || action.status !== "running"
  || lease.actionId !== actionId || lease.productionId !== address.productionId || action.owner !== lease.owner
  || action.claimId !== lease.claimId || action.epoch !== lease.epoch || action.expiresAtMs !== lease.expiresAtMs
  || (action.workEpoch ?? null) !== (lease.workEpoch ?? null)) throw new StateConflict("the gate claim moved");
 if (action.kind !== STUDIO_GATE_ACTION_KIND) return null;
 const payload = action.payload as unknown as StudioGateActionPayload;
 const current = await readStudioShotAcceptanceReadFence(reader, address);
 const origin = payload?.shotAcceptance;
 const relevant = origin !== undefined || (current !== null && current.state === "pending" && current.slots?.some((slot) =>
  slot.kind === "gate_instrument" && slot.unitId === payload?.unitId && slot.unitKind === payload?.unitKind && slot.gate === payload?.gate));
 if (!relevant) return null;
 if (origin === undefined || payload.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "instrument" || payload.cost !== "judged" || action.paid) {
  throw new StateConflict("the gate has no accepted Shot list origin");
 }
 if (evidence === undefined) throw new StateConflict("the judged request identity is unavailable");
 const acceptance = await assertStudioShotAcceptanceOrigin(reader, address, origin, lease.workEpoch ?? null);
 const budgetId = studioCallBudgetId("stage_call", acceptance.callId);
 const pointer = await readStudioPlanPointer(reader, address);
 if (current?.candidateId !== acceptance.candidateId || action.spendBudgetId !== budgetId || pointer === null || pointer.revision !== payload.planRevision || pointer.digest !== payload.planDigest
  || ((action.authorizedEpoch ?? null) !== (lease.workEpoch ?? null)
   && ((action.authorizedEpoch ?? null) !== acceptance.authorizedEpoch || acceptance.authorizedEpoch === (lease.workEpoch ?? null)))) {
  throw new StateConflict("the accepted gate binding moved");
 }
 const matches = (acceptance.slots ?? []).filter((slot): slot is StudioGateInstrumentSlot =>
  slot.kind === "gate_instrument" && slot.stageId === evidence.stationId && slot.unitId === payload.unitId
  && slot.unitKind === payload.unitKind && slot.gate === payload.gate && slot.instrument === evidence.instrument
  && slot.medium === evidence.medium && slot.operation === evidence.operation
  && studioDigest(slot.checks) === studioDigest(evidence.checks) && slot.bindingDigest === studioDigest(payload.binding)
  && slot.armingDigest === evidence.armingDigest && slot.identityDigest === evidence.identityDigest && slot.requestDigest === evidence.requestDigest);
 if (matches.length !== 1) throw new StateConflict("the confirmed Shot list does not authorize this judged request");
 return { budgetId, acceptance, slot: matches[0]! };
}

/** Dispatch verifies the debit already made, not capacity for a second operation. */
export async function assertStudioGateInstrumentDebit(reader: StudioReader, address: StudioAddress, match: { readonly budgetId: string; readonly acceptance: StudioShotAcceptance; readonly slot: StudioGateInstrumentSlot }, operation: { readonly id: string; readonly parentActionId: string; readonly logicalStepId: string; readonly operationClass?: OperationClass; readonly maximumMicros: number; readonly stationId?: string }): Promise<void> {
 const budget = await readStudioCallBudget(reader, address, match.budgetId);
 const charge = budget?.shotSlotCharges?.find((entry) => entry.slotId === studioShotAcceptedWorkIdentity(match.slot));
 if (budget === null || budget.ceilingMicros !== match.acceptance.ceilingMicros
  || studioDigest(budget.items ?? []) !== studioDigest(match.acceptance.items)
  || operation.operationClass !== "gate-instrument" || operation.stationId !== match.slot.stageId
  || operation.maximumMicros > match.slot.maxAdmissionMicros
  || operation.logicalStepId !== studioShotInstrumentStep(operation.parentActionId, match.slot)
  || charge === undefined || charge.admissions.length > match.slot.attemptLimit
  || charge.committedMicros > match.slot.maximumMicros
  || charge.admissions.filter((entry) => entry.operationId === operation.id && entry.step === operation.logicalStepId).length !== 1) {
  throw new StateConflict("the judged request debit is unavailable");
 }
}

/**
 * Prepares the read-completion marker for the transaction that settles one of a shot's judged instrument reads. It reads only,
 * and returns the write, which the settle runs after its last read. The marker is set only when every gate-instrument slot has
 * exactly one settled read with a complete, validated result bound to this shot. A missing, failed, written-off, duplicate,
 * stale or mismatched read leaves it unset. The marker is progress, so the acceptance digest excludes it.
 */
export async function markStudioShotReadSlotsSettled(tx: Pick<StateTransaction, "get" | "set">, address: { readonly accountId: string; readonly productionId: string }, settled: ProviderOperation, pendingRecord?: StudioJudgedReadRecord | null): Promise<() => void> {
 const unchanged = (): void => {};
 if (settled.state !== "settled" || settled.operationClass !== "gate-instrument" || settled.productionId !== address.productionId || settled.parentActionId === undefined) return unchanged;
 const bound = (await tx.get<Action>(hostedActionPath(address.accountId, settled.parentActionId)))?.payload as unknown as StudioGateActionPayload | undefined;
 const candidateId = bound?.authority === "instrument" && bound.cost === "judged" ? bound.shotAcceptance?.candidateId : undefined;
 if (candidateId === undefined) return unchanged;
 const acceptance = await readStudioShotAcceptance(tx, address, candidateId);
 if (acceptance === null || acceptance.state !== "pending" || acceptance.readSlotsComplete === true) return unchanged;
 const slots = (acceptance.slots ?? []).filter((slot): slot is StudioGateInstrumentSlot => slot.kind === "gate_instrument");
 if (slots.length === 0) return unchanged;
 const budget = await readStudioCallBudget(tx, address, studioCallBudgetId("stage_call", acceptance.callId));
 if (budget === null) return unchanged;
 for (const slot of slots) {
  const usage = budget.shotSlotCharges?.find((entry) => entry.slotId === studioShotAcceptedWorkIdentity(slot));
  if (usage === undefined) return unchanged;
  let reads = 0;
  for (const admission of usage.admissions) {
   const operation = admission.operationId === settled.id ? settled : await tx.get<ProviderOperation>(hostedOperationPath(address.accountId, admission.operationId));
   if (operation === null || operation.id !== admission.operationId || operation.productionId !== address.productionId || operation.state !== "settled"
    || operation.operationClass !== "gate-instrument" || operation.stationId !== slot.stageId || operation.maximumMicros > slot.maxAdmissionMicros
    || operation.parentActionId === undefined || operation.logicalStepId !== admission.step || admission.step !== studioShotInstrumentStep(operation.parentActionId, slot)) continue;
   const judged = admission.operationId === settled.id && pendingRecord != null
    ? studioJudgedReadMatches(pendingRecord, address, operation, slot)
    : await readStudioJudgedRead(tx, address, operation, slot);
   if (judged?.usable !== true) continue;
   const read = (await tx.get<Action>(hostedActionPath(address.accountId, operation.parentActionId)))?.payload as unknown as StudioGateActionPayload | undefined;
   if (read?.authority !== "instrument" || read.cost !== "judged" || read.shotAcceptance?.candidateId !== candidateId || read.unitId !== slot.unitId
    || read.unitKind !== slot.unitKind || read.gate !== slot.gate || studioDigest(read.binding) !== slot.bindingDigest) continue;
   reads += 1;
  }
  if (reads !== 1) return unchanged;
 }
 return () => { tx.set(studioShotAcceptancePath(address, candidateId), { ...acceptance, readSlotsComplete: true } as unknown as Json); };
}

type ShotChargeAction = Pick<Action, "spendBudgetId" | "studioWorkId"> & Partial<Pick<Action, "id" | "productionId" | "kind" | "payload">>;
type ShotSlotCharge = { readonly budgetId: string; readonly acceptance: StudioShotAcceptance; readonly slot: StudioShotAcceptedWorkSlot; readonly step: string };

/** A gate Make again changes startedBy, but the first work record preserves the act it originally followed. */
async function initialShotReadWork(reader: StudioReader, address: StudioAddress, work: StudioAgentWorkRecord | null): Promise<StudioAgentWorkRecord | null> {
  if (work === null || work.kind !== "read" || work.subject?.kind !== "gate" || work.startedBy.kind !== "make_again" || work.attempt === 1) return work;
  const id = studioAgentWorkId(address.productionId, work.stageId, work.kind, work.role, work.inputBindingDigest, 1);
  const initial = await readAgentWork(reader, address, id);
  if (initial === null || initial.attempt !== 1 || initial.stageId !== work.stageId || initial.kind !== work.kind || initial.role !== work.role
    || initial.inputBindingDigest !== work.inputBindingDigest || studioDigest(initial.subject) !== studioDigest(work.subject)) {
    throw new StateConflict("the Shot list read origin is unavailable");
  }
  return initial;
}

/** Resolve a candidate acceptance from the immutable version that created a read or a pre-call gate. */
async function shotAcceptanceForReadOrigin(reader: StudioReader, address: StudioAddress, work: StudioAgentWorkRecord | null): Promise<StudioShotAcceptance | null> {
  if (work === null) return null;
  if (work.stageId === "storyboard" && work.subject?.kind === "revision") {
    const subject = work.subject;
    const study = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, subject.artifactId, subject.revision));
    if (study !== null && validateStudioRevision(study).valid && study.artifactId === subject.artifactId
      && study.revision === subject.revision && study.digest === subject.digest && study.operationId !== undefined) {
      const operation = await reader.get<{ productionId?: unknown; parentActionId?: unknown }>(hostedOperationPath(address.accountId, study.operationId));
      const producer = operation?.productionId === address.productionId && typeof operation.parentActionId === "string"
        ? await reader.get<Action>(hostedActionPath(address.accountId, operation.parentActionId)) : null;
      const payload = producer?.productionId === address.productionId ? producer.payload as unknown as StudioMediaActionPayload : undefined;
      const candidateId = payload?.studyAuthorization?.shotStudy?.candidateId;
      if (candidateId !== undefined) {
        const acceptance = await readStudioShotAcceptance(reader, address, candidateId);
        if (acceptance !== null) return acceptance;
      }
    }
  }
  const version = work.startedBy.kind === "version" && work.startedBy.stageId === "shot-plan";
  const named = version ? /^(.*)\/([1-9][0-9]*)$/.exec(work.startedBy.id) : null;
  const subject = work.stageId === "shot-plan" && work.subject?.kind === "revision" ? work.subject : null;
  if (version && named === null) throw new StateConflict("the Shot list read origin is unavailable");
  const artifactId = named?.[1] ?? subject?.artifactId;
  const revisionNumber = named === null ? subject?.revision : Number(named[2]);
  if (artifactId === undefined || revisionNumber === undefined) return null;
  if (!Number.isSafeInteger(revisionNumber) || revisionNumber < 1) throw new StateConflict("the Shot list read origin is unavailable");
  const revision = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, artifactId, revisionNumber));
  if (revision === null || !validateStudioRevision(revision).valid || revision.artifactId !== artifactId || revision.revision !== revisionNumber) {
    throw new StateConflict("the Shot list read origin is unavailable");
  }
  if (revision.origin !== "agent_proposal" || revision.proposalId === undefined) return null;
  const acceptance = await readStudioShotAcceptance(reader, address, revision.proposalId);
  if (acceptance !== null && !acceptance.shotRefs.some((ref) => ref.artifactId === artifactId && ref.revision === revisionNumber && ref.digest === revision.digest)) {
    throw new StateConflict("the Shot list read origin does not match its acceptance");
  }
  return acceptance;
}

/** Identify work from persisted call/subject provenance, never from a supplied budget id alone. */
async function acceptedShotRead(
  reader: StudioReader, address: StudioAddress, action: ShotChargeAction, work: StudioAgentWorkRecord | null,
  operationClass: OperationClass | undefined, logicalStepId: string | undefined,
): Promise<ShotSlotCharge | null> {
  // Media has its own itemized authority; this guard only owns hosted agent work.
  if (work === null && action.kind !== "studio.agent-work" && action.kind !== "studio.gate") return null;
  const initial = await initialShotReadWork(reader, address, work);
  const [current, origin] = await Promise.all([
    readStudioShotAcceptanceReadFence(reader, address), shotAcceptanceForReadOrigin(reader, address, initial),
  ]);
  const workCall = initial?.startedBy.kind === "stage_call" && initial.startedBy.stageId === "shot-plan" ? initial.startedBy.id : null;
  const namedBudget = action.spendBudgetId ?? work?.budgetId ?? initial?.budgetId;
  const namedCall = namedBudget?.startsWith("stage_call:") ? namedBudget.slice("stage_call:".length) : null;
  const callId = workCall ?? namedCall;
  // Pending acceptances have no call index. Their promoted version carries the durable origin even if the active fence moves.
  const indexed = origin === null && callId !== null && current?.callId !== callId
    ? await (await import("./stage-calls.ts")).readStudioShotAcceptanceForCall(reader, address, callId) : null;
  const accepted: StudioShotAcceptance | null = origin ?? indexed ?? current;
  if (accepted === null) return null;
  const budgetId = studioCallBudgetId("stage_call", accepted.callId);
  const workBudget = work === null ? null : await studioWorkBudgetId(reader, address, work);
  const subject = work?.subject;
  const promoted = work?.stageId === "shot-plan" && subject?.kind === "revision"
    && accepted.shotRefs.some((ref) => ref.artifactId === subject.artifactId
      && (accepted.state !== "obsolete" || (ref.revision === subject.revision && ref.digest === subject.digest)));
  // A Board rejection can inherit the Shot list as its input while paying for a new study under its own decision. Distinguish
  // that case by the study's persisted producer and confirmation, not by the read's mutable budgetId.
  let separatelyPricedBoardStudy = false;
  let producedUnderAcceptance = false;
  const frozenStudy = work?.stageId === "storyboard" && subject?.kind === "revision"
    && accepted.studies.some((study) => study.artifactId === subject.artifactId);
  if (work?.stageId === "storyboard" && subject?.kind === "revision") {
    const [pointer, revision] = await Promise.all([
      reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, subject.artifactId)),
      reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, subject.artifactId, subject.revision)),
    ]);
    if (revision?.operationId !== undefined) {
      const operation = await reader.get<{ id?: unknown; productionId?: unknown; parentActionId?: unknown; operationClass?: unknown }>(hostedOperationPath(address.accountId, revision.operationId));
      const producer = typeof operation?.parentActionId === "string" ? await reader.get<Action>(hostedActionPath(address.accountId, operation.parentActionId)) : null;
      const payload = producer?.payload as unknown as StudioMediaActionPayload | undefined;
      const result = producer?.result;
      const producerBudget = producer === null ? null : await studioActionBudgetId(reader, address, producer);
      producedUnderAcceptance = producerBudget === budgetId;
      if (producerBudget !== null && producerBudget !== budgetId && producerBudget !== STUDIO_UNPRICED_BUDGET
        && workBudget === producerBudget && (action.spendBudgetId === undefined || action.spendBudgetId === producerBudget)
        && pointer !== null && validateStudioPointer(pointer).valid && pointer.revision === subject.revision && pointer.digest === subject.digest
        && validateStudioRevision(revision).valid && revision.artifactId === subject.artifactId && revision.revision === subject.revision && revision.digest === subject.digest
        && operation?.id === revision.operationId && operation.productionId === address.productionId && operation.operationClass === "board-study"
        && producer !== null && producer.id === operation.parentActionId && producer.productionId === address.productionId && producer.kind === STUDIO_MEDIA_ACTION_KIND
        && producer.status === "succeeded" && payload?.format === STUDIO_MEDIA_ACTION_FORMAT && payload.result?.artifactId === subject.artifactId
        && result !== null && typeof result === "object" && !Array.isArray(result) && result.outcome === "result"
        && result.artifactId === subject.artifactId && result.revision === subject.revision && result.digest === subject.digest
        && result.operationId === revision.operationId) {
        const source = await readStudioCallBudget(reader, address, producerBudget);
        const stamp = payload.studyAuthorization?.request;
        const priced = source?.items?.some((item) => item.stageId === "storyboard" && item.operationClass === "board-study"
          && item.subject === subject.artifactId && item.state === "priced");
        separatelyPricedBoardStudy = source?.ceilingMicros != null && source.stageId === "storyboard" && priced === true
          && source.confirmedBy === accepted.owner.accountId && typeof source.confirmedAt === "string" && Number.isFinite(Date.parse(source.confirmedAt))
          && stamp?.budgetId === producerBudget && typeof stamp.workDigest === "string"
          && ((source.decisionKind === "send_back" && source.boardStudies?.some((study) => study.artifactId === subject.artifactId && study.workDigest === stamp.workDigest) === true)
            || source.decisionKind === "make_again");
      }
    }
  }
  const initialBudget = initial === null || initial === work ? workBudget : await studioWorkBudgetId(reader, address, initial);
  const relevant = (origin !== null && (!separatelyPricedBoardStudy || accepted.state === "obsolete")) || action.spendBudgetId === budgetId || workBudget === budgetId || initialBudget === budgetId || producedUnderAcceptance
    || (workCall === accepted.callId && !separatelyPricedBoardStudy) || (frozenStudy && !separatelyPricedBoardStudy) || promoted;
  if (!relevant) return null;
  const refuse = (): never => { throw new StateConflict("the confirmed Shot list does not authorize this read"); };
  if (accepted.state === "obsolete") return refuse();
  if (operationClass !== "model-review" || work === null || work.kind !== "read" || subject == null
    || work.executor !== "studio" || accepted.executor?.choice !== "studio" || accepted.readSlotsComplete !== true
    || accepted.slots === undefined || accepted.ceilingMicros === null || action.id === undefined
    || action.productionId !== address.productionId || action.studioWorkId !== work.workId
    || (action.spendBudgetId !== undefined && action.spendBudgetId !== budgetId)
    || (work.budgetId !== undefined && work.budgetId !== budgetId) || (workBudget !== null && workBudget !== budgetId)
    || studioDigest(await readAgentExecutor(reader, address.accountId)) !== studioDigest(accepted.executor)) return refuse();
  if (work.startedBy.person.kind !== "person" || work.startedBy.person.accountId !== accepted.owner.accountId
    || work.workId !== studioAgentWorkId(address.productionId, work.stageId, work.kind, work.role, work.inputBindingDigest, work.attempt)) return refuse();
  const task = studioAgentTaskForMedium(loadStudioAgentTasks()[work.stageId], "picture");
  const taskDigest = studioDigest(task);
  const gate = subject.kind === "gate";
  const enabled = task.reads.some((read) => read.enabled && read.role === work.role && (gate ? read.gate : !read.gate))
    || (gate && task.make?.enabled === true && task.make.returns === "read" && task.make.gate && task.make.role === work.role);
  if (!enabled) return refuse();
  let matches: readonly StudioShotAcceptedWorkSlot[] = [];
  if (subject.kind === "revision") {
    const payload = action.payload as { readonly format?: unknown; readonly workId?: unknown; readonly logicalStepId?: unknown; readonly operationClass?: unknown; readonly stationId?: unknown } | undefined;
    if (action.kind !== STUDIO_AGENT_WORK_ACTION_KIND || payload?.format !== STUDIO_AGENT_WORK_ACTION_FORMAT
      || payload.workId !== work.workId || payload.logicalStepId !== studioHostedAgentStepOf(work, 1)
      || payload.operationClass !== operationClass || payload.stationId !== work.stageId
      || work.inputBindingDigest !== studioDigest({ subject, role: work.role })) return refuse();
    if (accepted.state !== "recorded") return refuse();
    const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, subject.artifactId));
    const revision = await reader.get<StudioRevision>(studioArtifactRevisionPath(address.accountId, address.productionId, subject.artifactId, subject.revision));
    if (pointer === null || revision === null || !validateStudioPointer(pointer).valid || !validateStudioRevision(revision).valid
      || pointer.revision !== subject.revision || pointer.digest !== subject.digest || revision.artifactId !== subject.artifactId
      || revision.revision !== subject.revision || revision.digest !== subject.digest) return refuse();
    if (work.stageId === "shot-plan") {
      matches = accepted.slots.filter((slot) => slot.kind === "revision_read" && slot.stageId === work.stageId
        && slot.role === work.role && slot.taskDigest === taskDigest && studioDigest(slot.subject) === studioDigest({
          artifactId: subject.artifactId, revision: subject.revision, digest: subject.digest,
        }));
    } else if (work.stageId === "storyboard" && revision.operationId !== undefined) {
      const operation = await reader.get<{ productionId?: unknown; parentActionId?: unknown; operationClass?: unknown }>(hostedOperationPath(address.accountId, revision.operationId));
      const producer = operation && typeof operation.parentActionId === "string"
        ? await reader.get<Action>(hostedActionPath(address.accountId, operation.parentActionId)) : null;
      const payload = producer?.payload as unknown as StudioMediaActionPayload | undefined;
      const result = producer?.result;
      const auth = payload?.studyAuthorization?.shotStudy;
      if (operation?.productionId !== address.productionId || operation.operationClass !== "board-study"
        || producer?.productionId !== address.productionId || producer.status !== "succeeded"
        || payload?.result?.artifactId !== subject.artifactId || payload.studyAuthorization?.callId !== accepted.callId
        || auth?.candidateId !== accepted.candidateId || result === null || typeof result !== "object" || Array.isArray(result)
        || result.outcome !== "result" || result.artifactId !== subject.artifactId || result.revision !== subject.revision
        || result.digest !== subject.digest || await studioActionBudgetId(reader, address, producer) !== budgetId) return refuse();
      matches = accepted.slots.filter((slot) => slot.kind === "study_read" && slot.stageId === work.stageId
        && slot.role === work.role && slot.taskDigest === taskDigest && slot.artifactId === subject.artifactId
        && slot.workDigest === auth.workDigest);
    }
  } else if (subject.kind === "gate") {
    const payload = action.payload as unknown as StudioGateActionPayload | undefined;
    if (action.id !== subject.actionId || action.kind !== STUDIO_GATE_ACTION_KIND || payload?.format !== STUDIO_GATE_ACTION_FORMAT
      || payload.authority !== "agent" || work.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) return refuse();
    matches = accepted.slots.filter((slot) => slot.kind === "gate_check" && slot.stageId === work.stageId
      && slot.role === work.role && slot.taskDigest === taskDigest && slot.unitId === payload.unitId
      && slot.gate === payload.gate && slot.bindingDigest === studioDigest(payload.binding)
      && (accepted.state === "recorded" || slot.preCall));
  }
  if (matches.length !== 1 || logicalStepId === undefined) return refuse();
  const slot = matches[0]!;
  if (!Array.from({ length: slot.attemptLimit }, (_, index) => studioHostedAgentStepOf(work, index + 1)).includes(logicalStepId)) return refuse();
  return { budgetId, acceptance: accepted, slot, step: logicalStepId };
}


/**
 * Counts an admitted operation against its budget. The read and the refusal happen where the caller reads (the transaction
 * takes every read before its first write); the returned function writes the new total and is called with the other writes.
 * Refuses when the confirmed price has no room.
 */
export async function prepareStudioCallBudgetCharge(tx: StudioReader & { set(path: string, value: unknown): void }, address: StudioAddress, action: ShotChargeAction, micros: number, operationClass: OperationClass | undefined, logicalStepId?: string, operationId?: string, operationBindingDigest?: string, instrument?: { readonly budgetId: string; readonly acceptance: StudioShotAcceptance; readonly slot: StudioGateInstrumentSlot } | null): Promise<() => void> {
  if (!Number.isSafeInteger(micros) || micros < 0) throw new StateConflict("invalid call budget charge");
  const work = action.studioWorkId === undefined ? null : await readAgentWork(tx, address, action.studioWorkId);
  const shot: ShotSlotCharge | null = instrument != null && logicalStepId !== undefined
    ? { ...instrument, step: logicalStepId }
    : await acceptedShotRead(tx, address, action, work, operationClass, logicalStepId);
  const budgetId = shot?.budgetId ?? action.spendBudgetId ?? (work === null ? null : await studioWorkBudgetId(tx, address, work));
  if (work !== null && (!await hasStudioEditorialMakeConfirmation(tx, address, work, "studio")
    || (studioEditorialMakeNeedsConfirmation(work) && (work.executor !== "studio" || budgetId !== studioEditorialMakeBudgetId(work.workId))))) throw new StudioEditorialBudgetUnconfirmed();
  const budget = budgetId === null ? null : await readStudioCallBudget(tx, address, budgetId);
  if (shot !== null && (budget === null || budget.ceilingMicros !== shot.acceptance.ceilingMicros
    || studioDigest(budget.items ?? []) !== studioDigest(shot.acceptance.items))) throw new StateConflict("the confirmed Shot list budget is unavailable");
  // Checked here and again at admission: media spend never reserves without a finite price an owner confirmed for the act that started it.
  if (studioSpendNeedsConfirmedPrice(address, operationClass) && (budget === null || budget.ceilingMicros === null)) throw new StudioConfirmedPriceRequired();
  if (budget === null || budget.ceilingMicros === null) {
    if (work !== null && isStudioEditorialStage(work.stageId)) throw new StudioEditorialBudgetUnconfirmed();
    return () => { };
  }
  const remaining = budget.ceilingMicros - budget.committedMicros;
  if (micros > remaining || !studioBudgetAllows(budget, address, operationClass)) throw new StudioCallBudgetExceeded(budget.ceilingMicros, Math.max(0, remaining), micros);
  let shotSlotCharges = budget.shotSlotCharges;
  if (shot !== null) {
    const slotId = studioShotAcceptedWorkIdentity(shot.slot);
    const usage = shotSlotCharges?.find((entry) => entry.slotId === slotId);
    const used = usage?.admissions.length ?? 0;
    const available = shot.slot.maximumMicros - (usage?.committedMicros ?? 0);
    if (used >= shot.slot.attemptLimit || micros > available || (shot.slot.kind !== "gate_instrument" && work === null)
      || (shot.slot.kind === "gate_instrument" && (micros > shot.slot.maxAdmissionMicros || action.id === undefined || shot.step !== studioShotInstrumentStep(action.id, shot.slot)))
      || typeof operationId !== "string" || !/^operation-[a-f0-9]{64}$/.test(operationId)
      || typeof operationBindingDigest !== "string" || operationBindingDigest.length === 0
      || usage?.admissions.some((entry) => entry.operationId === operationId)) {
      throw new StudioCallBudgetExceeded(budget.ceilingMicros, Math.max(0, Math.min(remaining, available)), micros);
    }
    const last = usage?.admissions.at(-1);
    if (last === undefined) {
      if (shot.slot.kind !== "gate_instrument" && (work === null || shot.step !== studioHostedAgentStepOf(work, 1))) throw new StateConflict("the first Shot list read attempt is missing");
    } else {
      const prior = await tx.get<{ id?: unknown; productionId?: unknown; parentActionId?: unknown; logicalStepId?: unknown; inputBindingDigest?: unknown; operationClass?: unknown; state?: unknown; maximumMicros?: unknown; actualMicros?: unknown; accounting?: { basis?: unknown } }>(hostedOperationPath(address.accountId, last.operationId));
      if (prior?.id !== last.operationId || prior.productionId !== address.productionId || prior.parentActionId !== action.id
        || prior.logicalStepId !== last.step || prior.operationClass !== shot.slot.operationClass) throw new StateConflict("the earlier Shot list read admission is unavailable");
      if (last.step === shot.step) {
        if (prior.state !== "not_submitted" || prior.actualMicros !== 0 || prior.accounting?.basis !== "proven_not_submitted"
          || prior.inputBindingDigest !== operationBindingDigest || typeof prior.maximumMicros !== "number" || micros > prior.maximumMicros) {
          throw new StateConflict("the earlier Shot list read was not proven unsent");
        }
      } else if (shot.slot.kind === "gate_instrument" || work === null || last.step !== studioHostedAgentStepOf(work, 1) || shot.step !== studioHostedAgentStepOf(work, 2) || prior.state !== "settled") {
        throw new StateConflict("the earlier Shot list read has not settled");
      }
    }
    const next = { slotId, committedMicros: (usage?.committedMicros ?? 0) + micros,
      admissions: [...(usage?.admissions ?? []), { step: shot.step, operationId }] };
    shotSlotCharges = [...(shotSlotCharges ?? []).filter((entry) => entry.slotId !== slotId), next];
  }
  const allowance = budget.allowance === undefined || !studioSpendNeedsConfirmedPrice(address, operationClass)
    ? budget.allowance
    : budget.allowance.map((entry) => entry.operationClass === operationClass ? { ...entry, used: entry.used + 1 } : entry);
  return () => { tx.set(studioCallBudgetPath(address, budget.budgetId), { ...budget, committedMicros: budget.committedMicros + micros, ...(allowance === undefined ? {} : { allowance }), ...(shotSlotCharges === undefined ? {} : { shotSlotCharges }) }); };
}

/** A media price is usable only when it has both a finite ceiling and an itemized allowance. */
export async function readStudioFiniteCallBudgetId(reader: StudioReader, address: StudioAddress, budgetId: string): Promise<string | null> {
  const budget = await readStudioCallBudget(reader, address, budgetId);
  return budget === null || budget.ceilingMicros === null || budget.allowance === undefined ? null : budgetId;
}

export const STUDIO_CONFIRMED_PRICE_REQUIRED = "This make needs a confirmed price with a limit, and none covers it. Nothing was sent or reserved.";

/**
 * Whether a provider operation in this production needs a finite price an owner confirmed for the act that started it. Media
 * (every class that is not analysis) does; an unknown class counts as media. Analysis spend keeps PR #328's rule, and the shared
 * library's fee flow is approved through its own fee, not a call or decision.
 */
export function studioSpendNeedsConfirmedPrice(address: StudioAddress, operationClass: OperationClass | undefined): boolean {
  if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) return false;
  if (operationClass === undefined) return true;
  return OPERATION_CLASSES[operationClass]?.spendClass !== "analysis";
}

/** The reservation of a media operation that no finite confirmed price covers. */
export class StudioConfirmedPriceRequired extends StateConflict {
  constructor() { super(STUDIO_CONFIRMED_PRICE_REQUIRED); this.name = "StudioConfirmedPriceRequired"; }
}
