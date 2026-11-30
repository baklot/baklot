import { productionBudgetPath, stationBudgetPath } from "../../budget-state.ts";
import { studioPriceHoldIsUnsent as unsent } from "./price-unsent.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action } from "../../production-state.ts";
import { prepareStudioActJournal } from "../act-journal-store.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, type StudioCallBudget } from "../call-budget.ts";
import type { StudioCeilingItem, StudioPricedItem } from "../ceiling-types.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { outstandingStudioActions, sameStudioCommitFence, studioCommitFence, studioSerializingAmong, type StudioAddress, type StudioCommitFence, type StudioReader } from "../controller-core.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactInputDigest } from "../graph.ts";
import { studioMediaStep } from "../media-step.ts";
import { assertStudioPriceFence, studioPriceFence } from "../price-fence.ts";
import { readStudioMediaStep, studioLipSyncOpen } from "../production-audio-read.ts";
import { lipSyncBudgetOf, readStudioLipSyncNeeds, stepStudioLipSync } from "../production-lipsync.ts";
import { StudioProductionWaiting } from "../held-gates.ts";
import { studioLipSyncInputDigest } from "../production-lipsync-binding.ts";
import { readStudioProductionRead } from "../production-read.ts";
import { takeNumberOf } from "../production-stage-support.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "../resume-hold.ts";
import { readStageCallsHead, readStageNotesHead, StudioStageCallRefused, type StageId } from "../stage-calls.ts";
import { readStudioProductionSpend, studioExactMoney, type StudioLineLink } from "../stage-view.ts";
import { studioPricedItems } from "../starts.ts";

interface LipEntry { readonly shotId: string; readonly binding: string; readonly attempt: number; readonly budgetId: string }
interface LipPrices { readonly format: "studio-lipsync-prices-v1"; readonly epoch: string | null; readonly entries: readonly LipEntry[] }
interface PendingLip { readonly shotId: string; readonly binding: string; readonly attempt: number; readonly action: Action | null; readonly actionId: string; readonly logicalStepId: string }
interface LipWait { readonly epoch: string | null; readonly fence: StudioCommitFence; readonly heads: Readonly<Record<string, unknown>>; readonly notes: Readonly<Record<string, unknown>>; readonly recovery: LipPrices | null; readonly budgets: Readonly<Record<string, StudioCallBudget | null>>; readonly pending: readonly PendingLip[] }
export interface LipHeldPrice { readonly line: string; readonly links: readonly StudioLineLink[]; readonly digest: string | null; readonly ceilingMicros: number | null; readonly items: readonly StudioPricedItem[]; readonly selected: readonly PendingLip[] }
const pathOf = (address: StudioAddress) => `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/lipSyncPrice`;

async function readPrices(reader: StudioReader, address: StudioAddress): Promise<LipPrices | null> {
  const value = await reader.get<LipPrices>(pathOf(address));
  if (value === null) return null;
  if (value.format !== "studio-lipsync-prices-v1" || !Array.isArray(value.entries) || (value.epoch !== null && typeof value.epoch !== "string")
    || value.entries.some((entry) => !entry || typeof entry.shotId !== "string" || typeof entry.binding !== "string" || !Number.isSafeInteger(entry.attempt) || typeof entry.budgetId !== "string")
    || new Set(value.entries.map((entry) => entry.shotId)).size !== value.entries.length) throw new StateConflict("invalid lip sync price record");
  return value;
}
export async function studioLipSyncRecoveryBudget(reader: StudioReader, address: StudioAddress, input: { readonly shotId: string; readonly binding: string; readonly attempt: number; readonly epoch: string | null }): Promise<string | null> {
  const prices = await readPrices(reader, address);
  if (prices?.epoch !== input.epoch) return null;
  const entry = prices.entries.find((item) => item.shotId === input.shotId && item.binding === input.binding && item.attempt === input.attempt);
  return entry && (await readStudioCallBudget(reader, address, entry.budgetId))?.ceilingMicros != null ? entry.budgetId : null;
}

/** The journal sweep resumes only the joins named in this owner's price. */
export async function replayStudioLipSyncPrice(rt: StudioRuntime, address: StudioAddress, retryId: string, epoch: string | null): Promise<void> {
  if (!rt.media || !studioLipSyncOpen(rt)) throw new StudioProductionWaiting();
  const budgetId = studioCallBudgetId("retry", retryId);
  const actions = await studioSerializingAmong(rt.db, address, await outstandingStudioActions(rt.db, address), epoch);
  if (actions.some((action) => action.spendBudgetId === budgetId)) return;
  if (actions.length > 0) throw new StudioProductionWaiting();
  const read = await readStudioProductionRead(rt, address, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
  const needs = await readStudioLipSyncNeeds(rt, address, read);
  const actionId = await stepStudioLipSync({ rt, address, read, epoch, priceRecovery: { budgetId }, hold: () => undefined }, needs);
  if (actionId !== null) return;
  const prices = await readPrices(rt.db, address);
  if (prices?.epoch === epoch && prices.entries.some((entry) => entry.budgetId === budgetId && needs.has(entry.shotId))) throw new StudioProductionWaiting();
}

export async function studioLipSyncAwaitingPrice(rt: StudioRuntime, address: StudioAddress): Promise<LipWait | null> {
  if (!rt.media || !studioLipSyncOpen(rt)) return null;
  const read = await readStudioProductionRead(rt, address, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
  if (read.view.state.medium === "audio") return null;
  const needs = await readStudioLipSyncNeeds(rt, address, read);
  const workFence = await readStudioWorkFence(rt.db, address);
  if (workFence.state !== "active") return null;
  const [fence, recovery] = await Promise.all([studioCommitFence(rt.db, address), readPrices(rt.db, address)]);
  const stageIds = ["sources", "takes", "shot-review"] as const;
  const heads = Object.fromEntries(await Promise.all(stageIds.map(async (id) => [id, await readStageCallsHead(rt.db, address, id)] as const)));
  const notes = Object.fromEntries(await Promise.all(stageIds.map(async (id) => [id, await readStageNotesHead(rt.db, address, id)] as const)));
  const budgets: Record<string, StudioCallBudget | null> = {};
  const left = new Map<string, { room: number; count: number | null }>();
  const pending: PendingLip[] = [];
  const ctx = { rt, address, read, epoch: workFence.epoch, hold: () => undefined };
  for (const [shotId, need] of needs) {
    if (need.kind !== "due") continue;
    const [video, audio] = await Promise.all([rt.media.store.stat(address, need.take.digest), rt.media.store.stat(address, need.voice.digest)]);
    if (!video || video.digest !== need.take.digest || !video.mediaType.startsWith("video/") || !audio || audio.digest !== need.voice.digest || !audio.mediaType.startsWith("audio/")) continue;
    const n = takeNumberOf(need.take.artifactId);
    if (n === null) continue;
    const attempt = n + 1;
    const front = await readStudioMediaStep(rt.db, address, { unit: { kind: "lip-sync", id: shotId }, operationClass: "lip-sync", attempt });
    if (front.kind === "in_flight") continue;
    if (front.kind !== "none" && !(front.kind === "held" && front.reason === "spend_refused")) continue;
    const bound = studioArtifactInputDigest(graphStateOf(read.view.state), `take/${shotId}/${attempt}`);
    if (!bound.ok) continue;
    const joined = [need.take, need.voice].map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest }));
    const binding = studioLipSyncInputDigest(bound.digest, joined);
    const step = studioMediaStep(address, { unit: { kind: "lip-sync", id: shotId }, operationClass: "lip-sync", attempt });
    const action = await rt.db.get<Action>(hostedActionPath(address.accountId, step.actionId));
    if (action !== null && !await unsent(rt.db, address, action, step.logicalStepId)) continue;
    const recoveryId = await studioLipSyncRecoveryBudget(rt.db, address, { shotId, binding, attempt, epoch: workFence.epoch });
    const original = await lipSyncBudgetOf(ctx, shotId);
    const id = recoveryId ?? original;
    if (id !== null && !Object.hasOwn(budgets, id)) {
      const budget = await readStudioCallBudget(rt.db, address, id);
      budgets[id] = budget;
      const allowance = budget?.allowance?.find((entry) => entry.operationClass === "lip-sync");
      left.set(id, { room: budget?.ceilingMicros == null ? -1 : budget.ceilingMicros - budget.committedMicros, count: budget?.allowance === undefined ? null : allowance === undefined ? 0 : allowance.operations - allowance.used });
    }
    const available = id === null ? undefined : left.get(id);
    if (action === null && available && available.room > 0 && (available.count === null || available.count > 0)) { if (available.count !== null) available.count--; continue; }
    pending.push({ shotId, binding, attempt, action, ...step });
  }
  return pending.length === 0 ? null : { epoch: workFence.epoch, fence, heads, notes, recovery, budgets, pending };
}

export async function studioLipSyncHeldPrice(rt: StudioRuntime, address: StudioAddress, waiting: LipWait): Promise<LipHeldPrice> {
  const operations: StudioCeilingItem[] = waiting.pending.map(({ shotId }) => ({ stageId: "takes", operationClass: "lip-sync", subject: shotId, quantity: 1, attempts: 1 }));
  const [spend, priceFence, items] = await Promise.all([readStudioProductionSpend(rt.db, address), studioPriceFence(rt.db, address), studioPricedItems(rt, address, operations)]);
  let room = spend.budgetMicros === null ? -1 : Math.max(0, spend.budgetMicros - spend.spentMicros);
  const selected: PendingLip[] = [], purchased: StudioPricedItem[] = [];
  let ceiling = 0;
  for (const [index, item] of items.entries()) {
    if (item.state !== "priced" || item.maximumMicros === null || item.maximumMicros > room) continue;
    selected.push(waiting.pending[index]!); purchased.push(item); ceiling += item.maximumMicros; room -= item.maximumMicros;
  }
  if (selected.length === 0) return { line: "Lip sync waits for a confirmed price. Check Spending limits and provider keys, then return here.", links: [{ text: "Spending limits", path: "/account/limits" }, { text: "Keys", path: "/account/providers" }], digest: null, ceilingMicros: null, items: [], selected: [] };
  const keys = new Set(selected.map((item) => item.shotId));
  const quoted: StudioPricedItem[] = items.map((item) => item.subject !== null && keys.has(item.subject) ? item : { ...item, state: "held", maximumMicros: null });
  const each = purchased.map((item) => `${item.subject} (lip-sync), one at most ${studioExactMoney(item.maximumMicros!)}`).join("; ");
  const held = quoted.filter((item) => item.state === "held");
  const digest = studioDigest({ productionId: address.productionId, stage: "takes", call: "make_again", waiting, priceFence, items: quoted, ceiling });
  return { line: `Make again starts ${each}: at most ${studioExactMoney(ceiling)} on your keys.${held.length === 0 ? "" : ` Still waiting: ${held.map((item) => item.subject).join(", ")}.`}`, links: [], digest, ceilingMicros: ceiling, items: quoted, selected };
}

export async function confirmStudioLipSyncPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.stageId !== "takes") return false;
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const waiting = await studioLipSyncAwaitingPrice(rt, address);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const budgetPaths = [productionBudgetPath(address.accountId, address.productionId), stationBudgetPath(address.accountId, address.productionId, "takes")];
  const snapshots = await Promise.all(budgetPaths.map((path) => rt.db.get(path)));
  const price = await studioLipSyncHeldPrice(rt, address, waiting);
  if (price.ceilingMicros === null || price.digest === null) throw new StudioStageCallRefused("not_eligible", "Lip sync cannot be priced yet. Check its limits and provider keys.");
  if (price.digest !== input.priceDigest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const retryId = `lip-price-${price.digest.slice(7, 39)}`;
  const budgetId = studioCallBudgetId("retry", retryId);
  const budget = newStudioCallBudget(address, budgetId, price.ceilingMicros, price.items);
  await rt.db.transaction(async (tx) => {
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== waiting.epoch) throw new StateConflict("the lip sync epoch changed");
    await assertStudioWorkActive(tx, address, waiting.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    if (!sameStudioCommitFence(waiting.fence, await studioCommitFence(tx, address)) || studioDigest(await readPrices(tx, address)) !== studioDigest(waiting.recovery)) throw new StateConflict("the lip sync changed");
    for (const [stage, head] of Object.entries(waiting.heads)) if (studioDigest(await readStageCallsHead(tx, address, stage as StageId)) !== studioDigest(head)) throw new StateConflict("the lip sync changed");
    for (const [stage, head] of Object.entries(waiting.notes)) if (studioDigest(await readStageNotesHead(tx, address, stage as StageId)) !== studioDigest(head)) throw new StateConflict("the lip sync changed");
    for (const [id, previous] of Object.entries(waiting.budgets)) if (studioDigest(await readStudioCallBudget(tx, address, id)) !== studioDigest(previous)) throw new StateConflict("the lip sync price changed");
    for (const [index, path] of budgetPaths.entries()) if (studioDigest(await tx.get(path)) !== studioDigest(snapshots[index])) throw new StateConflict("the lip sync price changed");
    for (const item of waiting.pending) {
      const action = await tx.get<Action>(hostedActionPath(address.accountId, item.actionId));
      if (studioDigest(action) !== studioDigest(item.action) || (action !== null && !await unsent(tx, address, action, item.logicalStepId))) throw new StateConflict("the lip sync changed");
    }
    if (await readStudioCallBudget(tx, address, budgetId) !== null) throw new StateConflict("the lip sync price was already confirmed");
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), waiting.epoch);
    journal.append({ kind: "retry", stageId: "takes", retryId });
    const old = waiting.recovery?.epoch === waiting.epoch ? waiting.recovery.entries : [];
    const keys = new Set(price.selected.map((item) => item.shotId));
    const entries = [...old.filter((entry) => !keys.has(entry.shotId)), ...price.selected.map(({ shotId, binding, attempt }) => ({ shotId, binding, attempt, budgetId }))];
    const round = studioDigest({ heads: waiting.heads, notes: waiting.notes });
    const whatDigest = studioDigest({ productionId: address.productionId, owner: address.accountId, stage: "takes", epoch: waiting.epoch, round, call: "make_again", work: waiting.pending.map(({ shotId, binding, attempt }) => ({ shotId, binding, attempt })), items: price.items.map(({ maximumMicros: _amount, ...item }) => item) });
    tx.create(budget.path, { ...budget.value, confirmedBy: input.person.accountId, confirmedAt: new Date((rt.clock ?? Date.now)()).toISOString(), stageId: "takes", authorizedEpoch: waiting.epoch, decisionKind: "make_again", whatDigest, round, subjects: price.selected.map(({ shotId }) => ({ kind: "shot", shotId })) } satisfies StudioCallBudget);
    tx.set(pathOf(address), { format: "studio-lipsync-prices-v1", epoch: waiting.epoch, entries } satisfies LipPrices);
    journal.write();
  });
  try { await replayStudioLipSyncPrice(rt, address, retryId, waiting.epoch); }
  catch (error) { if (!(error instanceof StudioProductionWaiting)) throw error; }
  return true;
}
