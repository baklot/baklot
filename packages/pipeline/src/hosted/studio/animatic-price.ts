import { randomUUID } from "node:crypto";
import { owningStation } from "../../../../core/src/operation-classes.ts";
import { productionBudgetPath, stationBudgetPath } from "../budget-state.ts";
import { hostedActionPath, type Action } from "../production-state.ts";
import type { StudioCeilingItem, StudioPricedItem } from "./ceiling-types.ts";
import { animaticGreenlightChallengeId, readStudioAnimaticPriceWake, studioAnimaticPriceWakePath, type StudioAnimaticPriceWake } from "./animatic-greenlight.ts";
import { newStudioCallBudget, readStudioCallBudget, studioAnimaticBudgetId, studioCallBudgetId, type StudioCallBudget } from "./call-budget.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";
import { assertStudioPriceFence, studioPriceFence } from "./price-fence.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "./resume-hold.ts";
import { StudioStageCallRefused } from "./stage-calls.ts";
import { readStudioProductionSpend, studioExactMoney, type StudioLineLink } from "./stage-view.ts";
import { studioStageStartsDetailed, type StudioCallStartWork } from "./starts.ts";

/**
 * The animatic's scratch narration and temporary score are bought under the board's greenlight, at the price the greenlight was
 * confirmed with. A greenlight recorded with no finite price (no limit or cap yet, a call whose most was not known) buys nothing: the
 * sources hold with no request sent, the Animatic stage shows the price they would be bought at, and the owner's Make again records it
 * as `animatic:<greenlightChallengeId>`, only when the press names the digest of what the row showed.
 */

/** The line a held row shows while the sources wait for a price that cannot be shown yet. */
export const STUDIO_ANIMATIC_PRICE_LINE = "The animatic's sources wait for a confirmed price. Set the spending limit and the narration and score caps, then press Make again to confirm the price shown for them.";

export interface StudioAnimaticAwaitingPrice {
  readonly challengeId: string;
  readonly budgetId: string;
  readonly jobs: readonly { readonly actionId: string; readonly logicalStepId: string; readonly inputDigest: string; readonly subject: string; readonly stationId: StudioCeilingItem["stageId"]; readonly operationClass: StudioCeilingItem["operationClass"] }[];
  readonly wake: StudioAnimaticPriceWake | null;
  readonly budgets: readonly { readonly id: string; readonly value: StudioCallBudget | null }[];
  readonly actions: readonly { readonly id: string; readonly value: Action | null }[];
}

/** Find the remaining sources not covered by an existing confirmation, including a legacy partial confirmation. */
export async function studioAnimaticAwaitingPrice(rt: StudioRuntime, address: StudioAddress): Promise<StudioAnimaticAwaitingPrice | null> {
  if (rt.media === undefined || rt.editorial === undefined) return null;
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  const state = await loadStudioBindingState(rt.db, address, release);
  if (state.medium === "audio") return null;
  const challengeId = await animaticGreenlightChallengeId(rt.db, address, release);
  if (challengeId === null) return null;
  const budgetId = studioAnimaticBudgetId(challengeId);
  // The planner and media identity reach the media engine, which the front-door import closure must not load.
  const [{ planStudioAnimaticSources }, { studioMediaJobIdentity }, { studioPriceHoldIsUnsent }] = await Promise.all([import("./intent-generation.ts"), import("./media-jobs.ts"), import("./audio/price-unsent.ts")]);
  const plan = await planStudioAnimaticSources(rt, address, { pricing: true });
  if (plan.kind !== "jobs") return null;
  const [storedWake, fence] = await Promise.all([readStudioAnimaticPriceWake(rt.db, address), readStudioWorkFence(rt.db, address)]);
  const wake = storedWake?.challengeId === challengeId && storedWake.epoch === fence.epoch ? storedWake : null;
  const ids = [...new Set([...(wake?.allocations.map((entry) => entry.budgetId).reverse() ?? []), budgetId, studioCallBudgetId("decision", challengeId)])];
  const budgets = await Promise.all(ids.map(async (id) => ({ id, value: await readStudioCallBudget(rt.db, address, id) })));
  const jobs = await Promise.all(plan.jobs.map(async (job) => {
    if (job.input.stationId === null) throw new Error("a source job names no station");
    const identity = await studioMediaJobIdentity(rt.db, address, job.input);
    return { actionId: identity.actionId, logicalStepId: job.logicalStepId, inputDigest: job.inputDigest, subject: job.input.result.artifactId, stationId: job.input.stationId, operationClass: job.input.operationClass };
  }));
  const actions = await Promise.all(jobs.map(async (job) => ({ id: job.actionId, value: await rt.db.get<Action>(hostedActionPath(address.accountId, job.actionId)) })));
  const unsafeHolds = await Promise.all(actions.map(async ({ value }, index) => {
    const result = value?.result;
    if (value?.status !== "succeeded" || result === null || typeof result !== "object" || Array.isArray(result) || result.outcome !== "held" || result.reason !== "spend_refused") return false;
    return (value.authorizedEpoch ?? null) !== fence.epoch || !await studioPriceHoldIsUnsent(rt.db, address, value, jobs[index]!.logicalStepId);
  }));
  const remaining = new Map<string, number>();
  const uncovered = jobs.filter((job, position) => {
    const action = actions[position]!.value;
    const outcome = action?.result;
    const priceHeld = action?.status === "succeeded" && outcome !== null && typeof outcome === "object" && !Array.isArray(outcome)
      && outcome.outcome === "held" && outcome.reason === "spend_refused";
    if (unsafeHolds[position]) return true;
    const covered = budgets.some(({ id, value }) => {
      if (value?.ceilingMicros == null || value.allowance === undefined || (value.authorizedEpoch ?? null) !== fence.epoch) return false;
      if (wake === null && storedWake?.challengeId === challengeId && storedWake.allocations.some((entry) => entry.budgetId === id)) return false;
      const allocation = wake?.allocations.find((entry) => entry.budgetId === id);
      if (allocation !== undefined && !allocation.jobs.some((item) => item.actionId === job.actionId && item.logicalStepId === job.logicalStepId && item.inputDigest === job.inputDigest)) return false;
      if (priceHeld && (action?.spendBudgetId === id || allocation === undefined)) return false;
      const allowance = value.allowance?.find((entry) => entry.operationClass === job.operationClass);
      if (allowance === undefined) return false;
      const key = `${id}\n${job.operationClass}`;
      const available = remaining.get(key) ?? allowance.operations - allowance.used;
      if (available <= 0) return false;
      remaining.set(key, available - 1);
      return true;
    });
    return !covered;
  });
  return uncovered.length === 0 ? null : { challengeId, budgetId, jobs: uncovered, wake: storedWake, budgets, actions };
}

/** What a held animatic row shows and what its Make again binds. */
export interface StudioAnimaticHeldPrice {
  readonly ceilingMicros: number | null;
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly digest: string | null;
  readonly items: readonly StudioPricedItem[];
}

const NO_WORK: StudioCallStartWork = { stages: [], operations: [], agentCeilings: [], uncapped: [], withheld: [] };

/** Price headroom includes reservations and settlements, which the settings-only price fence omits. */
async function animaticSpendFence(reader: StudioReader, address: StudioAddress, jobs: StudioAnimaticAwaitingPrice["jobs"]): Promise<string> {
  const stations = [...new Set(jobs.map((job) => owningStation(job.operationClass, job.stationId, "picture")))].sort();
  const [production, ...budgets] = await Promise.all([
    reader.get<unknown>(productionBudgetPath(address.accountId, address.productionId)),
    ...stations.map((station) => reader.get<unknown>(stationBudgetPath(address.accountId, address.productionId, station))),
  ]);
  return studioDigest({ production, stations, budgets });
}

/** The price the sources would be bought at now: each at one try, through the class cap admission enforces, clipped to the production's headroom. */
export async function studioAnimaticHeldPrice(rt: StudioRuntime, address: StudioAddress, waiting: StudioAnimaticAwaitingPrice): Promise<StudioAnimaticHeldPrice> {
  const [spend, priceFence] = await Promise.all([readStudioProductionSpend(rt.db, address), studioPriceFence(rt.db, address)]);
  const operations = waiting.jobs.map((job): StudioCeilingItem => ({ stageId: job.stationId, operationClass: job.operationClass, subject: job.subject ?? job.logicalStepId, quantity: 1, attempts: 1 }));
  const detail = await studioStageStartsDetailed(rt, address, { accept: { ...NO_WORK, operations }, sendBack: NO_WORK }, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
  const ceiling = detail?.ceilings.accept ?? null;
  const items = detail?.pricedWork?.accept.items ?? [];
  if (typeof ceiling !== "number" || items.some((item) => item.state !== "priced")) return { ceilingMicros: null, line: STUDIO_ANIMATIC_PRICE_LINE, links: [{ text: "Spending limits", path: "/account/limits" }], digest: null, items: [] };
  return {
    ceilingMicros: ceiling,
    line: `Make again starts the animatic's sources: at most ${studioExactMoney(ceiling)} on your keys.`,
    links: [],
    items,
    digest: studioDigest({ stageId: "animatic", call: "make_again", challengeId: waiting.challengeId, fence: priceFence, jobs: waiting.jobs, budgets: waiting.budgets, actions: waiting.actions, wake: waiting.wake, what: detail?.whatDigest?.accept ?? null, ceilingMicros: ceiling }),
  };
}

/**
 * The owner's priced retry of a held animatic source. Records `animatic:<greenlightChallengeId>` at the amount the row showed and starts
 * the animatic again. Returns false when no animatic source waits for a price (the caller goes on to ordinary Make again). Refuses a
 * price that is not finite, a press that names another digest than the row's, and a greenlight that no longer stands.
 */
export async function confirmStudioAnimaticPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.stageId !== "animatic") return false;
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const fence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const commitFence = await studioCommitFence(rt.db, address);
  const waiting = await studioAnimaticAwaitingPrice(rt, address);
  if (waiting === null) return false;
  const priceFence = await studioPriceFence(rt.db, address);
  const spendFence = await animaticSpendFence(rt.db, address, waiting.jobs);
  const price = await studioAnimaticHeldPrice(rt, address, waiting);
  if (price.ceilingMicros === null || price.digest === null) throw new StudioStageCallRefused("not_eligible", "The animatic's sources cannot be priced yet. Set the spending limit and the caps first.");
  if (input.priceDigest !== price.digest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const previous = waiting.budgets.find((entry) => entry.id === waiting.budgetId)?.value;
  const budgetId = previous?.ceilingMicros == null ? waiting.budgetId : `${waiting.budgetId}:${randomUUID()}`;
  const budget = newStudioCallBudget(address, budgetId, price.ceilingMicros, price.items);
  const prior = waiting.wake?.challengeId === waiting.challengeId && waiting.wake.epoch === fence.epoch ? waiting.wake.allocations : [];
  const wake: StudioAnimaticPriceWake = {
    format: "studio-animatic-price-wake-v1", challengeId: waiting.challengeId, epoch: fence.epoch, pending: true,
    allocations: [...prior, { budgetId, jobs: waiting.jobs.map(({ actionId, logicalStepId, inputDigest }) => ({ actionId, logicalStepId, inputDigest })) }],
  };
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, fence.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    if (await animaticSpendFence(tx, address, waiting.jobs) !== spendFence) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
    const [actualFence, actualWake, budgets, actions, newBudget] = await Promise.all([
      studioCommitFence(tx, address), readStudioAnimaticPriceWake(tx, address),
      Promise.all(waiting.budgets.map(async ({ id }) => ({ id, value: await readStudioCallBudget(tx, address, id) }))),
      Promise.all(waiting.actions.map(async ({ id }) => ({ id, value: await tx.get<Action>(hostedActionPath(address.accountId, id)) }))),
      readStudioCallBudget(tx, address, budgetId),
    ]);
    if (!sameStudioCommitFence(actualFence, commitFence) || studioDigest(actualWake) !== studioDigest(waiting.wake)
      || studioDigest(budgets) !== studioDigest(waiting.budgets) || studioDigest(actions) !== studioDigest(waiting.actions)
      || (budgetId !== waiting.budgetId && newBudget !== null)) {
      throw new StudioStageCallRefused("view_changed", "the animatic sources changed while their price was being read");
    }
    const markOpen = await prepareStudioOpenWork(tx, address, (rt.clock ?? Date.now)());
    tx.set(budget.path, { ...budget.value, confirmedBy: input.person.accountId, confirmedAt: new Date((rt.clock ?? Date.now)()).toISOString(), stageId: "animatic", round: waiting.challengeId, authorizedEpoch: fence.epoch, decisionKind: "make_again", subjects: [{ kind: "production" }], whatDigest: studioDigest({ stageId: "animatic", call: "make_again", challengeId: waiting.challengeId, epoch: fence.epoch, jobs: waiting.jobs, items: price.items.map(({ maximumMicros: _amount, ...item }) => item) }) });
    tx.set(studioAnimaticPriceWakePath(address), wake);
    markOpen();
  });
  // Loaded here: the continuation reaches the media engine, which the front door must not import.
  const { advanceStudioAnimaticAfterAct } = await import("./animatic-continuation.ts");
  await advanceStudioAnimaticAfterAct(rt, address, fence.epoch);
  return true;
}
