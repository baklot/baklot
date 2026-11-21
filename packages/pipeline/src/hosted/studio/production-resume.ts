import { operationCapFor, type OperationClassSettings } from "../../../../core/src/operation-class-settings.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import { productionBudgetPath, reservationPath, stationBudgetPath, type Budget, type Reservation } from "../budget-state.ts";
import { readOperationLedger, ledgerAmounts } from "../operation-ledger.ts";
import { readOperationClassSettingsInTransaction } from "../operation-class-settings.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { hostedAccountKey, hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { readStudioActJournal } from "./act-journal.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { readAgentWork, readAgentWorkIndex } from "./agent-records.ts";
import { studioArtifactPointerPath, studioDigest, studioHeadPath, type StudioGateActionPayload, type StudioGenerateActionPayload, type StudioPerson, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND, STUDIO_GENERATE_ACTION_FORMAT, STUDIO_GENERATE_ACTION_KIND } from "./kind.ts";
import { parseStudioIndex, studioIndexPath } from "./production-index.ts";
import { readStudioRendererWait } from "./renderer-wait.ts";
import { readStudioResumeHold, readStudioWorkFence, studioResumeHoldPath, type StudioResumeHold, type StudioResumeItem, type StudioResumeRefusalCode, type StudioResumeView } from "./resume-hold.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { parseStudioTitle, studioTitlePath } from "./title.ts";
import { prepareStudioOpenWork, readStudioAfterWork } from "./work-index.ts";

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

function owner(address: StudioAddress, person: StudioPerson): void {
  if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioResumeRefused("not_found", "Production not found.");
}
function limitsLink(address: StudioAddress): readonly { readonly text: string; readonly path: string }[] {
  return [{ text: "Review limits", path: `/account/limits?${new URLSearchParams({ productionId: address.productionId })}` }];
}
function refusal(address: StudioAddress, code: StudioResumeRefusalCode): StudioResumeRefused {
  const messages: Record<StudioResumeRefusalCode, string> = {
    archived: "Restore this production before reviewing its waiting work.",
    not_paused: "This production is not paused.",
    hold_changed: "The production was archived again. Review its waiting work before resuming.",
    preview_changed: "Waiting work or limits changed. Review the updated information before resuming.",
    budget_unavailable: "The current Studio limits do not allow this work to start.",
    unresolved_work: "Some earlier work could not be verified. Resolve it before resuming.",
  };
  const productionPath = `/studio/${encodeURIComponent(address.productionId)}`;
  const links = code === "budget_unavailable" ? limitsLink(address)
    : code === "hold_changed" || code === "preview_changed"
      ? [{ text: "Review waiting work", path: `${productionPath}/resume` }]
      : [{ text: "Open the production", path: productionPath }];
  return new StudioResumeRefused(code, messages[code], links);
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
interface WorkRow {
  readonly item: StudioResumeItem;
  readonly stageId: string | null;
  readonly operationClass: OperationClass | null;
}
interface ResumeSnapshot {
  readonly view: StudioResumeView;
  readonly hold: StudioResumeHold;
}
interface PreparedResumeSnapshot {
  readonly production: Production;
  readonly actions: readonly Action[];
}

/** Outside listing detects newly enqueued actions through the production-revision fence. */
async function prepareSnapshot(rt: StudioRuntime, address: StudioAddress): Promise<PreparedResumeSnapshot> {
  const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || production.id !== address.productionId) throw new StudioResumeRefused("not_found", "Production not found.");
  const actions = await rt.db.listActions(hostedAccountKey(address.accountId), address.productionId);
  if (actions.some((action) => typeof action.id !== "string" || action.id.length === 0 || Buffer.byteLength(action.id, "utf8") > 500)
    || new Set(actions.map((action) => action.id)).size !== actions.length) throw refusal(address, "unresolved_work");
  return { production, actions };
}

/** Reads all authoritative inputs in one transaction; never contacts a provider or writes. */
async function snapshotInTransaction(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, prepared: PreparedResumeSnapshot): Promise<ResumeSnapshot> {
  const [index, production, fence, hold, rawTitle, budget, executor, settings, agentIndex, waits, journal, afterWork, head, plan] = await Promise.all([
    tx.get<unknown>(studioIndexPath(address.accountId)), tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
    readStudioWorkFence(tx, address), readStudioResumeHold(tx, address), tx.get<unknown>(studioTitlePath(address.accountId, address.productionId)),
    tx.get<unknown>(productionBudgetPath(address.accountId, address.productionId)), readAgentExecutor(tx, address.accountId),
    readOperationClassSettingsInTransaction(tx, address.accountId), readAgentWorkIndex(tx, address), readStudioRendererWait(tx, address),
    readStudioActJournal(tx, address), readStudioAfterWork(tx, address), tx.get<unknown>(studioHeadPath(address.accountId, address.productionId)),
    tx.get<unknown>(studioArtifactPointerPath(address.accountId, address.productionId, "production-plan")),
  ]);
  if (!accountListed(index, address.productionId) || production === null || production.id !== address.productionId) throw new StudioResumeRefused("not_found", "Production not found.");
  if (fence.state === "archived") throw refusal(address, "archived");
  if (fence.state !== "paused" || hold === null || hold.state !== "held") throw refusal(address, "not_paused");
  if (!Number.isSafeInteger(production.revision) || production.revision < 0 || production.revision !== prepared.production.revision) throw new StateConflict("resume snapshot moved");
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
  for (let i = 0; i < ledger.length; i++) {
    const entry = ledger[i]!, operation = operations[i], reservation = reservations[i];
    if (!operation || operation.id !== entry.operationId || operation.productionId !== address.productionId || operation.parentActionId !== entry.actionId
      || !reservation || reservation.actionId !== entry.operationId || reservation.productionId !== address.productionId) { unresolved = true; continue; }
    try { ledgerAmounts(reservation); } catch { unresolved = true; continue; }
    if ((operation.state !== "settled" && operation.state !== "not_submitted") || reservation.status !== "settled"
      || reservation.accounting?.basis === "metered_list_price") unresolved = true;
  }
  const rows: WorkRow[] = [];
  for (let i = 0; i < agentIndex.open.length; i++) {
    const entry = agentIndex.open[i]!, work = agentRecords[i];
    if (!work || work.workId !== entry.workId || work.stageId !== entry.stageId || work.state !== entry.state || work.executor !== entry.executor || work.kind !== entry.kind) { unresolved = true; continue; }
    const blocked = work.state === "held" || work.state === "unusable";
    const external = (work.executor ?? executor.choice) === "assistant";
    rows.push({ stageId: work.stageId, operationClass: external ? null : work.kind === "read" ? "model-review" : "agent-authoring", item: {
      id: `agent:${work.workId}`, kind: "agent", label: `${stageLabel(work.stageId)}: ${work.kind === "read" ? "review" : work.kind === "revise" ? "revision" : "work"}`,
      availability: blocked ? "blocked" : work.state === "queued" ? "ready" : "waiting", cost: external ? "external" : "priced_at_start",
    } });
  }
  for (let i = 0; i < waits.length; i++) {
    const wait = waits[i]!, action = waitActions[i];
    const payload = action?.payload as unknown as StudioGenerateActionPayload | undefined;
    if (!action || action.id !== wait.actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GENERATE_ACTION_KIND
      || (action.status !== "succeeded" && action.status !== "failed") || !payload || payload.format !== STUDIO_GENERATE_ACTION_FORMAT
      || payload.mode !== "transform" || payload.logicalStepId !== wait.logicalStepId || payload.unitId !== wait.unitId
      || payload.shotId !== wait.shotId || payload.artifact !== wait.artifact || payload.attempt !== wait.attempt || payload.inputDigest !== wait.inputDigest) {
      unresolved = true;
      continue;
    }
    const result = action.result;
    const held = result !== null && typeof result === "object" && !Array.isArray(result)
      && result.outcome === "held" && result.reason === "renderer_unavailable";
    rows.push({ stageId: null, operationClass: null, item: { id: `renderer:${wait.logicalStepId}`, kind: "renderer",
      label: `Shot ${wait.shotId}: ${wait.artifact === "shot-still" ? "still" : "take"} renderer`,
      availability: held ? "ready" : "blocked", cost: "no_studio_charge" } });
  }
  for (const entry of Object.values(journal?.entries ?? {})) {
    const stageId = "stageId" in entry.act ? entry.act.stageId : null;
    const compileOnly = entry.act.kind === "compile_only";
    rows.push({ stageId, operationClass: null, item: { id: `continuation:${entry.key}`, kind: "continuation",
      label: compileOnly ? "Update the production plan" : `${stageLabel(stageId)}: continue accepted work`,
      availability: "ready", cost: compileOnly ? "no_studio_charge" : "priced_at_start" } });
  }
  for (let i = 0; i < obligationIds.length; i++) {
    const id = obligationIds[i]!, action = obligationActions[i];
    if (!action || action.id !== id || action.productionId !== address.productionId) { unresolved = true; continue; }
    rows.push({ stageId: null, operationClass: null, item: { id: `after-work:${id}`, kind: "continuation", label: "Continue finished work", availability: action.status === "succeeded" || action.status === "failed" ? "ready" : "waiting", cost: "priced_at_start" } });
  }
  for (let i = 0; i < prepared.actions.length; i++) {
    const original = prepared.actions[i]!, action = actions[i];
    if (!action || action.id !== original.id || action.productionId !== address.productionId) { unresolved = true; continue; }
    if (action.status !== "pending" && action.status !== "running") continue;
    const payload = action.payload as unknown as StudioGateActionPayload;
    if (action.kind !== STUDIO_GATE_ACTION_KIND || !payload || payload.format !== STUDIO_GATE_ACTION_FORMAT || (payload.authority !== "agent" && payload.authority !== "instrument")) { unresolved = true; continue; }
    const external = payload.authority === "agent" && executor.choice === "assistant";
    const free = payload.authority === "instrument" && payload.cost === "free";
    rows.push({ stageId: null, operationClass: external || free ? null : payload.authority === "agent" ? "model-review" : "gate-instrument", item: {
      id: `gate:${action.id}`, kind: "gate", label: `${payload.unitId}: ${payload.gate} check`, availability: payload.authority === "agent" ? "waiting" : "ready",
      cost: external ? "external" : free ? "no_studio_charge" : "priced_at_start",
    } });
  }
  rows.sort((a, b) => a.item.kind.localeCompare(b.item.kind) || a.item.label.localeCompare(b.item.label) || a.item.id.localeCompare(b.item.id));
  const releasableMetered = rows.filter((row) => row.item.availability !== "blocked" && row.item.cost === "priced_at_start");
  let unavailable = budget.breached || budget.spentMicros + budget.reservedMicros > budget.limitMicros || (releasableMetered.length > 0 && room(budget) <= 0);
  const byStage = new Map(stages.map((stage, i) => [stage.id as string, stageBudgets[i] ?? null]));
  for (const row of releasableMetered) {
    if (row.operationClass !== null && operationCapFor(settings as OperationClassSettings | null, row.operationClass).kind !== "set") unavailable = true;
    if (row.stageId !== null) {
      const stageBudget = byStage.get(row.stageId);
      if (stageBudget !== undefined && stageBudget !== null && (!validBudget(stageBudget) || stageBudget.breached || room(stageBudget) <= 0)) unavailable = true;
    }
  }
  const reason: StudioResumeRefusalCode | null = unresolved ? "unresolved_work" : unavailable ? "budget_unavailable" : null;
  const items = rows.map((row) => row.item);
  const budgetView = { spentMicros: budget.spentMicros, reservedMicros: budget.reservedMicros, remainingMicros: room(budget) };
  const previewDigest = studioDigest(JSON.parse(JSON.stringify({
    format: "studio-resume-preview-v1", holdId: hold.holdId, production, title, executor, settings, budget, stageBudgets,
    agentIndex, agentRecords, waits, waitActions, journal, afterWork, obligationActions, actions, ledger, operations, reservations, head, plan, items, reason,
  })));
  return { hold, view: { productionId: address.productionId, title, holdId: hold.holdId, previewDigest, items, budget: budgetView,
    refusal: reason === null ? null : { code: reason, message: refusal(address, reason).message } } };
}

export async function readStudioResumeView(rt: StudioRuntime, address: StudioAddress, person: StudioPerson): Promise<StudioResumeView> {
  owner(address, person);
  for (let attempt = 0; attempt < 3; attempt++) {
    const prepared = await prepareSnapshot(rt, address);
    try { return (await rt.db.transaction((tx) => snapshotInTransaction(tx, rt, address, prepared))).view; }
    catch (error) {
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

/** The session and standing callback is supplied by the browser route and is rechecked in the committing transaction. */
export async function resumeStudioProduction(rt: StudioRuntime, address: StudioAddress, person: StudioPerson, input: { readonly holdId: string; readonly previewDigest: string }, ownerFence: (tx: StateTransaction) => Promise<boolean>): Promise<{ readonly productionId: string; readonly holdId: string; readonly changed: boolean }> {
  owner(address, person);
  if (!input || typeof input.holdId !== "string" || !uuid.test(input.holdId) || typeof input.previewDigest !== "string" || !digest.test(input.previewDigest) || typeof ownerFence !== "function") throw new StateConflict("invalid resume request");
  const prepared = await prepareSnapshot(rt, address);
  try {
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
        return { productionId: address.productionId, holdId: hold.holdId, changed: false };
      }
      const current = await snapshotInTransaction(tx, rt, address, prepared);
      if (current.view.previewDigest !== input.previewDigest) throw refusal(address, "preview_changed");
      if (current.view.refusal !== null) throw refusal(address, current.view.refusal.code);
      const now = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0 || !Number.isFinite(new Date(now).getTime())) throw new StateConflict("invalid resume clock");
      const eventPath = `${hostedProductionPath(address.accountId, address.productionId)}/archiveActs/resume-${hold.holdId}`;
      if (await tx.get(eventPath) !== null) throw refusal(address, "unresolved_work");
      const wake = current.view.items.length > 0 ? "pending" : "done";
      const markOpen = wake === "pending" ? await prepareStudioOpenWork(tx, address, now) : null;
      const at = new Date(now).toISOString();
      const released = { ...hold, state: "released" as const, release: { previewDigest: input.previewDigest, at, by: person }, wake };
      const event = { format: "studio-resume-act-v1", act: "resume", holdId: hold.holdId, previewDigest: input.previewDigest, at, by: person } as const;
      assertStateMutationBudget([released, event, ...(markOpen?.documents ?? [])]);
      tx.set(studioResumeHoldPath(address), released);
      tx.create(eventPath, event);
      markOpen?.();
      return { productionId: address.productionId, holdId: hold.holdId, changed: true };
    });
  } catch (error) {
    if (error instanceof StudioResumeRefused) throw error;
    if (error instanceof StateConflict && error.message === "resume snapshot moved") throw refusal(address, "preview_changed");
    if (error instanceof StateConflict || error instanceof StateValueIntegrityError) throw refusal(address, "unresolved_work");
    throw error;
  }
}
