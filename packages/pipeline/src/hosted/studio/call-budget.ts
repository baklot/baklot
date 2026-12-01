import type { StudioAgentExecutorChoice } from "../../../../core/src/studio/agent-executor.ts";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { hostedOperationPath } from "../operation-paths.ts";
import { readOperationLedger } from "../operation-ledger.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action } from "../production-state.ts";
import { readAgentExecutor, type AgentExecutorChoice } from "./agent-executor.ts";
import { readAgentWork } from "./agent-records.ts";
import { studioReviewChallengePath, studioReviewDecisionPath } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import type { StudioPerson } from "./contract.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { OPERATION_CLASSES, type OperationClass } from "../../../../core/src/operation-classes.ts";
import type { StudioAllowanceEntry, StudioPricedItem } from "./ceiling-types.ts";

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

export function isStudioEditorialStage(stageId: string): boolean {
  return ["cut", "continuity", "sound-edit", "cut-review", "picture", "mix", "titles-captions", "qc"].includes(stageId);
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
      && new Set(budget.allowance.map((entry) => entry.operationClass)).size === budget.allowance.length));
}

export async function readStudioCallBudget(reader: StudioReader, address: StudioAddress, budgetId: string, options: { readonly animatic?: boolean } = {}): Promise<StudioCallBudget | null> {
  const raw = await reader.get<unknown>(studioCallBudgetPath(address, budgetId));
  if (raw === null) return null;
  if (!valid(raw, budgetId)) throw new StateConflict("invalid call budget");
  if (raw.allowance !== undefined) return raw;
  const challengeId = budgetId.startsWith("decision:") ? budgetId.slice("decision:".length) : null;
  const challenge = challengeId === null ? null : await reader.get<{ readonly challenge?: { readonly stage?: unknown; readonly decision?: unknown } }>(studioReviewChallengePath(address.accountId, address.productionId, challengeId));
  const greenlight = challenge?.challenge?.stage === "board" && challenge.challenge.decision === "approve";
  if (!greenlight && !(options.animatic === true && challengeId !== null) && !budgetId.startsWith("animatic:")) return raw;
  return { ...raw, allowance: await legacyAnimaticAllowance(reader, address, raw, challengeId) };
}

/** Reconstruct only consent that survived with the decision, including its already-reserved operations. */
async function legacyAnimaticAllowance(reader: StudioReader, address: StudioAddress, budget: StudioCallBudget, challengeId: string | null): Promise<readonly StudioAllowanceEntry[]> {
  let items: unknown = budget.items;
  if (items === undefined && challengeId !== null) {
    // Read the prepared decision's price record directly: the price-fence module reaches stage-calls, which imports this module.
    const prepared = await reader.get<{ readonly format?: string; readonly ceilingMicros?: unknown; readonly items?: unknown } | null>(`${hostedProductionPath(address.accountId, address.productionId)}/priceFences/${challengeId}`);
    if (prepared?.format === "studio-price-fence-v1" && prepared.ceilingMicros === budget.ceilingMicros) items = prepared.items;
  }
  if (!Array.isArray(items) || !items.every((item) => item !== null && typeof item === "object"
    && typeof item.stageId === "string" && Object.hasOwn(OPERATION_CLASSES, item.operationClass)
    && (item.subject === null || typeof item.subject === "string")
    && Number.isSafeInteger(item.quantity) && item.quantity > 0 && Number.isSafeInteger(item.attempts) && item.attempts > 0
    && (item.state === "priced" ? Number.isSafeInteger(item.maximumMicros) && item.maximumMicros >= 0
      : (item.state === "held" || item.state === "connected") && item.maximumMicros === null))) return [];
  const allowance = studioAllowance(items as StudioPricedItem[]);
  if (budget.committedMicros === 0) return allowance;
  const ledger = await readOperationLedger(reader, address.accountId, address.productionId);
  const actions = new Map<string, Action>();
  const used = new Map<string, number>();
  let committed = 0;
  for (const entry of ledger) {
    let action = actions.get(entry.actionId);
    if (action === undefined) {
      const found = await reader.get<Action>(hostedActionPath(address.accountId, entry.actionId));
      if (found === null || found.id !== entry.actionId || found.productionId !== address.productionId) return [];
      actions.set(entry.actionId, found);
      action = found;
    }
    if (await studioActionBudgetId(reader, address, action) !== budget.budgetId) continue;
    const operation = await reader.get<{ readonly productionId?: unknown; readonly parentActionId?: unknown; readonly operationClass?: unknown; readonly maximumMicros?: unknown }>(hostedOperationPath(address.accountId, entry.operationId));
    if (operation?.productionId !== address.productionId || operation.parentActionId !== action.id
      || (operation.operationClass !== undefined && operation.operationClass !== entry.operationClass)
      || typeof operation.maximumMicros !== "number" || !Number.isSafeInteger(operation.maximumMicros) || operation.maximumMicros <= 0) return [];
    committed += operation.maximumMicros;
    if (!Number.isSafeInteger(committed)) return [];
    used.set(entry.operationClass, (used.get(entry.operationClass) ?? 0) + 1);
  }
  if (committed !== budget.committedMicros) return [];
  if (allowance.some((entry) => (used.get(entry.operationClass) ?? 0) > entry.operations)) return [];
  return allowance.map((entry) => ({ ...entry, used: used.get(entry.operationClass) ?? 0 }));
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

/** Other legacy budgets and analysis remain unrestricted; an animatic legacy budget is restricted when read. */
export function studioBudgetAllows(budget: StudioCallBudget, address: StudioAddress, operationClass: OperationClass | undefined): boolean {
  if (budget.allowance === undefined || !studioSpendNeedsConfirmedPrice(address, operationClass)) return true;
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
  const budget = await readStudioCallBudget(reader, address, budgetId, { animatic: operationClass === "scratch-narration" || operationClass === "temp-score" });
  return budget === null || budget.ceilingMicros === null ? null : { budgetId, ceilingMicros: budget.ceilingMicros, remainingMicros: Math.max(0, budget.ceilingMicros - budget.committedMicros), ...(operationClass === undefined ? {} : { allowed: studioBudgetAllows(budget, address, operationClass) }) };
}

/**
 * Counts an admitted operation against its budget. The read and the refusal happen where the caller reads (the transaction
 * takes every read before its first write); the returned function writes the new total and is called with the other writes.
 * Refuses when the confirmed price has no room.
 */
export async function prepareStudioCallBudgetCharge(tx: StudioReader & { set(path: string, value: unknown): void }, address: StudioAddress, action: Pick<Action, "spendBudgetId" | "studioWorkId">, micros: number, operationClass: OperationClass | undefined): Promise<() => void> {
  const work = action.studioWorkId === undefined ? null : await readAgentWork(tx, address, action.studioWorkId);
  const budgetId = action.spendBudgetId ?? (work === null ? null : await studioWorkBudgetId(tx, address, work));
  if (work !== null && (!await hasStudioEditorialMakeConfirmation(tx, address, work, "studio")
    || (studioEditorialMakeNeedsConfirmation(work) && (work.executor !== "studio" || budgetId !== studioEditorialMakeBudgetId(work.workId))))) throw new StudioEditorialBudgetUnconfirmed();
  const budget = budgetId === null ? null : await readStudioCallBudget(tx, address, budgetId, { animatic: operationClass === "scratch-narration" || operationClass === "temp-score" });
  // Checked here and again at admission: media spend never reserves without a finite price an owner confirmed for the act that started it.
  if (studioSpendNeedsConfirmedPrice(address, operationClass) && (budget === null || budget.ceilingMicros === null)) throw new StudioConfirmedPriceRequired();
  if (budget === null || budget.ceilingMicros === null) {
    if (work !== null && isStudioEditorialStage(work.stageId)) throw new StudioEditorialBudgetUnconfirmed();
    return () => {};
  }
  const remaining = budget.ceilingMicros - budget.committedMicros;
  if (micros > remaining || !studioBudgetAllows(budget, address, operationClass)) throw new StudioCallBudgetExceeded(budget.ceilingMicros, Math.max(0, remaining), micros);
  const allowance = budget.allowance === undefined || !studioSpendNeedsConfirmedPrice(address, operationClass)
    ? budget.allowance
    : budget.allowance.map((entry) => entry.operationClass === operationClass ? { ...entry, used: entry.used + 1 } : entry);
  return () => { tx.set(studioCallBudgetPath(address, budget.budgetId), { ...budget, committedMicros: budget.committedMicros + micros, ...(allowance === undefined ? {} : { allowance }) }); };
}

/**
 * The budget id when its record exists and confirms a finite ceiling, else null. An unbounded record (a call whose most could not be
 * known, which the person confirmed knowing that) limits nothing, so it authorizes no paid production audio.
 */
export async function readStudioFiniteCallBudgetId(reader: StudioReader, address: StudioAddress, budgetId: string): Promise<string | null> {
  const budget = await readStudioCallBudget(reader, address, budgetId);
  return budget === null || budget.ceilingMicros === null ? null : budgetId;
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
