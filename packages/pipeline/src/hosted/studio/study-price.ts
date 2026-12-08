import { randomUUID } from "node:crypto";
import { hostedActionPath, StateConflict, type Action } from "../production-state.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "./agent-answers.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { studioPriceHoldIsUnsent } from "./audio/price-unsent.ts";
import { newStudioCallBudget, readStudioFiniteCallBudgetId, studioCallBudgetId, studioDecisionBudgetId, studioStudyBudgetId } from "./call-budget.ts";
import { sameStudioCommitFence, studioCommitFence, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { studioDigest, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";
import { assertStudioPriceFence, studioPriceFence } from "./price-fence.ts";
import { assertStudioWorkActive, readStudioWorkFence } from "./resume-hold.ts";
import { studioExactMoney, readStudioProductionSpend, type StudioLineLink } from "./stage-view.ts";
import { readStageCallsHead, readStageNotesHead, StudioStageCallRefused } from "./stage-calls.ts";
import { assertStudioPriceCeiling, studioStageStartsDetailed, type StudioCallStartWork } from "./starts.ts";
import type { StudioCeilingItem, StudioPricedItem } from "./ceiling-types.ts";
import { readStudioStudyRequest, studioStudyRequestPath, type StudioStudyRequest, type StudioStudyStage } from "./study-request.ts";

/** A priced Make again binds the pending study jobs, their reads, and the recorded request to one owner confirmation. */

/**
 * The confirmed price a study request's work counts against, when one with a finite ceiling exists: the owner's re-price of the held
 * study (`study:<stageId>:<trigger>`), else the price its call or rejection was recorded at (`call:<id>` or `decision:<id>`). A record
 * with no ceiling is no price, so nothing is ever drawn on it.
 */
export async function studyBudgetOption(reader: StudioReader, address: StudioAddress, stageId: string, trigger: string): Promise<{ readonly spendBudgetId?: string }> {
  if (stageId === "storyboard" || stageId === "proof-of-concept") {
    const request = await readStudioStudyRequest(reader, address, stageId);
    if (request?.trigger === trigger && request.priceNeeded === true) return {};
    if (request?.trigger === trigger && request.priceWake !== undefined) {
      const wakeBudget = await readStudioFiniteCallBudgetId(reader, address, request.priceWake.budgetId);
      if (wakeBudget !== null) return { spendBudgetId: wakeBudget };
    }
  }
  const [kind, ...rest] = trigger.split(":");
  const id = rest.join(":");
  // A retry is authority only while its current request carries the exact priced wake.
  const own = stageId === "storyboard" ? null : await readStudioFiniteCallBudgetId(reader, address, studioStudyBudgetId(stageId, trigger));
  if (own !== null) return { spendBudgetId: own };
  const budgetId = kind === "call" ? studioCallBudgetId("stage_call", id) : await studioDecisionBudgetId(reader, address, id);
  const finite = budgetId === null ? null : await readStudioFiniteCallBudgetId(reader, address, budgetId);
  return finite === null ? {} : { spendBudgetId: finite };
}

/** A price or credential hold can be repriced only when its operations are proved unsent. */
export async function readStudioStudyPriceHold(reader: StudioReader, address: StudioAddress, request: StudioStudyRequest): Promise<Action | null> {
  if (request.lastActionId === undefined) return null;
  const action = await reader.get<Action>(hostedActionPath(address.accountId, request.lastActionId));
  const result = action?.result;
  return action?.productionId === address.productionId && action.kind === STUDIO_MEDIA_ACTION_KIND && action.status === "succeeded"
    && result !== null && typeof result === "object" && !Array.isArray(result)
    && result.outcome === "held" && (result.reason === "spend_refused" || result.reason === "credential_unavailable") ? action : null;
}

async function studyHoldIsUnsent(reader: StudioReader, address: StudioAddress, action: Action): Promise<boolean> {
  const payload = action.payload;
  if (payload === null || typeof payload !== "object" || Array.isArray(payload) || typeof payload.logicalStepId !== "string") return false;
  try { return await studioPriceHoldIsUnsent(reader, address, action, payload.logicalStepId); }
  catch (error) {
    if (error instanceof StateConflict || error instanceof StateValueIntegrityError) return false;
    throw error;
  }
}

/** The waiting request and its price record, including an unsent legacy admission hold. */
export async function studioStudyAwaitingPrice(reader: StudioReader, address: StudioAddress, stageId: string): Promise<{ readonly request: StudioStudyRequest; readonly budgetId: string } | null> {
  if (stageId !== "storyboard" && stageId !== "proof-of-concept") return null;
  const request = await readStudioStudyRequest(reader, address, stageId);
  if (request === null || request.state === "complete") return null;
  const held = await readStudioStudyPriceHold(reader, address, request);
  if (request.state === "held" && held === null && request.priceNeeded !== true) return null;
  if (held !== null && !await studyHoldIsUnsent(reader, address, held)) return { request, budgetId: studioStudyBudgetId(request.stageId, request.trigger) };
  const workFence = request.priceWake === undefined ? null : await readStudioWorkFence(reader, address);
  const staleWake = request.priceWake !== undefined && workFence?.epoch !== request.priceWake.epoch;
  const finite = (await studyBudgetOption(reader, address, request.stageId, request.trigger)).spendBudgetId;
  if (!staleWake && request.priceNeeded !== true && finite !== undefined && (held === null || (request.priceWake?.budgetId === finite && held.spendBudgetId !== finite))) return null;
  return { request, budgetId: studioStudyBudgetId(request.stageId, request.trigger) };
}

/** The line a held row shows while its study waits for a price that cannot be shown yet (no limit, no cap, a call whose most is not known). */
export const STUDIO_STUDY_PRICE_LINE = "The study waits for a confirmed price. Set the spending limit and the study's cap, then press Make again to confirm the price shown for it.";

/** What the owner sees and the exact remaining jobs the confirmation authorizes. */
export interface StudioStudyHeldPrice {
  readonly ceilingMicros: number | null;
  readonly line: string;
  readonly links: readonly StudioLineLink[];
  readonly digest: string | null;
  readonly items: readonly StudioPricedItem[];
  readonly jobs: readonly { readonly logicalStepId: string; readonly inputDigest: string; readonly workDigest?: string }[];
}

const NO_WORK: StudioCallStartWork = { stages: [], operations: [], agentCeilings: [], uncapped: [], withheld: [] };

/** Price the recorded request's real remaining jobs and the reads those jobs will queue. */
export async function studioStudyHeldPrice(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest): Promise<StudioStudyHeldPrice> {
  const unavailable = { ceilingMicros: null, line: STUDIO_STUDY_PRICE_LINE, links: [{ text: "Spending limits", path: "/account/limits" }], digest: null, items: [], jobs: [] };
  const held = await readStudioStudyPriceHold(rt.db, address, request);
  if (held !== null && !await studyHoldIsUnsent(rt.db, address, held)) return { ...unavailable, line: "The previous study attempt cannot be verified as unsent. Resolve it before trying again.", links: [] };
  // The planner reaches the media engine, which the front-door import closure must not load.
  const { planStudioStudies } = await import("./intent-generation.ts");
  const [plan, priceFence, spend, executor] = await Promise.all([
    planStudioStudies(rt, address, request.stageId, { preview: true }),
    studioPriceFence(rt.db, address), readStudioProductionSpend(rt.db, address), readAgentExecutor(rt.db, address.accountId),
  ]);
  if (plan.kind !== "jobs") return unavailable;
  const operations: StudioCeilingItem[] = plan.jobs.map(({ input }) => {
    if (input.stationId === null) throw new Error("a study job names no station");
    return { stageId: input.stationId, operationClass: input.operationClass, subject: input.result.artifactId, quantity: 1, attempts: 1 };
  });
  if (executor.choice === "studio") {
    const reads = loadStudioAgentTasks()[request.stageId].reads.filter((read) => read.enabled && !read.gate).length;
    if (reads > 0) operations.push({ stageId: request.stageId, operationClass: "model-review", quantity: reads * plan.jobs.length, attempts: AGENT_WORK_ATTEMPT_LIMIT });
  }
  const detail = await studioStageStartsDetailed(rt, address, { accept: { ...NO_WORK, operations }, sendBack: NO_WORK }, { budgetMicros: spend.budgetMicros, spentMicros: spend.spentMicros });
  const ceiling = detail?.ceilings.accept ?? null;
  const items = detail?.pricedWork?.accept.items ?? [];
  if (typeof ceiling !== "number" || items.some((item) => item.operationClass !== "model-review" && item.state !== "priced")) return unavailable;
  const jobs = plan.jobs.map(({ logicalStepId, inputDigest, workDigest }) => ({ logicalStepId, inputDigest, ...(workDigest === undefined ? {} : { workDigest }) }));
  return {
    ceilingMicros: ceiling,
    line: `Make again starts the studies: at most ${studioExactMoney(ceiling)} on your keys.`,
    links: [],
    items,
    jobs,
    digest: studioDigest({ stageId: request.stageId, call: "study", request, fence: priceFence, jobs, what: detail?.whatDigest?.accept ?? null, ceilingMicros: ceiling }),
  };
}

/**
 * The owner's priced retry. Records the budget the waiting study draws on at the amount its row showed, only when the press names that
 * row's digest, and runs the study pass. Returns false when no study waits for a price (the caller goes on to ordinary Make again).
 */
export async function confirmStudioStudyPrice(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly stageId: string; readonly priceDigest?: string | undefined; readonly expectedEpoch?: string | null }): Promise<boolean> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
  const fence = await assertStudioWorkActive(rt.db, address, input.expectedEpoch);
  const commitFence = await studioCommitFence(rt.db, address);
  const waiting = await studioStudyAwaitingPrice(rt.db, address, input.stageId);
  if (waiting === null) return false;
  const [priceFence, notes, calls, held, existing] = await Promise.all([
    studioPriceFence(rt.db, address), readStageNotesHead(rt.db, address, waiting.request.stageId),
    readStageCallsHead(rt.db, address, waiting.request.stageId), readStudioStudyPriceHold(rt.db, address, waiting.request),
    readStudioFiniteCallBudgetId(rt.db, address, waiting.budgetId),
  ]);
  const price = await studioStudyHeldPrice(rt, address, waiting.request);
  if (price.ceilingMicros === null || price.digest === null) {
    throw new StudioStageCallRefused("not_eligible", price.line);
  }
  if (input.priceDigest !== price.digest) throw new StudioStageCallRefused("price_changed", "the price changed since this page showed it");
  const budgetId = existing === null ? waiting.budgetId : `${waiting.budgetId}:${randomUUID()}`;
  const budget = newStudioCallBudget(address, budgetId, price.ceilingMicros, price.items);
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, fence.epoch);
    await assertStudioPriceFence(tx, address, priceFence);
    await assertStudioPriceCeiling(tx, rt, address, price.items, price.ceilingMicros!);
    const [request, actualFence, actualNotes, actualCalls, actualHeld, priorBudget] = await Promise.all([
      readStudioStudyRequest(tx, address, waiting.request.stageId), studioCommitFence(tx, address),
      readStageNotesHead(tx, address, waiting.request.stageId), readStageCallsHead(tx, address, waiting.request.stageId),
      readStudioStudyPriceHold(tx, address, waiting.request), readStudioFiniteCallBudgetId(tx, address, waiting.budgetId),
    ]);
    if (request === null || studioDigest(request) !== studioDigest(waiting.request) || !sameStudioCommitFence(actualFence, commitFence)
      || studioDigest(actualNotes) !== studioDigest(notes) || studioDigest(actualCalls) !== studioDigest(calls)
      || studioDigest(actualHeld) !== studioDigest(held) || priorBudget !== existing) {
      throw new StudioStageCallRefused("view_changed", "the study changed while its price was being read");
    }
    if (actualHeld !== null && !await studyHoldIsUnsent(tx, address, actualHeld)) {
      throw new StudioStageCallRefused("view_changed", "the previous study attempt cannot be verified as unsent");
    }
    const markOpen = await prepareStudioOpenWork(tx, address, (rt.clock ?? Date.now)());
    // Keep a current release for re-arming its held action; an earlier release cannot authorize this confirmation.
    const { priceNeeded: _priceNeeded, releaseHoldId, ...currentRequest } = request;
    const subjects = request.stageId === "storyboard"
      ? price.items.filter((item) => item.operationClass === "board-study" && item.subject?.startsWith("board-study/")).map((item) => ({ kind: "shot" as const, shotId: item.subject!.slice("board-study/".length) }))
      : [{ kind: "production" as const }];
    tx.set(budget.path, { ...budget.value, confirmedBy: input.person.accountId, confirmedAt: new Date((rt.clock ?? Date.now)()).toISOString(), stageId: request.stageId, round: request.trigger, authorizedEpoch: fence.epoch, decisionKind: "make_again", subjects, whatDigest: price.digest });
    tx.set(studioStudyRequestPath(address, request.stageId), { ...currentRequest, state: "active", authorizedEpoch: fence.epoch, ...(releaseHoldId !== undefined && releaseHoldId === fence.epoch ? { releaseHoldId } : {}), priceWake: { epoch: fence.epoch, budgetId, jobs: price.jobs } });
    markOpen();
  });
  // Loaded here: the study engine reaches generation, which the front door (this module is on its closure through the stage view) must not import.
  const { advanceStudioStudyPass } = await import("./study-work.ts");
  await advanceStudioStudyPass(rt, address, fence.epoch);
  return true;
}
