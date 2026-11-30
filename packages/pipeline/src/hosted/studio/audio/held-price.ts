import { productionBudgetPath, stationBudgetPath } from "../../budget-state.ts";
import { studioPriceHoldIsUnsent as unsent } from "./price-unsent.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action } from "../../production-state.ts";
import { studioAgentInputAccepted, studioAgentRequiredInputs, studioAgentStageScope } from "../agent-context.ts";
import { readStageAgentState } from "../agent-records.ts";
import { prepareStudioActJournal } from "../act-journal-store.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { newStudioCallBudget, readStudioCallBudget, studioCallBudgetId, type StudioCallBudget } from "../call-budget.ts";
import type { StudioCeilingItem, StudioPricedItem } from "../ceiling-types.ts";
import { readStudioCommission } from "../commission-store.ts";
import { INTENT_UNIT, studioDigest, type StudioPerson, type StudioRuntime } from "../contract.ts";
import { unitViewOf } from "../controller.ts";
import { outstandingStudioActions, sameStudioCommitFence, studioCommitFence, studioSerializingAmong, type StudioAddress, type StudioCommitFence, type StudioReader } from "../controller-core.ts";
import { graphStateOf } from "../evaluation.ts";
import { studioArtifactInputDigest } from "../graph.ts";
import { studioMediaStep } from "../media-step.ts";
import { assertStudioPriceFence, studioPriceFence } from "../price-fence.ts";
import { readStudioAudioOwed, studioAudioConfirmedBudget, studioAudioFrontStep, studioAudioScratchOf, studioAudioUnitsOf, type StudioAudioOwed, type StudioAudioStage, type StudioAudioUnit } from "../production-audio-read.ts";
import { readStudioProductionRead, type StudioProductionRead } from "../production-read.ts";
import { readStudioRequestedUnits, studioAudioReviseUnits } from "../production-revise.ts";
import { StudioProductionWaiting } from "../held-gates.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "../resume-hold.ts";
import { loadStageBindingSource, readStageCalls, readStageCallsHead, readStageNotesHead, stageBindingFrom, StudioStageCallRefused } from "../stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "../stage-registry.ts";
import { readStudioProductionSpend, studioExactMoney, type StageId, type StudioLineLink } from "../stage-view.ts";
import { studioPricedItems } from "../starts.ts";

interface AudioEntry { readonly key: string; readonly binding: string; readonly ask: string | null; readonly attempt: number; readonly budgetId: string }
interface AudioPrices { readonly format: "studio-audio-prices-v1"; readonly epoch: string | null; readonly entries: readonly AudioEntry[] }
interface PendingAudio { readonly unit: StudioAudioUnit; readonly binding: string; readonly ask: string | null; readonly attempt: number; readonly action: Action | null; readonly actionId: string; readonly logicalStepId: string }
interface AudioWait {
  readonly stage: StudioAudioStage; readonly epoch: string | null; readonly fence: StudioCommitFence; readonly heads: Readonly<Record<string, unknown>>;
  readonly notes: unknown; readonly candidate: unknown; readonly recovery: AudioPrices | null; readonly budgets: Readonly<Record<string, StudioCallBudget | null>>; readonly pending: readonly PendingAudio[];
}
export interface AudioHeldPrice { readonly line: string; readonly links: readonly StudioLineLink[]; readonly digest: string | null; readonly ceilingMicros: number | null; readonly items: readonly StudioPricedItem[]; readonly selected: readonly PendingAudio[] }

const pricePath = (address: StudioAddress, stage: StudioAudioStage) => `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/audioPrice-${stage}`;
const askOf = (owed: StudioAudioOwed | null, unit: StudioAudioUnit, steering: string | null): string | null => owed?.units.has(unit.key) ? studioDigest({ callId: owed.callId, at: owed.at, steering }) : null;

async function readPrices(reader: StudioReader, address: StudioAddress, stage: StudioAudioStage): Promise<AudioPrices | null> {
  const value = await reader.get<AudioPrices>(pricePath(address, stage));
  if (value === null) return null;
  if (value.format !== "studio-audio-prices-v1" || !Array.isArray(value.entries) || (value.epoch !== null && typeof value.epoch !== "string")
    || value.entries.some((entry) => !entry || typeof entry.key !== "string" || typeof entry.binding !== "string" || (entry.ask !== null && typeof entry.ask !== "string") || !Number.isSafeInteger(entry.attempt) || typeof entry.budgetId !== "string")
    || new Set(value.entries.map((entry) => entry.key)).size !== value.entries.length) throw new StateConflict("invalid audio price record");
  return value;
}

/** A recovery price is bound to one pending unit, its inputs and its recorded request. */
export async function studioAudioRecoveryBudget(reader: StudioReader, address: StudioAddress, input: { readonly unit: StudioAudioUnit; readonly binding: string; readonly owed: StudioAudioOwed | null; readonly steering: string | null; readonly attempt: number; readonly epoch: string | null }): Promise<string | null> {
  const prices = await readPrices(reader, address, input.unit.stage);
  if (prices?.epoch !== input.epoch) return null;
  const entry = prices.entries.find((item) => item.key === input.unit.key && item.binding === input.binding && item.ask === askOf(input.owed, input.unit, input.steering) && item.attempt === input.attempt);
  return entry && (await readStudioCallBudget(reader, address, entry.budgetId))?.ceilingMicros != null ? entry.budgetId : null;
}

export async function hasStudioAudioRecovery(reader: StudioReader, address: StudioAddress, unit: StudioAudioUnit, epoch: string | null): Promise<boolean> {
  const prices = await readPrices(reader, address, unit.stage);
  return prices?.epoch === epoch && prices.entries.some((entry) => entry.key === unit.key);
}



/** The same input acceptance rule as the production driver, before a page offers to buy its work. */
async function inputsAccepted(rt: StudioRuntime, address: StudioAddress, read: StudioProductionRead, stage: StudioAudioStage): Promise<boolean> {
  const release = rt.release ?? STUDIO_GATE_RELEASE;
  const registry = loadStudioStageRegistry();
  const source = await loadStageBindingSource(rt.db, address, release);
  const [view, commission] = await Promise.all([source.productionView(), readStudioCommission(rt.db, address)]);
  const scope = studioAgentStageScope(source, view.state, commission);
  const definition = effectiveStageDefinition(registry, stage, scope).definition;
  const intent = read.view.evaluation === null ? undefined : unitViewOf(read.view.evaluation.graph, INTENT_UNIT.id);
  for (const id of studioAgentRequiredInputs(definition)) {
    const input = effectiveStageDefinition(registry, id, scope);
    if (input.notApplicable !== null) continue;
    if (input.definition.decision?.gate === "screening") {
      if (intent?.gates.find((gate) => gate.id === "screening")?.status !== "passed") return false;
    } else {
      const binding = await stageBindingFrom(rt.db, address, source, input.definition, scope);
      if (!studioAgentInputAccepted(input.definition, binding, await readStageCalls(rt.db, address, id), view)) return false;
    }
  }
  return true;
}

/** The existing journal sweep replays only the units named by this price. */
export async function replayStudioAudioPrice(rt: StudioRuntime, address: StudioAddress, stage: StudioAudioStage, retryId: string, epoch: string | null): Promise<void> {
  if (!rt.media) throw new StudioProductionWaiting();
  const budgetId = studioCallBudgetId("retry", retryId);
  const actions = await studioSerializingAmong(rt.db, address, await outstandingStudioActions(rt.db, address), epoch);
  if (actions.some((action) => action.spendBudgetId === budgetId)) return;
  if (actions.length > 0) throw new StudioProductionWaiting();
  const read = await readStudioProductionRead(rt, address, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
  // The driver imports this price module, so load the driver after this module initializes.
  const { stepStudioAudio } = await import("../production-audio-work.ts");
  const result = await stepStudioAudio({
    rt, address, read, epoch, priceRecovery: { stage, budgetId },
    accepted: async (candidate) => candidate === stage && await inputsAccepted(rt, address, read, candidate),
    hold: () => undefined,
    requested: async (candidate) => {
      const listed = studioAudioUnitsOf(read.view.state, candidate);
      if (listed.kind !== "ready") return null;
      const asked = await readStudioRequestedUnits(rt, address, candidate, (unit) => {
        const named = studioAudioReviseUnits(unit, listed.units);
        return named.ok ? named.keys : null;
      });
      if (asked === null) return null;
      return { units: new Map([...asked].map(([key, value]) => [key, value.steering])), at: Math.max(0, ...[...asked.values()].map((value) => value.at)) };
    },
  });
  if (result.enqueued.length > 0) return;
  const state = read.view.state;
  const listed = studioAudioUnitsOf(state, stage);
  const prices = await readPrices(rt.db, address, stage);
  if (!state.plan.ok || listed.kind !== "ready" || prices?.epoch !== epoch) return;
  const owed = await readStudioAudioOwed(rt.db, address, stage, listed.units, state.plan.plan);
  const requested = await readStudioRequestedUnits(rt, address, stage, (unit) => {
    const named = studioAudioReviseUnits(unit, listed.units);
    return named.ok ? named.keys : null;
  });
  for (const entry of prices.entries) {
    if (entry.budgetId !== budgetId) continue;
    const unit = listed.units.find((item) => item.key === entry.key);
    if (!unit) continue;
    const fromNotes = owed?.units.get(unit.key);
    const words = fromNotes === undefined ? null : requested?.get(unit.key)?.steering ?? fromNotes;
    const steering = words === "" ? null : words;
    const binding = studioArtifactInputDigest(graphStateOf(state), unit.nextArtifactId);
    if (!binding.ok || await studioAudioRecoveryBudget(rt.db, address, { unit, binding: binding.digest, owed, steering, attempt: entry.attempt, epoch }) !== budgetId) continue;
    if (unit.current && fromNotes === undefined) continue;
    if (unit.current && unit.take !== null && owed !== null) {
      const made = await readStudioArtifact(rt.db, { ...address, artifactId: unit.take.artifactId });
      if (Date.parse(made?.revision.createdAt ?? "") >= owed.at) continue;
    }
    throw new StudioProductionWaiting();
  }
}

export async function studioAudioAwaitingPrice(rt: StudioRuntime, address: StudioAddress, stage: StudioAudioStage): Promise<AudioWait | null> {
  if (!rt.media) return null;
  const read = await readStudioProductionRead(rt, address, { release: rt.release ?? STUDIO_GATE_RELEASE, agentGrants: [] });
  const state = read.view.state;
  if (state.medium === "audio" || !state.plan.ok || !await inputsAccepted(rt, address, read, stage)) return null;
  const listed = studioAudioUnitsOf(state, stage);
  if (listed.kind !== "ready") return null;
  const owed = await readStudioAudioOwed(rt.db, address, stage, listed.units, state.plan.plan);
  const workFence = await readStudioWorkFence(rt.db, address);
  if (workFence.state !== "active") return null;
  const [fence, recovery] = await Promise.all([studioCommitFence(rt.db, address), readPrices(rt.db, address, stage)]);
  const headIds = [...new Set([stage, ...loadStudioStageRegistry().byId[stage].inputs.filter((id): id is StageId => id !== "*")])];
  const heads = Object.fromEntries(await Promise.all(headIds.map(async (id) => [id, await readStageCallsHead(rt.db, address, id)] as const)));
  const notes = await readStageNotesHead(rt.db, address, stage);
  const candidate = (await readStageAgentState(rt.db, address, stage)).candidate;
  const requested = await readStudioRequestedUnits(rt, address, stage, (unit) => {
    const named = studioAudioReviseUnits(unit, listed.units);
    return named.ok ? named.keys : null;
  });
  // This price module is imported by the audio driver; load its draft builder after initialization.
  const { draftOf } = await import("../production-audio-work.ts");
  const budgets: Record<string, StudioCallBudget | null> = {};
  const left = new Map<string, { room: number; classes: Map<string, number> | null }>();
  const pending: PendingAudio[] = [];
  for (const unit of listed.units) {
    const fromNotes = owed?.units.get(unit.key);
    const words = fromNotes === undefined ? null : requested?.get(unit.key)?.steering ?? fromNotes;
    const steering = words === "" ? null : words;
    const ask = askOf(owed, unit, steering);
    if (ask === null) {
      if (unit.current || studioAudioScratchOf(state, unit, listed.units) !== null) continue;
    } else if (unit.take !== null && unit.current) {
      const made = await readStudioArtifact(rt.db, { ...address, artifactId: unit.take.artifactId });
      if (Number.isFinite(Date.parse(made?.revision.createdAt ?? "")) && Date.parse(made!.revision.createdAt) >= owed!.at) continue;
    }
    if (draftOf(state, unit, steering).kind !== "ready") continue;
    const binding = studioArtifactInputDigest(graphStateOf(state), unit.nextArtifactId);
    if (!binding.ok) continue;
    const front = await studioAudioFrontStep(rt.db, address, unit, ask === null ? null : owed!.at);
    if (front.step.kind === "in_flight") continue;
    if (front.step.kind !== "none" && !(front.step.kind === "held" && front.step.reason === "spend_refused")) continue;
    const step = studioMediaStep(address, { unit: unit.mediaUnit, operationClass: unit.operationClass, attempt: front.attempt });
    const action = await rt.db.get<Action>(hostedActionPath(address.accountId, step.actionId));
    if (action !== null && !await unsent(rt.db, address, action, step.logicalStepId)) continue;
    const recoveryId = await studioAudioRecoveryBudget(rt.db, address, { unit, binding: binding.digest, owed, steering, attempt: front.attempt, epoch: workFence.epoch });
    const original = await studioAudioConfirmedBudget(rt.db, address, stage, ask === null ? null : owed!.callId, read.view.review);
    const staleRecovery = recovery?.epoch === workFence.epoch && recovery.entries.some((entry) => entry.key === unit.key);
    const id = recoveryId ?? (staleRecovery ? null : original);
    if (id !== null && !Object.hasOwn(budgets, id)) {
      const budget = await readStudioCallBudget(rt.db, address, id);
      budgets[id] = budget;
      left.set(id, { room: budget?.ceilingMicros == null ? -1 : budget.ceilingMicros - budget.committedMicros,
        classes: budget?.allowance === undefined ? null : new Map(budget.allowance.map((entry) => [entry.operationClass, entry.operations - entry.used])) });
    }
    const available = id === null ? undefined : left.get(id);
    const count = available?.classes?.get(unit.operationClass);
    const covered = action === null && available !== undefined && available.room > 0 && (available.classes === null || (count !== undefined && count > 0));
    if (covered) { if (available.classes !== null) available.classes.set(unit.operationClass, count! - 1); continue; }
    pending.push({ unit, binding: binding.digest, ask, attempt: front.attempt, action, ...step });
  }
  return pending.length === 0 ? null : { stage, epoch: workFence.epoch, fence, heads, notes, candidate, recovery, budgets, pending };
}

export async function studioAudioHeldPrice(rt: StudioRuntime, address: StudioAddress, waiting: AudioWait): Promise<AudioHeldPrice> {
  const operations: StudioCeilingItem[] = waiting.pending.map(({ unit }) => ({ stageId: waiting.stage, operationClass: unit.operationClass, subject: unit.key, quantity: 1, attempts: 1 }));
  const [spend, priceFence, items] = await Promise.all([readStudioProductionSpend(rt.db, address), studioPriceFence(rt.db, address), studioPricedItems(rt, address, operations)]);
  let room = spend.budgetMicros === null ? -1 : Math.max(0, spend.budgetMicros - spend.spentMicros);
  const selected: PendingAudio[] = [], purchased: StudioPricedItem[] = [];
  let ceiling = 0;
  for (const [index, item] of items.entries()) {
    if (item.state !== "priced" || item.maximumMicros === null || item.maximumMicros > room) continue;
    selected.push(waiting.pending[index]!); purchased.push(item); ceiling += item.maximumMicros; room -= item.maximumMicros;
  }
  if (selected.length === 0) return { line: "This work waits for a confirmed price. Check Spending limits and provider keys, then return here.", links: [{ text: "Spending limits", path: "/account/limits" }, { text: "Keys", path: "/account/providers" }], digest: null, ceilingMicros: null, items: [], selected: [] };
  const keys = new Set(selected.map(({ unit }) => unit.key));
  const quoted: StudioPricedItem[] = items.map((item) => item.subject !== null && keys.has(item.subject) ? item : { ...item, state: "held", maximumMicros: null });
  const each = purchased.map((item) => `${item.subject} (${item.operationClass}), one at most ${studioExactMoney(item.maximumMicros!)}`).join("; ");
  const held = quoted.filter((item) => item.state === "held");
  const digest = studioDigest({ productionId: address.productionId, stage: waiting.stage, call: "make_again", waiting, priceFence, items: quoted, ceiling });
  return { line: `Make again starts ${each}: at most ${studioExactMoney(ceiling)} on your keys.${held.length === 0 ? "" : ` Still waiting: ${held.map((item) => item.subject).join(", ")}.`}`, links: [], digest, ceilingMicros: ceiling, items: quoted, selected };
}

/** Confirm exactly the held units shown and retain a journal wake in the same transaction. */
export async function confirmStudioAudioPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.stageId !== "voice" && input.stageId !== "score" && input.stageId !== "sound") return false;
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const waiting = await studioAudioAwaitingPrice(rt, address, input.stageId);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const budgetPaths = [productionBudgetPath(address.accountId, address.productionId), stationBudgetPath(address.accountId, address.productionId, waiting.stage)];
  const snapshots = await Promise.all(budgetPaths.map((path) => rt.db.get(path)));
  const price = await studioAudioHeldPrice(rt, address, waiting);
  if (price.ceilingMicros === null || price.digest === null) throw new StudioStageCallRefused("not_eligible", "This work cannot be priced yet. Check its limits and provider keys.");
  if (price.digest !== input.priceDigest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const retryId = `audio-price-${price.digest.slice(7, 39)}`;
  const budgetId = studioCallBudgetId("retry", retryId);
  const budget = newStudioCallBudget(address, budgetId, price.ceilingMicros, price.items);
  await rt.db.transaction(async (tx) => {
    if (input.expectedEpoch !== undefined && input.expectedEpoch !== waiting.epoch) throw new StateConflict("the audio epoch changed");
    await assertStudioWorkActive(tx, address, waiting.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    if (!sameStudioCommitFence(waiting.fence, await studioCommitFence(tx, address)) || studioDigest(await readPrices(tx, address, waiting.stage)) !== studioDigest(waiting.recovery)
      || studioDigest(await readStageNotesHead(tx, address, waiting.stage)) !== studioDigest(waiting.notes)
      || studioDigest((await readStageAgentState(tx, address, waiting.stage)).candidate) !== studioDigest(waiting.candidate)) throw new StateConflict("the audio work changed");
    for (const [stage, head] of Object.entries(waiting.heads)) if (studioDigest(await readStageCallsHead(tx, address, stage as StageId)) !== studioDigest(head)) throw new StateConflict("the audio work changed");
    for (const [id, previous] of Object.entries(waiting.budgets)) if (studioDigest(await readStudioCallBudget(tx, address, id)) !== studioDigest(previous)) throw new StateConflict("the audio price changed");
    for (const [index, path] of budgetPaths.entries()) if (studioDigest(await tx.get(path)) !== studioDigest(snapshots[index])) throw new StateConflict("the audio price changed");
    for (const item of waiting.pending) {
      const action = await tx.get<Action>(hostedActionPath(address.accountId, item.actionId));
      if (studioDigest(action) !== studioDigest(item.action) || (action !== null && !await unsent(tx, address, action, item.logicalStepId))) throw new StateConflict("the audio work changed");
    }
    if (await readStudioCallBudget(tx, address, budgetId) !== null) throw new StateConflict("the audio price was already confirmed");
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), waiting.epoch);
    journal.append({ kind: "retry", stageId: waiting.stage, retryId });
    const existing = waiting.recovery?.epoch === waiting.epoch ? waiting.recovery.entries : [];
    const keys = new Set(price.selected.map(({ unit }) => unit.key));
    const entries = [...existing.filter((entry) => !keys.has(entry.key)), ...price.selected.map((item) => ({ key: item.unit.key, binding: item.binding, ask: item.ask, attempt: item.attempt, budgetId }))];
    const round = studioDigest({ heads: waiting.heads, notes: waiting.notes });
    const whatDigest = studioDigest({ productionId: address.productionId, owner: address.accountId, stage: waiting.stage, epoch: waiting.epoch, round, call: "make_again", work: waiting.pending.map(({ unit, binding, ask, attempt }) => ({ unit: unit.key, binding, ask, attempt })), items: price.items.map(({ maximumMicros: _amount, ...item }) => item) });
    tx.create(budget.path, { ...budget.value, confirmedBy: input.person.accountId, confirmedAt: new Date((rt.clock ?? Date.now)()).toISOString(), stageId: waiting.stage, authorizedEpoch: waiting.epoch, decisionKind: "make_again", whatDigest, round, subjects: [{ kind: "production" }] } satisfies StudioCallBudget);
    tx.set(pricePath(address, waiting.stage), { format: "studio-audio-prices-v1", epoch: waiting.epoch, entries } satisfies AudioPrices);
    journal.write();
  });
  try { await replayStudioAudioPrice(rt, address, waiting.stage, retryId, waiting.epoch); }
  catch (error) { if (!(error instanceof StudioProductionWaiting)) throw error; }
  return true;
}
