import { hostedActionPath, StateConflict, type Action, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { studyBudgetOption } from "./study-price.ts";
import { StateValueIntegrityError } from "../state-values.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { deriveStudioBoard } from "./board.ts";
import { STUDIO_ACT_JOURNAL_OWNER_RESERVE } from "./act-journal-store.ts";
import { advanceStudioStageReads, StudioFollowOnHeld, type StudioReplayScope } from "./after-act.ts";
import { studioArtifactPointerPath, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "./controller-core.ts";
import { planStudioStudies, type StudioStudyPlan, type StudioStudyStage } from "./intent-generation.ts";
import { enqueueStudioMediaJob } from "./media-jobs.ts";
import { readStudioAfterWork, STUDIO_AFTER_WORK_LIMIT, type StudioStudyResume } from "./work-index.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, StudioWorkStopped, type StudioReviewedResumeAct } from "./resume-hold.ts";
import { readStudioShotAcceptanceForCall, studioShotCallExecutorMatches } from "./stage-calls.ts";
import { readStudioCallBudget, studioCallBudgetId, studioDecisionBudgetId } from "./call-budget.ts";
import { validStudioPricedBoardStudies } from "./price-fence.ts";
import { assertStudioStudyRequestCurrent, readStudioStudyRequest, readStudioStudyRequests, setStudioStudyRequestState, studioStudyRequestPath, type StudioStudyRequest } from "./study-request.ts";

/**
 * The study engine. It is loaded on demand from the after-act step and the sweep: a static import would put generation
 * on the front-door import closure, which the closure test forbids.
 */

type Advance = "done" | "waiting" | "queued" | "complete" | "held";
/** A released pass names exactly these jobs, for this request, under this release. */
interface NamedPass { readonly release: StudioReviewedResumeAct; readonly named: ReadonlySet<string> }

async function shotPlanCallExecutorMatches(reader: Pick<StateTransaction, "get">, address: StudioAddress, request: StudioStudyRequest): Promise<boolean> {
  if (!request.trigger.startsWith("call:") || (request.stageId !== "storyboard" && request.callStageId !== "shot-plan")) return true;
  return studioShotCallExecutorMatches(reader, address, request.trigger.slice("call:".length), "study");
}

/** Derivation returns the current board even when a previous pass already wrote it. */
async function deriveBoardChanged(rt: StudioRuntime, address: StudioAddress, epoch: string | null): Promise<boolean> {
  const before = (await readStudioArtifact(rt.db, { ...address, artifactId: "board" }))?.pointer.revision ?? null;
  const board = await deriveStudioBoard(rt, address, epoch);
  return board !== null && board.revision !== before;
}

/**
 * Advance one request by at most one job. A direct request (pass is null) enqueues the next job of this epoch; a released
 * request enqueues only a job its release names. Every write is fenced by the request's own trigger and stamp.
 */
async function advanceRequest(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest, epoch: string | null, pass: NamedPass | null): Promise<{ readonly outcome: Advance; readonly boardChanged: boolean; readonly heldReads?: boolean; readonly reason?: string }> {
  const current = await readStudioStudyRequest(rt.db, address, request.stageId);
  if (current === null || current.state !== "active" || current.trigger !== request.trigger || current.authorizedEpoch !== request.authorizedEpoch || current.releaseHoldId !== request.releaseHoldId) {
    return { outcome: "done", boardChanged: false };
  }
  if (current.priceNeeded === true) return { outcome: "waiting", boardChanged: false, reason: "the study changed and needs a new confirmed price" };
  if (!await shotPlanCallExecutorMatches(rt.db, address, current)) {
    return { outcome: "waiting", boardChanged: false, reason: "the executor changed after this Shot list was accepted" };
  }
  let retryingUnsent = false;
  if (current.lastActionId !== undefined) {
    const last = await rt.db.get<Action>(hostedActionPath(address.accountId, current.lastActionId));
    if (last === null || last.status === "pending" || last.status === "running") return { outcome: "waiting", boardChanged: false, reason: last === null ? "the last study job is missing" : "the last study job is still running" };
    const result = last.result;
    if (result !== null && typeof result === "object" && !Array.isArray(result) && result.outcome !== "result") {
      const repriced = result.outcome === "held" && (result.reason === "spend_refused" || result.reason === "credential_unavailable")
        && current.priceWake?.epoch === epoch && current.priceWake.budgetId !== last.spendBudgetId;
      if (!repriced) {
        const lastActionId = current.lastActionId;
        await rt.db.transaction((tx) => setStudioStudyRequestState(tx, address, current, { state: "held", lastActionId }));
        return { outcome: "held", boardChanged: false };
      }
      retryingUnsent = true;
    }
  }
  let boardChanged = false;
  // A decision-started study creates its first board index when a job result arrives, or when it completes without jobs.
  // The owner's rejection judged the board as it stood, and starting the study must not rewrite that judged board.
  let deferred = false;
  // The deferral holds for job 1 only because the study-authorization source snapshot must stay valid until dispatch. That
  // snapshot is compared at the enqueue guard (enqueueStudioMediaJob's guard), at admission (prepareMedia), and at dispatch
  // (the media job's dispatch hook). It stays valid because every study pass returns "waiting" above, while job 1 is
  // outstanding, so neither deriveStudioBoard call below runs before dispatch. Any other write in that window holds job 1
  // with "The accepted input changed", which fails closed. A future change that derives the board in that window would hold
  // job 1 with no obvious cause.
  if (current.stageId === "storyboard") {
    deferred = (current.lastActionId === undefined || retryingUnsent) && current.trigger.startsWith("decision:");
    if (!deferred) boardChanged = await deriveBoardChanged(rt, address, epoch);
  }
  const plan = await planStudioStudies(rt, address, current.stageId);
  if (plan.kind === "waiting") return { outcome: "waiting", boardChanged, reason: plan.reason };
  if (plan.kind === "complete") {
    if (deferred) boardChanged = await deriveBoardChanged(rt, address, epoch);
    // The reads are queued before the request is marked complete. A failed read leaves the request active, so the retry queues them.
    // A held read is the normal outcome in an ever-held production: it is reported to the caller, not thrown here.
    let heldReads = false;
    try { await finishRequest(rt, address, current, epoch); }
    catch (error) { if (!(error instanceof StudioFollowOnHeld)) throw error; heldReads = true; }
    const lastActionId = current.lastActionId;
    await rt.db.transaction((tx) => setStudioStudyRequestState(tx, address, current, { state: "complete", ...(lastActionId === undefined ? {} : { lastActionId }) }));
    return { outcome: "complete", boardChanged, heldReads };
  }
  const job = plan.jobs[0]!;
  // A study waits for a finite confirmed ceiling: the price its call or rejection was recorded at, or the one the owner's Make again
  // confirmed for the held study. With none (no cap, no limit, a call whose most was not known), nothing is queued and nothing is sent.
  const budget = await studyBudgetOption(rt.db, address, current.stageId, current.trigger);
  if (budget.spendBudgetId === undefined) {
    return { outcome: "waiting", boardChanged, reason: "The study waits for a confirmed price: the owner prices it with Make again once the spending limit and the study's cap are set." };
  }
  if (current.stageId === "storyboard" && current.trigger.startsWith("call:")
    && budget.spendBudgetId === studioCallBudgetId("stage_call", current.trigger.slice("call:".length))) {
    const accepted = await readStudioShotAcceptanceForCall(rt.db, address, current.trigger.slice("call:".length));
    if (accepted !== null) {
      const confirmed = accepted.studies.find((item) => item.artifactId === job.input.result.artifactId);
      const item = accepted.items.find((entry) => entry.stageId === "storyboard" && entry.operationClass === "board-study"
        && entry.subject === job.input.result.artifactId && entry.state === "priced");
      if (!accepted.studiesReady || confirmed === undefined || confirmed.workDigest !== job.workDigest || item === undefined) {
        await rt.db.transaction(async (tx) => {
          const checked = await assertStudioStudyRequestCurrent(tx, address, current);
          tx.set(studioStudyRequestPath(address, current.stageId), { ...checked, priceNeeded: true });
        });
        return { outcome: "waiting", boardChanged, reason: "the confirmed study price no longer names this work" };
      }
    }
  }
  if (current.stageId === "storyboard" && current.trigger.startsWith("decision:") && current.priceWake === undefined
    && job.input.studyAuthorization?.stageId === "shot-plan"
    && await readStudioShotAcceptanceForCall(rt.db, address, job.input.studyAuthorization.callId) !== null) {
    const decisionBudget = await studioDecisionBudgetId(rt.db, address, current.trigger.slice("decision:".length));
    const priced = await readStudioCallBudget(rt.db, address, budget.spendBudgetId);
    if (decisionBudget !== budget.spendBudgetId || priced?.stageId !== "storyboard" || priced.decisionKind !== "send_back"
      || !validStudioPricedBoardStudies(priced.boardStudies)
      || !priced.boardStudies.some((item) => item.artifactId === job.input.result.artifactId && item.workDigest === job.workDigest)
      || !priced.items?.some((item) => item.stageId === "storyboard" && item.operationClass === "board-study"
        && item.subject === job.input.result.artifactId && item.state === "priced")) {
      await rt.db.transaction(async (tx) => {
        const checked = await assertStudioStudyRequestCurrent(tx, address, current);
        tx.set(studioStudyRequestPath(address, current.stageId), { ...checked, priceNeeded: true });
      });
      return { outcome: "waiting", boardChanged, reason: "the confirmed rejection price no longer names this study" };
    }
  }
  if (current.priceWake !== undefined && (current.priceWake.epoch !== epoch
    || !current.priceWake.jobs.some((item) => item.logicalStepId === job.logicalStepId && item.inputDigest === job.inputDigest
      && (current.stageId !== "storyboard" || item.workDigest === job.workDigest)))) {
    await rt.db.transaction(async (tx) => {
      const checked = await assertStudioStudyRequestCurrent(tx, address, current);
      tx.set(studioStudyRequestPath(address, current.stageId), { ...checked, priceNeeded: true });
    });
    return { outcome: "waiting", boardChanged, reason: "the confirmed study price no longer names this work" };
  }
  if (pass !== null && !pass.named.has(`${job.logicalStepId}\n${job.inputDigest}`)) return { outcome: "waiting", boardChanged, reason: "the Resume release does not name the next study job" };
  const authorized = job.input.studyAuthorization === undefined ? job.input : {
    ...job.input,
    studyAuthorization: {
      ...job.input.studyAuthorization, request: {
        stageId: current.stageId, trigger: current.trigger, epoch: current.authorizedEpoch, budgetId: budget.spendBudgetId,
        ...(current.releaseHoldId === undefined ? {} : { releaseHoldId: current.releaseHoldId }),
        ...(job.workDigest === undefined ? {} : { workDigest: job.workDigest }),
      }
    },
  };
  const enqueued = await enqueueStudioMediaJob(rt.db, address, authorized, {
    ...(rt.clock === undefined ? {} : { clock: rt.clock }),
    expectedWorkEpoch: epoch,
    // The study counts against the price confirmed for what started it: the call, or the rejection.
    ...budget,
    ...(pass !== null && epoch !== null ? { releaseHoldId: epoch, studioStudySource: { stageId: current.stageId, trigger: current.trigger, logicalStepId: job.logicalStepId, inputDigest: job.inputDigest } } : {}),
    guard: async (tx, actionId) => {
      const checked = await assertStudioStudyRequestCurrent(tx, address, current);
      const value: StudioStudyRequest = { ...checked, lastActionId: actionId };
      return () => { tx.set(studioStudyRequestPath(address, current.stageId), value); };
    },
  });
  const stored = await readStudioStudyRequest(rt.db, address, current.stageId);
  if (stored?.lastActionId !== enqueued.actionId) {
    await rt.db.transaction((tx) => setStudioStudyRequestState(tx, address, current, { state: "active", lastActionId: enqueued.actionId }));
  }
  return { outcome: "queued", boardChanged };
}

/**
 * Advisory reads for a finished batch: one pass that replays the request's own recorded call, so the agent step queues the
 * art-director reads of every study the batch made. A decision-started request replays that decision.
 */
async function finishRequest(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest, epoch: string | null, scope?: StudioReplayScope): Promise<void> {
  if (request.trigger.startsWith("call:") && request.callStageId !== undefined) {
    await advanceStudioStageReads(rt, address, { kind: "stage_call", stageId: request.callStageId, callId: request.trigger.slice("call:".length) }, epoch, scope);
  } else if (request.trigger.startsWith("decision:")) {
    await advanceStudioStageReads(rt, address, { kind: "decision", stageId: "storyboard", decisionIds: [request.trigger.slice("decision:".length)] }, epoch, scope);
  }
}

/** What one pass did: whether the board changed, and whether a request's reads were held for owner review. */
export interface StudioStudyPass { readonly boardChanged: boolean; readonly held: boolean }

/**
 * After an act: each direct request of this epoch starts its next job. A request stamped for an earlier epoch, or released
 * by a Resume, is the sweep's to advance, so this step starts nothing under a scope. Every direct request is advanced even
 * when another request's reads are held; the held signal is returned so the caller can finish its own step first.
 */
export async function advanceStudioStudyPass(rt: StudioRuntime, address: StudioAddress, epoch: string | null, scope?: StudioReplayScope, boardAtIntent?: number | null): Promise<StudioStudyPass> {
  if (scope !== undefined) return { boardChanged: false, held: false };
  let boardChanged = false;
  let held = false;
  for (const request of await readStudioStudyRequests(rt.db, address)) {
    if (request.state !== "active" || request.releaseHoldId !== undefined || request.authorizedEpoch !== epoch) continue;
    const step = await advanceRequest(rt, address, request, epoch, null);
    boardChanged = boardChanged || step.boardChanged;
    held = held || step.heldReads === true;
  }
  // A standalone pass reports its own writes. An after-act turn also owes intent any board
  // published since its first intent pass, even if another delivery completed the request.
  if (!boardChanged && boardAtIntent !== undefined) {
    const path = studioArtifactPointerPath(address.accountId, address.productionId, "board");
    boardChanged = ((await rt.db.get<{ revision: number }>(path))?.revision ?? null) !== boardAtIntent;
  }
  return { boardChanged, held };
}

/** The boolean form of the pass: it raises the held signal after every request has been advanced. */
export async function advanceStudioStudyRequests(rt: StudioRuntime, address: StudioAddress, epoch: string | null, scope?: StudioReplayScope): Promise<boolean> {
  const pass = await advanceStudioStudyPass(rt, address, epoch, scope);
  if (pass.held) throw new StudioFollowOnHeld();
  return pass.boardChanged;
}

/**
 * Why a request that no Resume names starts no job. Read-only: the planner's wait reason stands as it is. A plan that names jobs,
 * or none, is said in words, because a pass never starts a request that no release names.
 */
async function unmetStudy(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest): Promise<string> {
  let plan: StudioStudyPlan;
  try { plan = await planStudioStudies(rt, address, request.stageId); }
  catch (error) {
    if (error instanceof StateValueIntegrityError) return `the study plan is unreadable: ${error.message}`;
    throw error;
  }
  if (plan.kind === "waiting") return plan.reason;
  if (plan.kind === "jobs") return `the plan names ${plan.jobs.length} study job(s) and no pass starts them`;
  return "the plan names no study job and no pass completes the request";
}

/**
 * The sweep: advance one request only when the current Resume release names it. Defers without writing while fewer than
 * the journal's owner reserve of after-work slots are free. A request that starts no job says why, so a production the sweep
 * parks can name what it waits for.
 */
export async function resumeStudioStudyRequest(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest, expectedEpoch: string | null, untilMs: number): Promise<StudioStudyResume> {
  try {
    await assertStudioWorkActive(rt.db, address, expectedEpoch);
  } catch (error) {
    if (error instanceof StudioWorkStopped) return "stopped";
    throw error;
  }
  const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
  const epoch = fenced.epoch;
  const release = await readStudioReviewedRelease(fenced.db, address, epoch);
  const entry = release?.studies?.find((item) => item.stageId === request.stageId && item.trigger === request.trigger);
  const released = release !== null && entry !== undefined && request.releaseHoldId === epoch;
  const repriced = request.priceWake !== undefined && request.priceWake.epoch === epoch;
  if ((!repriced && !released) || (request.releaseHoldId !== undefined && !released)) {
    if ((rt.clock ?? Date.now)() >= untilMs) return { outcome: "waiting", reason: "the pass reached its deadline" };
    return { outcome: "waiting", reason: await unmetStudy({ ...rt, db: fenced.db }, address, request) };
  }
  if ((rt.clock ?? Date.now)() >= untilMs) return { outcome: "waiting", reason: "the pass reached its deadline" };
  const obligations = Object.keys((await readStudioAfterWork(fenced.db, address))?.obligations ?? {}).length;
  if (STUDIO_AFTER_WORK_LIMIT - obligations < STUDIO_ACT_JOURNAL_OWNER_RESERVE) return "deferred";
  const pass = released ? { release, named: new Set(entry.jobs.map((job) => `${job.logicalStepId}\n${job.inputDigest}`)) } : null;
  const fencedRt: StudioRuntime = { ...rt, db: fenced.db };
  const step = await advanceRequest(fencedRt, address, request, epoch, pass);
  if (step.outcome !== "waiting") return "done";
  if (step.reason === undefined) throw new StateConflict("study wait has no reason");
  return { outcome: "waiting", reason: step.reason };
}

/** What a Resume may name for one request. Read-only: it enqueues nothing and writes nothing. */
export interface StudioStudyContinuation {
  readonly availability: "ready" | "waiting" | "blocked";
  readonly reason?: "price";
  /** Every job the request would run, sorted by identity for the release manifest. Empty unless ready. */
  readonly jobs: readonly { readonly logicalStepId: string; readonly inputDigest: string }[];
  /** Fails with the resume snapshot moved if the request or its price changed after the preview read it. */
  revalidate(tx: StateTransaction): Promise<void>;
}

/** Null when nothing is left to start; the request completes on its next pass. */
export async function prepareStudioStudyContinuation(rt: StudioRuntime, address: StudioAddress, request: StudioStudyRequest): Promise<StudioStudyContinuation | null> {
  let checkedBudget: string | undefined;
  let priceChecked = false;
  let checkedExecutor: boolean | undefined;
  const revalidate = async (tx: StateTransaction): Promise<void> => {
    try {
      await assertStudioStudyRequestCurrent(tx, address, request);
      if (checkedExecutor !== undefined && await shotPlanCallExecutorMatches(tx, address, request) !== checkedExecutor) {
        throw new StateConflict("study executor changed");
      }
      if (priceChecked && (await studyBudgetOption(tx, address, request.stageId, request.trigger)).spendBudgetId !== checkedBudget) throw new StateConflict("study price changed");
    } catch { throw new StateConflict("resume snapshot moved"); }
  };
  if (request.state === "held") return { availability: "blocked", jobs: [], revalidate };
  checkedExecutor = await shotPlanCallExecutorMatches(rt.db, address, request);
  if (!checkedExecutor) return { availability: "blocked", jobs: [], revalidate };
  if (request.priceNeeded === true) return { availability: "waiting", reason: "price", jobs: [], revalidate };
  if (request.lastActionId !== undefined) {
    const last = await rt.db.get<Action>(hostedActionPath(address.accountId, request.lastActionId));
    if (last !== null && (last.status === "pending" || last.status === "running")) return { availability: "waiting", jobs: [], revalidate };
    const result = last?.result;
    if (last !== null && (last.status === "succeeded" || last.status === "failed") && result !== null && typeof result === "object" && !Array.isArray(result) && result.outcome !== "result") {
      return { availability: "blocked", jobs: [], revalidate };
    }
  }
  const plan = await planStudioStudies(rt, address, request.stageId, { preview: true });
  if (plan.kind === "complete") return null;
  if (plan.kind === "waiting") return { availability: plan.reason === "Another action is running." ? "waiting" : "blocked", jobs: [], revalidate };
  checkedBudget = (await studyBudgetOption(rt.db, address, request.stageId, request.trigger)).spendBudgetId;
  priceChecked = true;
  if (checkedBudget === undefined || (request.priceWake !== undefined && checkedBudget !== request.priceWake.budgetId)) {
    return { availability: "waiting", reason: "price", jobs: [], revalidate };
  }
  const priced = request.priceWake;
  const eligible = priced === undefined ? plan.jobs : plan.jobs.slice(0, (() => {
    const firstUnpriced = plan.jobs.findIndex((job) => !priced.jobs.some((item) => item.logicalStepId === job.logicalStepId && item.inputDigest === job.inputDigest
      && (request.stageId !== "storyboard" || item.workDigest === job.workDigest)));
    return firstUnpriced === -1 ? plan.jobs.length : firstUnpriced;
  })());
  if (eligible.length === 0) return { availability: "waiting", reason: "price", jobs: [], revalidate };
  const jobs = eligible.map(({ logicalStepId, inputDigest }) => ({ logicalStepId, inputDigest }))
    .sort((a, b) => (a.logicalStepId < b.logicalStepId ? -1 : a.logicalStepId > b.logicalStepId ? 1 : 0));
  return { availability: "ready", jobs, revalidate };
}
