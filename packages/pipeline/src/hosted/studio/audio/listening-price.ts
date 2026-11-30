import { owningStation } from "../../../../../core/src/operation-classes.ts";
import { productionBudgetPath, stationBudgetPath } from "../../budget-state.ts";
import { studioPriceHoldIsUnsent as provenUnsent } from "./price-unsent.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action } from "../../production-state.ts";
import { StudioProductionWaiting } from "../held-gates.ts";
import { prepareStudioActJournal } from "../act-journal-store.ts";
import { animaticGreenlightDecisionId } from "../animatic-greenlight.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, type StudioCallBudget } from "../call-budget.ts";
import type { StudioCeilingItem, StudioPricedItem } from "../ceiling-types.ts";
import { studioDigest, type StudioListeningRoughAuthorization, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioCommitFence, type StudioReader } from "../controller-core.ts";
import { studioMediaStep } from "../media-step.ts";
import { assertStudioPriceFence, studioPriceFence } from "../price-fence.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "../resume-hold.ts";
import { StudioStageCallRefused } from "../stage-calls.ts";
import { readStudioProductionSpend, studioExactMoney, type StudioLineLink } from "../stage-view.ts";
import { studioPricedItems } from "../starts.ts";
import { readStudioListeningAcceptance, type StudioListeningAcceptance } from "./acceptance-order.ts";
import { assertStudioListeningCallsCurrent, readStudioListeningRoughAcceptance } from "./authorization.ts";
import type { StudioListeningRoughSource } from "./listening-rough.ts";

interface RecoveryEntry { readonly artifactId: string; readonly inputDigest: string; readonly budgetId: string }
interface Recovery { readonly format: "studio-listening-price-v1"; readonly context: string; readonly entries: readonly RecoveryEntry[] }
interface PendingSource {
  readonly source: StudioListeningRoughSource;
  readonly action: Action | null;
  readonly logicalStepId: string;
  readonly actionId: string;
}
interface ListeningWait {
  readonly context: string;
  readonly decisionId: string;
  readonly accepted: StudioListeningRoughAuthorization["stages"];
  readonly latest: StudioListeningAcceptance | null;
  readonly epoch: string | null;
  readonly fence: StudioCommitFence;
  readonly recovery: Recovery | null;
  readonly budgets: Readonly<Record<string, StudioCallBudget | null>>;
  readonly sources: readonly PendingSource[];
}
export interface ListeningHeldPrice {
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly ceilingMicros: number | null;
  readonly digest: string | null;
  readonly items: readonly StudioPricedItem[];
  readonly selected: readonly PendingSource[];
}

const recoveryPath = (address: StudioAddress) => `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/listeningPrice`;
const contextOf = (decisionId: string, accepted: StudioListeningRoughAuthorization["stages"], latest: StudioListeningAcceptance | null, epoch: string | null) => studioDigest({ decisionId, accepted, latest, epoch });

async function readRecovery(reader: StudioReader, address: StudioAddress): Promise<Recovery | null> {
  const value = await reader.get<Recovery>(recoveryPath(address));
  if (value === null) return null;
  if (value.format !== "studio-listening-price-v1" || typeof value.context !== "string" || !Array.isArray(value.entries)
    || value.entries.some((entry) => !entry || typeof entry.artifactId !== "string" || typeof entry.inputDigest !== "string" || typeof entry.budgetId !== "string")
    || new Set(value.entries.map((entry) => entry.artifactId)).size !== value.entries.length) throw new StateConflict("invalid listening price record");
  return value;
}

/** A new owner act only covers the named source under the exact greenlight and accepted inputs. */
export async function listeningRecoveryBudget(reader: StudioReader, address: StudioAddress, input: {
  readonly decisionId: string; readonly accepted: StudioListeningRoughAuthorization["stages"]; readonly latest: StudioListeningAcceptance | null;
  readonly epoch: string | null; readonly source: StudioListeningRoughSource;
}): Promise<string | undefined> {
  const recovery = await readRecovery(reader, address);
  if (recovery?.context !== contextOf(input.decisionId, input.accepted, input.latest, input.epoch)) return undefined;
  const entry = recovery.entries.find((item) => item.artifactId === input.source.artifactId && item.inputDigest === input.source.inputDigest);
  if (!entry || (await readStudioCallBudget(reader, address, entry.budgetId))?.ceilingMicros == null) return undefined;
  return entry.budgetId;
}


/** Find the actual next source action, including a terminal admission hold from an earlier deployment. */
async function pendingSource(rt: StudioRuntime, address: StudioAddress, source: StudioListeningRoughSource, step: { readonly unit: { readonly kind: string; readonly id: string }; readonly operationClass: StudioListeningRoughSource["operationClass"]; readonly attempt: number }): Promise<PendingSource | "busy" | null> {
  for (let offset = 0; offset < 32; offset++) {
    const identity = studioMediaStep(address, { ...step, attempt: step.attempt + offset });
    const action = await rt.db.get<Action>(hostedActionPath(address.accountId, identity.actionId));
    if (action === null) return { source, action: null, ...identity };
    if (action.status === "pending" || action.status === "running") return "busy";
    const result = action.status === "succeeded" ? action.result as { readonly outcome?: string; readonly reason?: string; readonly detail?: string } | null : null;
    if (result?.outcome !== "held" || !await provenUnsent(rt.db, address, action, identity.logicalStepId)) return null;
    if (result.reason === "spend_refused") return { source, action, ...identity };
    if (result.reason !== "route_unavailable" && !(result.reason === "prohibition" && (result.detail?.includes("greenlight") || result.detail?.includes("transcript or transitions")))) return null;
  }
  return null;
}


/** Pending listening sources that the original or a prior reprice cannot currently buy. */
export async function studioListeningAwaitingPrice(rt: StudioRuntime, address: StudioAddress): Promise<ListeningWait | null> {
  if (rt.media?.tool?.listeningRough === undefined) return null;
  // The maker imports the media engine; keep that engine outside the front-door static import closure.
  const [{ studioListeningRoughDue, listeningBudget }, { studioListeningRoughSources, studioListeningRoughSourceStep, StudioListeningRoughRefused }] = await Promise.all([
    import("./continuation.ts"), import("./listening-rough.ts"),
  ]);
  if (!await studioListeningRoughDue(rt, address)) return null;
  const fence = await studioCommitFence(rt.db, address);
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  const decisionId = await animaticGreenlightDecisionId(rt.db, address, state);
  const accepted = await readStudioListeningRoughAcceptance(rt, address);
  if (decisionId === null || accepted === null) return null;
  const [latest, workFence, recovery] = await Promise.all([readStudioListeningAcceptance(rt.db, address), readStudioWorkFence(rt.db, address), readRecovery(rt.db, address)]);
  if (workFence.state !== "active") return null;
  const context = contextOf(decisionId, accepted, latest, workFence.epoch);
  let sourceList: readonly StudioListeningRoughSource[];
  try { sourceList = studioListeningRoughSources(state); }
  catch (error) { if (error instanceof StudioListeningRoughRefused) return null; throw error; }
  if (sourceList.length === 0) return null;
  const pending: PendingSource[] = [];
  for (const source of sourceList) {
    const candidate = await pendingSource(rt, address, source, studioListeningRoughSourceStep(state, source));
    if (candidate === "busy") continue;
    if (candidate !== null) pending.push(candidate);
  }
  if (pending.length === 0) return null;
  const original = await listeningBudget(rt, address, { id: decisionId }, accepted, latest);
  const entries = recovery?.context === context ? recovery.entries : [];
  const ids = [...new Set([...(original === undefined ? [] : [original]), ...entries.map((entry) => entry.budgetId)])];
  const budgets = Object.fromEntries(await Promise.all(ids.map(async (id) => [id, await readStudioCallBudget(rt.db, address, id)] as const)));
  const remaining = new Map(ids.map((id) => {
    const budget = budgets[id];
    return [id, { room: budget?.ceilingMicros == null ? -1 : budget.ceilingMicros - budget.committedMicros,
      classes: budget?.allowance === undefined ? null : new Map(budget.allowance.map((entry) => [entry.operationClass, entry.operations - entry.used])) }] as const;
  }));
  const items: StudioCeilingItem[] = pending.map(({ source }) => ({ stageId: "screening", operationClass: source.operationClass, subject: source.artifactId, quantity: 1, attempts: 1 }));
  const prices = await studioPricedItems(rt, address, items);
  const uncovered = pending.filter(({ source, action }, index) => {
    if (action !== null) return true;
    const override = entries.find((entry) => entry.artifactId === source.artifactId && entry.inputDigest === source.inputDigest);
    const left = remaining.get(override?.budgetId ?? original ?? "");
    if (!left || left.room < 0 || (left.room === 0 && prices[index]?.maximumMicros !== 0)) return true;
    const count = left.classes?.get(source.operationClass);
    if (left.classes !== null && (count === undefined || count < 1)) return true;
    if (left.classes !== null) left.classes.set(source.operationClass, count! - 1);
    return false;
  });
  if (uncovered.length === 0) return null;
  return { context, decisionId, accepted, latest, epoch: workFence.epoch, fence, recovery, budgets, sources: uncovered };
}

/** Price only pending, currently eligible sources; unpriced remainders stay visible for another act. */
export async function studioListeningHeldPrice(rt: StudioRuntime, address: StudioAddress, waiting: ListeningWait): Promise<ListeningHeldPrice> {
  const operations: StudioCeilingItem[] = waiting.sources.map(({ source }) => ({ stageId: "screening", operationClass: source.operationClass, subject: source.artifactId, quantity: 1, attempts: 1 }));
  const [spend, fence, prices] = await Promise.all([readStudioProductionSpend(rt.db, address), studioPriceFence(rt.db, address), studioPricedItems(rt, address, operations)]);
  let room = spend.budgetMicros === null ? -1 : Math.max(0, spend.budgetMicros - spend.spentMicros);
  const selected: PendingSource[] = [];
  const purchased: StudioPricedItem[] = [];
  let ceiling = 0;
  for (const [index, item] of prices.entries()) {
    // The maker queues sources in order: never sell a later source behind one it cannot pass.
    if (item.state !== "priced" || item.maximumMicros === null || item.maximumMicros > room) break;
    selected.push(waiting.sources[index]!); purchased.push(item); ceiling += item.maximumMicros; room -= item.maximumMicros;
  }
  const incomplete = selected.length !== waiting.sources.length;
  if (selected.length === 0) return { ceilingMicros: null, digest: null, items: [], selected: [], line: "The listening rough waits for a confirmed price. Check Spending limits and provider keys, then return here.", links: [{ text: "Spending limits", path: "/account/limits" }, { text: "Keys", path: "/account/providers" }] };
  const items: StudioPricedItem[] = prices.map((item, index) => index < selected.length ? item : { ...item, state: "held", maximumMicros: null });
  const each = purchased.map((item) => `${item.subject} (${item.operationClass}), one at most ${studioExactMoney(item.maximumMicros!)}`).join("; ");
  const held = incomplete ? ` Still waiting: ${items.slice(selected.length).map((item) => item.subject).join(", ")}.` : "";
  const digest = studioDigest({ productionId: address.productionId, stageId: "screening", call: "make_again", context: waiting.context, fence, stateFence: waiting.fence, recovery: waiting.recovery, budgets: waiting.budgets, sources: waiting.sources, prices: items, ceiling });
  return { ceilingMicros: ceiling, digest, items, selected, line: `Make again starts ${each}: at most ${studioExactMoney(ceiling)} on your keys.${held}`, links: incomplete ? [{ text: "Spending limits", path: "/account/limits" }] : [] };
}

/** Recheck the shown act, write its itemised budget and a durable continuation in one transaction. */
export async function confirmStudioListeningPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.stageId !== "screening") return false;
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const waiting = await studioListeningAwaitingPrice(rt, address);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const budgetPaths = [productionBudgetPath(address.accountId, address.productionId), ...new Set(waiting.sources.map(({ source }) => stationBudgetPath(address.accountId, address.productionId, owningStation(source.operationClass, source.stationId, "audio"))))];
  const snapshots = await Promise.all(budgetPaths.map((path) => rt.db.get(path)));
  const price = await studioListeningHeldPrice(rt, address, waiting);
  if (price.ceilingMicros === null || price.digest === null) throw new StudioStageCallRefused("not_eligible", "The listening rough cannot be priced yet. Check its limits and provider keys.");
  if (price.digest !== input.priceDigest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const budgetId = studioCallBudgetId("animatic", `listening-${price.digest.slice(7)}`);
  const budget = newStudioCallBudget(address, budgetId, price.ceilingMicros, price.items);
  const token = await rt.db.transaction(async (tx) => {
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== waiting.epoch) throw new StateConflict("the listening rough epoch changed");
    await assertStudioWorkActive(tx, address, waiting.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    if (!sameStudioCommitFence(waiting.fence, await studioCommitFence(tx, address)) || studioDigest(await readStudioListeningAcceptance(tx, address)) !== studioDigest(waiting.latest)
      || studioDigest(await readRecovery(tx, address)) !== studioDigest(waiting.recovery)) throw new StateConflict("the listening rough changed");
    await assertStudioListeningCallsCurrent(tx, address, { greenlightDecisionId: waiting.decisionId, stages: waiting.accepted });
    for (const [id, previous] of Object.entries(waiting.budgets)) if (studioDigest(await readStudioCallBudget(tx, address, id)) !== studioDigest(previous)) throw new StateConflict("the listening rough price changed");
    for (const [index, path] of budgetPaths.entries()) if (studioDigest(await tx.get(path)) !== studioDigest(snapshots[index])) throw new StateConflict("the listening rough price changed");
    for (const source of waiting.sources) {
      const action = await tx.get<Action>(hostedActionPath(address.accountId, source.actionId));
      if (studioDigest(action) !== studioDigest(source.action)) throw new StateConflict("the listening rough source changed");
      if (source.action !== null && !await provenUnsent(tx, address, source.action, source.logicalStepId)) throw new StateConflict("the listening rough source may have been sent");
    }
    if (await readStudioCallBudget(tx, address, budgetId) !== null) throw new StateConflict("the listening rough price was already confirmed");
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), waiting.epoch);
    const next = journal.append({ kind: "retry", stageId: "screening", retryId: budgetId });
    const oldEntries = waiting.recovery?.context === waiting.context ? waiting.recovery.entries : [];
    const selectedIds = new Set(price.selected.map(({ source }) => source.artifactId));
    const entries = [...oldEntries.filter((entry) => !selectedIds.has(entry.artifactId)), ...price.selected.map(({ source }) => ({ artifactId: source.artifactId, inputDigest: source.inputDigest, budgetId }))];
    const whatDigest = studioDigest({ productionId: address.productionId, owner: address.accountId, stage: "screening", epoch: waiting.epoch, round: waiting.context, call: "make_again", sources: waiting.sources.map(({ source, actionId }) => ({ artifactId: source.artifactId, inputDigest: source.inputDigest, actionId })), items: price.items.map(({ maximumMicros: _amount, ...item }) => item) });
    tx.create(budget.path, { ...budget.value, confirmedBy: input.person.accountId, confirmedAt: new Date((rt.clock ?? Date.now)()).toISOString(), stageId: "screening", authorizedEpoch: waiting.epoch, decisionKind: "make_again", whatDigest, round: waiting.context, subjects: [{ kind: "production" }] } satisfies StudioCallBudget);
    tx.set(recoveryPath(address), { format: "studio-listening-price-v1", context: waiting.context, entries } satisfies Recovery);
    journal.write();
    return next;
  });
  // The journal remains for crash recovery; the inline nudge touches only the listening maker.
  try {
    const { advanceStudioListeningRoughAfterAct } = await import("./continuation.ts");
    await advanceStudioListeningRoughAfterAct(rt, address, { kind: "retry", stageId: "screening", retryId: token.key }, waiting.epoch);
  } catch (error) {
    if (!(error instanceof StudioProductionWaiting)) throw error;
  }
  return true;
}
