import { confirmStudioStudyPrice } from "./study-price.ts";
import { confirmStudioAnimaticPrice } from "./animatic-price.ts";
import { hasFiniteStudioWorkBudget, hasStudioEditorialMakeConfirmation, isStudioEditorialStage, newStudioCallBudget, newStudioEditorialMakeConfirmation, readStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, STUDIO_UNPRICED_BUDGET, StudioEditorialBudgetUnconfirmed, studioActionBudgetId, studioCallBudgetId, studioEditorialMakeBudgetId, studioEditorialMakeConfirmationPath, studioEditorialMakeNeedsConfirmation, studioOperationBudgetId, studioWorkBilledTo } from "./call-budget.ts";
import { prepareStudioOpenWork } from "./open-work-index.ts";
import { randomBytes } from "node:crypto";
import { studioAgentItemPatterns, studioAgentTaskForMedium, studioAgentTaskSchema, type StudioAgentTask } from "../../../../core/src/studio/agent-task.ts";
import type { StudioStageDefinition } from "../../../../core/src/studio/stage.ts";
import {
  STUDIO_AGENT_WORK_FORMAT, studioAgentWorkIdSchema, studioAgentWorkIndexSchema, studioAgentWorkOpenSchema,
  studioAgentWorkRecordSchema, type StudioAgentContext, type StudioAgentHoldMedia, type StudioAgentWorkIndex, type StudioAgentWorkOpen, type StudioAgentWorkRecord
} from "../../../../core/src/studio/agent-work.ts";
import { digestSchema, engineGateSchema, type CreativeStation, type StatusReasonCode, type StudioMedium } from "../../../../core/src/studio/common.ts";
import { studioReviewRenditionFile, type StudioReviewItems } from "../../../../core/src/studio/review-media.ts";
import type { StageCall } from "../../../../core/src/studio/stage-call.ts";
import { validateStudioPointer, validateStudioRevision, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hostedActionId } from "../controller.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, studioGateRetryAuthorizes, validStudioWorkHandoff, type Action, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, canonicalStateJson, STATE_MUTATION_MAX_DOCUMENTS, StateValueIntegrityError } from "../state-values.ts";
import type { StudioAct } from "./act.ts";
import type { StudioReplayScope } from "./after-act.ts";
import { runFreeIntentInstruments } from "./loop.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "./agent-answers.ts";
import type { StudioAgentTaskLookup } from "./agent-availability.ts";
import { studioAgentWorkId } from "./agent-work-id.ts";
import { agentWorkAuthority } from "./agent-work-authority.ts";
import { readStudioAgentReviewSource } from "./agent-review-source.ts";
import type { StudioAgentReviewSourcePort } from "./agent-ports.ts";
import type { StudioStoredMedia } from "./media-ports.ts";
import { captureStudioAudioConsent } from "./audio/consent.ts";
import { assertStudioConsentFence, isStudioConsentWorkHeldDetail, prepareStudioConsentFence, StudioConsentHeld, type StudioConsentFence } from "./audio/consent-fence.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import { studioAudioPlanSources } from "./audio/plan-provenance.ts";
import { studioGrantedMediaFrom } from "./media-store.ts";
import { assembleAgentContext, effectiveSources, STUDIO_AGENT_REVIEW_NOT_READY, studioAgentGateNodes, studioAgentInputAccepted, studioAgentMediaOwner, studioAgentRequiredInputs, studioAgentStageScope, type StudioAgentConsentFence, type StudioAgentContextPart } from "./agent-context.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentWorkIndexPath, agentWorkOpenFits, agentWorkOpenPath, agentWorkPath, closeProductionAgentWork, effectiveAgentExecutor, pruneTerminalAgentWork, readAgentWork, readAgentWorkIndex, readAgentWorkOpen, readStageAgentReadHead, readStageAgentState, studioCandidateTargetDigest, type StudioStageAgentState } from "./agent-records.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
export { closeProductionAgentWork } from "./agent-records.ts";
import { STUDIO_RESUME_APPROVAL_READ_LIMIT, assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, StudioWorkStopped, type StudioResumeAgent, type StudioResumeApprovalRead, type StudioReviewedResumeAct } from "./resume-hold.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { STUDIO_ACT_JOURNAL_LIMIT, STUDIO_ACT_JOURNAL_OWNER_RESERVE, prepareStudioActJournal, readStudioActJournal, studioWorkOrigin, type StudioActToken } from "./act-journal-store.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { studioArtifactPointerPath, studioArtifactRevisionPath, studioDigest, studioReviewChallengePath, studioSubjectKey, type StudioBindingState, type StudioGateActionPayload, type StudioPerson, type StudioRuntime, type StudioUnitRef } from "./contract.ts";
import { assertActive, outstandingStudioActions, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { studioJournalEntryHeld } from "./follow-on.ts";
import { studioInstrumentCost } from "./control-standing.ts";
import { parseStudioSelector, resolveStudioSelector, studioArtifactCurrency, studioBoundInputs, studioDecisionBinding, studioEntrySnapshot, studioEvidenceNodes, studioGateBinding } from "./graph.ts";
import { STUDIO_INSTRUMENTS } from "./instruments/index.ts";
import { isStudioState, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { studioJoinRepairs, studioStageInputsFor, studioTransitionsRole } from "./joins/applicability.ts";
import type { StudioReviewRenditionRef } from "./model-call.ts";
import { readStudioReviewChallenge } from "./review.ts";
import { HUMAN_CURRENCY_KEYS } from "./human-currency.ts";
import { studioReviewMediaFor, studioReviewMediaFrom, type StudioReviewMediaRead } from "./review-media.ts";
import { StudioProductionWaiting } from "./held-gates.ts";
import {
  loadStageBindingSource, noteStates, studioShotCallExecutorMatches, readStageCalls, readStageCallsHead, readStageNotes, readStageNoteSends, studioStageBindingOf,
  readStageSourceFence, stageBindingFrom, stageCallState, studioStageNotesHeadPath, type StudioStageBindingSource, type StudioStageBinding, type StudioStageCallsHead, type StudioStageSourceFence,
} from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry, studioEvidenceStation, type StudioStageScope } from "./stage-registry.ts";
import { studioStageModuleFor } from "./stages/modules.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "./stage-view.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { studioLoopOptionsOf } from "./hold-writer-cutover.ts";
import { assertStudioPriceFence, studioPriceFence } from "./price-fence.ts";
import { studioEditorialHeldMake, studioEditorialHeldMakeStartsDetailed } from "./starts.ts";
import { studioCommissionPath, parseStudioCommissionRecord, readStudioCommission } from "./commission-store.ts";
import type { StudioProductionView } from "./controller.ts";
import { STUDIO_DEPENDENCY_GRAPH } from "./dependency-graph.ts";
import { agentRowMakers, agentRowsMakers, type StudioAgentMakers, type StudioMakerRow } from "./agent-makers.ts";

export const AGENT_RUNNER_LEASE_MS = 900_000;
export const AGENT_STUDIO_LEASE_MS = 300_000;
export const AGENT_ASSISTANT_LEASE_MS = 1_800_000;
export type AgentWorkLease = NonNullable<StudioAgentWorkRecord["lease"]>;
export type AgentRunnerLease = NonNullable<StudioAgentWorkIndex["runner"]>;

export function studioAgentWorkActionId(address: StudioAddress, work: StudioAgentWorkRecord, ordinal: number): string {
  return hostedActionId(address.productionId, `agent-work/${work.workId}/${ordinal}`, work.inputBindingDigest);
}

function nowOf(rt: StudioRuntime): number {
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0) throw new StateValueIntegrityError("invalid work clock");
  return now;
}
function workEntry(work: StudioAgentWorkRecord): StudioAgentWorkIndex["open"][number] {
  return { workId: work.workId, stageId: work.stageId, kind: work.kind, executor: work.executor, state: work.state };
}
function checkedWork(value: unknown): StudioAgentWorkRecord { return studioAgentWorkRecordSchema.parse(value); }
function recordingConsentHeld(work: StudioAgentWorkRecord): boolean {
  return work.state === "held" && work.hold?.reason === "binding_unavailable" && isStudioConsentWorkHeldDetail(work.hold.detail);
}
function assertRunner(index: StudioAgentWorkIndex, lease: AgentRunnerLease | undefined, now: number, skew: number): void {
  if (!lease || !index.runner || index.runner.executionNonce !== lease.executionNonce || index.runner.expiresAtMs !== lease.expiresAtMs || (index.runner.workEpoch ?? null) !== (lease.workEpoch ?? null) || lease.expiresAtMs <= now + skew) throw new StateConflict("stale or expired runner lease");
}
function assertLease(work: StudioAgentWorkRecord, lease: AgentWorkLease, now: number, skew: number): void {
  const current = work.lease;
  if (work.state !== "running" || current === null || current.owner !== lease.owner || current.claimId !== lease.claimId || current.epoch !== lease.epoch || current.expiresAtMs !== lease.expiresAtMs || (current.workEpoch ?? null) !== (lease.workEpoch ?? null) || current.expiresAtMs <= now + skew) throw new StateConflict("stale or expired work lease");
}

/** The opaque challenge binds both the served material and this particular claim. */
export function agentWorkChallenge(work: StudioAgentWorkRecord): string | null {
  if (work.state !== "running" || work.lease === null || work.instructionsDigest === null || work.contextDigest === null) return null;
  return studioDigest({ workId: work.workId, instructionsDigest: work.instructionsDigest, contextDigest: work.contextDigest, epoch: work.lease.epoch, claimId: work.lease.claimId });
}
async function activeProduction(tx: StateTransaction, address: StudioAddress): Promise<void> {
  const production = await tx.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || !isStudioState(production.state)) throw new StateConflict("studio production not found");
  assertActive(production);
}

/** Only one execution owns a production's runner; a new nonce fences the old execution. */
export async function claimAgentRunner(rt: StudioRuntime, address: StudioAddress, launch?: { readonly attemptId: string; readonly epoch: string | null }, taskFor?: StudioAgentTaskLookup): Promise<AgentRunnerLease | null> {
  const nonce = randomBytes(16).toString("hex");
  const env = launch === undefined ? null : await prepareAgentInputEnvironment(rt, address);
  return rt.db.transaction(async (tx) => {
    const fence = await readStudioWorkFence(tx, address);
    if (fence.state !== "active" || (launch === undefined && fence.epoch !== null)) return null;
    const now = nowOf(rt);
    const [index] = await Promise.all([readAgentWorkIndex(tx, address), activeProduction(tx, address)]);
    if (launch !== undefined && (launch.epoch !== fence.epoch || index.launch?.attemptId !== launch.attemptId
      || index.launch.epoch !== launch.epoch || index.launch.consumed === true)) return null;
    if (index.runner !== null && index.runner.expiresAtMs + rt.maxClockSkewMs > now) return null;
    if (launch !== undefined) {
      const choice = await readAgentExecutor(tx, address.accountId);
      if (choice.choice !== "studio" || (index.launch?.executorRevision !== undefined && choice.revision !== index.launch.executorRevision)) return null;
      if (fence.epoch !== null || index.launch?.executorRevision !== undefined) {
        const tasks = taskFor ?? ((stageId: CreativeStation) => loadStudioAgentTasks()[stageId]);
        if (!await hasClaimableStudioWorkInTransaction(tx, address, index, tasks, now, rt.maxClockSkewMs, env)) return null;
      }
    }
    const runner = { executionNonce: nonce, expiresAtMs: now + AGENT_RUNNER_LEASE_MS, workEpoch: fence.epoch };
    // Consuming the ticket prevents another execution from claiming it. Its
    // send permit remains Archive-visible until the original send expires.
    const next = studioAgentWorkIndexSchema.parse(launch === undefined
      ? { ...index, runner }
      : { ...index, runner, launch: { ...index.launch!, consumed: true } });
    assertStateMutationBudget([next]);
    tx.set(agentWorkIndexPath(address), next);
    return runner;
  });
}
export async function renewAgentRunner(rt: StudioRuntime, address: StudioAddress, lease: AgentRunnerLease): Promise<AgentRunnerLease> {
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, lease.workEpoch ?? null);
    const now = nowOf(rt); const index = await readAgentWorkIndex(tx, address);
    await activeProduction(tx, address);
    assertRunner(index, lease, now, rt.maxClockSkewMs);
    const runner = { executionNonce: lease.executionNonce, expiresAtMs: now + AGENT_RUNNER_LEASE_MS, workEpoch: lease.workEpoch ?? null };
    const next = studioAgentWorkIndexSchema.parse({ ...index, runner });
    assertStateMutationBudget([next]); tx.set(agentWorkIndexPath(address), next); return runner;
  });
}
export async function releaseAgentRunner(rt: StudioRuntime, address: StudioAddress, lease: AgentRunnerLease): Promise<void> {
  await rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, lease.workEpoch ?? null);
    const now = nowOf(rt); const index = await readAgentWorkIndex(tx, address);
    assertRunner(index, lease, now, rt.maxClockSkewMs);
    const next = studioAgentWorkIndexSchema.parse({ ...index, runner: null });
    assertStateMutationBudget([next]); tx.set(agentWorkIndexPath(address), next);
  });
}

interface InputAcceptance {
  readonly stageId: CreativeStation;
  readonly bindingDigest: string;
  readonly kind: "stage_call" | "decision";
  readonly id: string;
  readonly at: string;
  readonly person: StudioPerson;
}
export interface PreparedEnvironment {
  readonly source: StudioStageBindingSource;
  readonly state: StudioBindingState;
  readonly scope: StudioStageScope;
  readonly stages: ReadonlyMap<CreativeStation, StudioStageDefinition>;
  readonly bindings: ReadonlyMap<CreativeStation, StudioStageBinding>;
  readonly heads: ReadonlyMap<CreativeStation, StudioStageCallsHead | null>;
  readonly calls: ReadonlyMap<CreativeStation, readonly StageCall[]>;
  readonly inputs: ReadonlyMap<CreativeStation, InputAcceptance>;
  readonly notApplicable: ReadonlySet<CreativeStation>;
}
function currentMediaVersion(env: PreparedEnvironment, stageId: CreativeStation): number | null {
  const primary = env.stages.get(stageId)?.artifacts.primary;
  return primary ? env.bindings.get(stageId)?.artifacts.find((item) => item.artifactId === primary)?.revision ?? null : null;
}
async function prepareEnvironment(rt: StudioRuntime, address: StudioAddress): Promise<PreparedEnvironment> {
  const registry = loadStudioStageRegistry();
  const source = await loadStageBindingSource(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const [view, commission] = await Promise.all([source.productionView(), readStudioCommission(rt.db, address)]);
  const scope = studioAgentStageScope(source, view.state, commission);
  const definitions = registry.inPhaseOrder.map((stage) => effectiveStageDefinition(registry, stage.id, scope));
  const oneShot = studioTransitionsRole(view.state) === "not_applicable";
  const rows = await Promise.all(definitions.map(async ({ definition: stage, notApplicable }) => {
    const [binding, head] = await Promise.all([
      oneShot && stage.id === "bridges" ? Promise.resolve(studioStageBindingOf([], [])) : stageBindingFrom(rt.db, address, source, stage, scope),
      readStageCallsHead(rt.db, address, stage.id),
    ]);
    const calls = await readStageCalls(rt.db, address, stage.id, head);
    return { stage, binding, head, calls, notApplicable };
  }));
  const inputs = new Map<CreativeStation, InputAcceptance>();
  for (const row of rows) {
    if (row.stage.decision === null) {
      const current = stageCallState(row.calls, row.binding.digest);
      if (current?.call === "accept") inputs.set(row.stage.id, { stageId: row.stage.id, bindingDigest: row.binding.digest, kind: "stage_call", id: current.id, at: current.createdAt, person: current.actor });
      continue;
    }
    const decisions = view.review.versions.flatMap((entry) => entry.decisions).filter((decision) => {
      if (decision.stage !== row.stage.decision?.humanStage || decision.actor.kind !== "person" || view.review.head?.current[studioSubjectKey(decision.stage, decision.subject)] !== decision.version) return false;
      const live = studioDecisionBinding(view.state, decision.stage, decision.subject);
      return live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === decision.digests[key]);
    });
    const latestBySubject = new Map<string, (typeof decisions)[number]>();
    for (const decision of decisions) {
      const key = studioSubjectKey(decision.stage, decision.subject); const previous = latestBySubject.get(key);
      if (previous === undefined || previous.committedSequence < decision.committedSequence) latestBySubject.set(key, decision);
    }
    const latest = [...latestBySubject.values()];
    if (latest.length > 0 && latest.every((decision) => decision.decision === "approve")) {
      const newest = latest.sort((a, b) => b.committedSequence - a.committedSequence)[0]!;
      if (newest.actor.kind === "person") inputs.set(row.stage.id, { stageId: row.stage.id, bindingDigest: studioDigest(latest.map((decision) => ({ id: decision.id, digests: decision.digests })).sort((a, b) => a.id.localeCompare(b.id))), kind: "decision", id: newest.id, at: newest.createdAt, person: newest.actor });
    }
  }
  const notApplicable = new Set(rows.filter((row) => row.notApplicable !== null || (oneShot && row.stage.id === "bridges")).map((row) => row.stage.id));
  return { source, state: view.state, scope, stages: new Map(rows.map((row) => [row.stage.id, row.stage])), bindings: new Map(rows.map((row) => [row.stage.id, row.binding])), heads: new Map(rows.map((row) => [row.stage.id, row.head])), calls: new Map(rows.map((row) => [row.stage.id, row.calls])), inputs, notApplicable };
}

/** The id a pricing preview gives the call the owner has not yet made. */
export const STUDIO_HYPOTHETICAL_CALL_ID = "call_preview";

/** A stage call the owner is about to make, for a pricing preview: nothing records it. */
export interface StudioHypotheticalCall {
  readonly stageId: CreativeStation;
  readonly call: "accept" | "send_back";
  readonly person: StudioPerson;
  readonly at: string;
}

/**
 * The environment as the engine would find it once the call was recorded: the call stands on the stage's binding, an accept
 * counts as its accepted input, and a send back names the notes still open (none open means no call can be made, and the
 * environment is returned as it is).
 */
async function withHypotheticalCall(rt: StudioRuntime, address: StudioAddress, env: PreparedEnvironment, hypothetical: StudioHypotheticalCall): Promise<PreparedEnvironment> {
  const { stageId, call, person, at } = hypothetical;
  const stage = env.stages.get(stageId);
  const binding = env.bindings.get(stageId);
  if (stage === undefined || binding === undefined || env.notApplicable.has(stageId)) return env;
  const existing = env.calls.get(stageId) ?? [];
  let noteIds: string[] = [];
  if (call === "send_back") {
    const states = noteStates(await readStageNotes(rt.db, address, stageId), await readStageNoteSends(rt.db, address, stageId, existing, env.scope));
    noteIds = states.filter((item) => item.state === "open" && (stage.decision !== null || item.note.madeOn.bindingDigest === binding.digest)).map((item) => item.note.id);
    if (noteIds.length === 0) return env;
  }
  const recorded: StageCall = { schemaVersion: 1, id: STUDIO_HYPOTHETICAL_CALL_ID, productionId: address.productionId, stageId, call, binding: { artifacts: [...binding.artifacts], evidence: [...binding.evidence], digest: binding.digest }, version: null, noteIds, actor: person, createdAt: at };
  const inputs = new Map(env.inputs);
  if (call === "accept") inputs.set(stageId, { stageId, bindingDigest: binding.digest, kind: stage.decision === null ? "stage_call" : "decision", id: recorded.id, at, person });
  else inputs.delete(stageId);
  return { ...env, calls: new Map(env.calls).set(stageId, [...existing, recorded]), inputs };
}
/** The environment that launch and claim checks read input acceptance from. Prepared outside any transaction, checked inside one. */
export async function prepareAgentInputEnvironment(rt: StudioRuntime, address: StudioAddress): Promise<PreparedEnvironment | null> {
  const index = await readAgentWorkIndex(rt.db, address);
  if (!index.open.some((entry) => entry.kind === "read" && (entry.state === "queued" || entry.state === "running"))) return null;
  return prepareEnvironment(rt, address);
}
function inputDigest(stageId: CreativeStation, env: PreparedEnvironment, commission: { readonly at: string; readonly person: StudioPerson } | null, productionId: string): { digest: string; startedBy: StudioAgentWorkRecord["startedBy"] } | null {
  if (stageId === "bridges") {
    const role = studioTransitionsRole(env.state);
    if (role === "not_applicable" || (role === "no_joins" && env.state.artifacts.has("timeline")) || studioJoinRepairs(env.state).length > 0) return null;
  }
  if (stageId === "cut" && studioJoinRepairs(env.state).length > 0) return null;
  const stage = env.stages.get(stageId)!;
  if (stage.inputs.length === 0) {
    if (commission === null) return null;
    return { digest: studioDigest({ commission: productionId }), startedBy: { kind: "commission", stageId, id: productionId, at: commission.at, person: commission.person } };
  }
  if (stage.inputs[0] === "*") return null;
  const accepted = studioStageInputsFor(stageId, stage.inputs.filter((id): id is CreativeStation => id !== "*"), env.state).map((id) => env.inputs.get(id));
  if (accepted.some((item) => item === undefined)) return null;
  const values = accepted as InputAcceptance[];
  const newest = [...values].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0];
  if (!newest) return null;
  return {
    digest: studioDigest(values.map((item) => ({ stageId: item.stageId, bindingDigest: item.bindingDigest, kind: item.kind, id: item.id }))),
    startedBy: { kind: newest.kind, stageId: newest.stageId, id: newest.id, at: newest.at, person: newest.person },
  };
}
async function commissionOf(rt: StudioRuntime, address: StudioAddress): Promise<{ readonly at: string; readonly person: StudioPerson; readonly digest: string } | null> {
  const raw = await rt.db.get<unknown>(studioCommissionPath(address));
  const commission = parseStudioCommissionRecord(raw, address);
  if (commission === null) return null;
  return { at: commission.createdAt, person: commission.createdBy, digest: studioDigest(raw) };
}
async function assertEnvironment(tx: StateTransaction, address: StudioAddress, env: PreparedEnvironment): Promise<void> {
  const [source, heads] = await Promise.all([
    readStageSourceFence(tx, address, env.source.source.series?.id ?? null),
    Promise.all([...env.heads.keys()].map((id) => readStageCallsHead(tx, address, id))),
  ]);
  if (studioDigest(source) !== studioDigest(env.source.source) || studioDigest(heads) !== studioDigest([...env.heads.values()])) throw new StateConflict("view_changed");
}
/** The launch and claim gates ask whether a prepared environment still matches the store. They take the verdict, not a throw. */
async function gateEnvironmentCurrent(tx: StateTransaction, address: StudioAddress, env: PreparedEnvironment): Promise<boolean> {
  const [source, heads] = await Promise.all([
    readStageSourceFence(tx, address, env.source.source.series?.id ?? null),
    Promise.all([...env.heads.keys()].map((id) => readStageCallsHead(tx, address, id))),
  ]);
  return studioDigest(source) === studioDigest(env.source.source) && studioDigest(heads) === studioDigest([...env.heads.values()]);
}
/** A non-gate read is claimable only once every input it requires is accepted on the environment it was prepared against. */
async function readInputsAccepted(env: PreparedEnvironment, stageId: CreativeStation): Promise<boolean> {
  if (stageId === "bridges" && studioTransitionsRole(env.state) === "not_applicable") return false;
  const stage = env.stages.get(stageId);
  if (stage === undefined) return false;
  const view = await env.source.productionView();
  return studioStageInputsFor(stageId, studioAgentRequiredInputs(stage), view.state).every((id) => {
    const input = env.stages.get(id);
    const binding = env.bindings.get(id);
    return input !== undefined && binding !== undefined && studioAgentInputAccepted(input, binding, env.calls.get(id) ?? [], view);
  });
}

/** The state a work send must recheck in its admission transaction. */
export interface StudioAgentInputFence {
  readonly productionId: string;
  readonly workId: string;
  readonly source: StudioStageSourceFence;
  readonly heads: readonly { readonly stageId: CreativeStation; readonly digest: string }[];
  readonly commissionDigest: string | null;
  readonly notesHeadDigest: string;
  readonly notesStage: CreativeStation;
  readonly candidate: { readonly stageId: CreativeStation; readonly id: string; readonly headDigest: string; readonly recordDigest: string } | null;
  readonly reviewMedia?: readonly { readonly ref: StudioReviewRenditionRef; readonly snapshotDigest: string }[];
  readonly consent?: StudioAgentConsentFence;
  readonly provenance: readonly { readonly path: string; readonly digest: string }[];
}
export async function prepareAgentWorkFence(rt: StudioRuntime, address: StudioAddress, id: string): Promise<StudioAgentInputFence> {
  await assertStudioWorkActive(rt.db, address);
  const work = await readAgentWork(rt.db, address, id);
  if (work === null || work.state !== "running" || work.lease === null) throw new StateConflict("work is not claimed");
  await assertStudioWorkActive(rt.db, address, work.lease.workEpoch ?? null);
  const [env, commission] = await Promise.all([prepareEnvironment(rt, address), commissionOf(rt, address)]);
  const consent: StudioAgentConsentFence = { snapshot: await captureStudioAudioConsent(rt.db, address), scope: { refs: [], digests: [] } };
  if (work.kind === "make" && inputDigest(work.stageId, env, commission, address.productionId)?.digest !== work.inputBindingDigest) throw new StateConflict("binding_moved");
  for (const base of work.bases) {
    const current = env.source.snapshots.find((item) => item.artifactId === base.artifactId);
    if (!current || current.revision !== base.revision || current.digest !== base.digest) throw new StateConflict("binding_moved");
  }
  const notesStage = work.notesStageId ?? work.startedBy.stageId;
  const notesHead = await rt.db.get(studioStageNotesHeadPath(address, notesStage));
  const candidateId = work.from?.candidateId ?? (work.subject?.kind === "candidate" ? work.subject.candidateId : null);
  let candidate: StudioAgentInputFence["candidate"] = null;
  if (candidateId !== null) {
    const [head, record] = await Promise.all([rt.db.get<{ readonly candidateId: string | null }>(agentCandidateHeadPath(address, work.stageId)), rt.db.get<{ readonly candidateId: string; readonly state: string }>(agentCandidatePath(address, candidateId))]);
    if (head?.candidateId !== candidateId || record?.candidateId !== candidateId || (work.kind === "read" && record.state !== "current")) throw new StateConflict("binding_moved");
    candidate = { stageId: work.stageId, id: candidateId, headDigest: studioDigest(head), recordDigest: studioDigest(record) };
  }
  const provenance = new Map<string, string>();
  if (work.kind === "read" && work.subject?.kind === "gate") {
    const view = await env.source.productionView();
    const gate = currentAgentGate(await rt.db.get<Action>(hostedActionPath(address.accountId, work.subject.actionId)), work.subject.actionId, address, view);
    const stage = env.stages.get(work.stageId);
    if (gate === null || stage === undefined) throw new StateConflict("binding_moved");
    const rows = await gateSourceRows(rt, address, env, view, { gate: gate.payload.gate, unit: gate.unit }, stage);
    const makers = await agentRowsMakers(rt.db, address.accountId, rows);
    if (makers.unknown !== null || makers.roles.has(work.role)) throw new StateConflict("binding_moved");
    mergeProvenance(provenance, makers.fences);
  }
  return { productionId: address.productionId, workId: id, source: env.source.source, heads: [...env.heads].map(([stageId, head]) => ({ stageId, digest: studioDigest(head) })), commissionDigest: commission?.digest ?? null, notesHeadDigest: studioDigest(notesHead), notesStage, candidate, consent, provenance: [...provenance].map(([path, digest]) => ({ path, digest })) };
}

function matchesReviewRendition(ref: StudioReviewRenditionRef, current: StudioReviewMediaRead | null, items: StudioReviewItems | null = null): boolean {
  if (!current || current.record.id !== ref.reviewMediaId || current.state.state !== "finished" || !current.state.outputs) return false;
  const file = studioReviewRenditionFile(current.state.outputs, ref.rendition, items);
  return file !== null && file.digest === ref.digest && file.bytes === ref.bytes && file.mediaType === ref.mediaType;
}

/** Bind each exact served rendition to its current indexed, finished review copy. */
export async function fenceAgentReviewMedia(rt: StudioRuntime, address: StudioAddress, fence: StudioAgentInputFence, parts: readonly StudioAgentContextPart[], evidence: readonly StudioReviewRenditionRef[] = [], items: ReadonlyMap<string, StudioReviewItems> = new Map(), consent?: StudioAgentConsentFence): Promise<StudioAgentInputFence> {
  const snapshots: { ref: StudioReviewRenditionRef; snapshotDigest: string }[] = [];
  if (fence.consent?.snapshot.medium === "audio" && consent === undefined) throw new StateConflict("binding_moved");
  const refs = [...parts.flatMap((part) => part.kind !== "text" && "rendition" in part ? [part.rendition] : []), ...evidence];
  for (const ref of refs) {
    const current = await studioReviewMediaFor(rt.db, address, ref.stageId, ref.version);
    const selection = ref.rendition;
    if (!matchesReviewRendition(ref, current, selection.role === "item" || selection.role === "item-strip" ? items.get(selection.index) ?? null : null)) throw new StateConflict("binding_moved");
    const snapshotDigest = studioDigest(current);
    if (snapshots.some((item) => item.ref.stageId === ref.stageId && item.ref.version === ref.version && item.snapshotDigest !== snapshotDigest)) throw new StateConflict("binding_moved");
    snapshots.push({ ref, snapshotDigest });
  }
  return { ...fence, reviewMedia: snapshots, ...(consent === undefined ? {} : { consent }) };
}
/** A send's reservation and dispatch authorization must call this before their writes. */
export async function assertAgentWorkFenceInTransaction(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, fence: StudioAgentInputFence, lease: AgentWorkLease, runner?: AgentRunnerLease): Promise<void> {
  await assertStudioWorkActive(tx, address, lease.workEpoch ?? null);
  if (runner !== undefined && (runner.workEpoch ?? null) !== (lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
  if (fence.consent !== undefined) await assertStudioConsentFence(tx, address, new Date(nowOf(rt)).toISOString(), fence.consent.snapshot.medium === "audio"
    ? { medium: "audio", snapshot: fence.consent.snapshot, lineage: fence.consent.scope } : { medium: "picture" });
  if (fence.productionId !== address.productionId) throw new StateConflict("binding_moved");
  const [work, index, source, heads, notes, commission, candidateHead, candidateRecord, provenance, reviewMedia] = await Promise.all([
    readAgentWork(tx, address, fence.workId), readAgentWorkIndex(tx, address),
    readStageSourceFence(tx, address, fence.source.series?.id ?? null),
    Promise.all(fence.heads.map((item) => readStageCallsHead(tx, address, item.stageId))),
    tx.get(studioStageNotesHeadPath(address, fence.notesStage)),
    tx.get(`${hostedProductionPath(address.accountId, address.productionId)}/commission/current`),
    fence.candidate === null ? null : tx.get(agentCandidateHeadPath(address, fence.candidate.stageId)),
    fence.candidate === null ? null : tx.get(agentCandidatePath(address, fence.candidate.id)),
    Promise.all(fence.provenance.map((item) => tx.get(item.path))),
    Promise.all((fence.reviewMedia ?? []).map((item) => studioReviewMediaFrom(tx, address, item.ref.stageId, item.ref.version))),
    activeProduction(tx, address),
  ]);
  if (work === null) throw new StateConflict("work not found");
  const now = nowOf(rt);
  assertLease(work, lease, now, rt.maxClockSkewMs);
  if (work.executor !== null && !await hasStudioEditorialMakeConfirmation(tx, address, work, work.executor)) throw new StudioEditorialBudgetUnconfirmed();
  if (work.executor === "studio") assertRunner(index, runner, now, rt.maxClockSkewMs);
  if (studioDigest(source) !== studioDigest(fence.source) || heads.some((head, i) => studioDigest(head) !== fence.heads[i]!.digest) || studioDigest(notes) !== fence.notesHeadDigest || (commission === null ? null : studioDigest(commission)) !== fence.commissionDigest || (fence.candidate !== null && (studioDigest(candidateHead) !== fence.candidate.headDigest || studioDigest(candidateRecord) !== fence.candidate.recordDigest))) throw new StateConflict("binding_moved");
  if (provenance.some((value, index) => studioDigest(value) !== fence.provenance[index]!.digest)) throw new StateConflict("binding_moved");
  if (reviewMedia.some((current, index) => {
    const item = fence.reviewMedia![index]!;
    return !current || studioDigest(current) !== item.snapshotDigest;
  })) throw new StateConflict("binding_moved");
}
function checkedTask(taskFor: StudioAgentTaskLookup, id: CreativeStation, medium: StudioMedium = "picture"): StudioAgentTask | null {
  const value = taskFor(id);
  if (value === null) return null;
  const parsed = studioAgentTaskSchema.safeParse(value);
  if (!parsed.success || parsed.data.stage !== id) throw new StateValueIntegrityError("invalid stage agent task");
  return studioAgentTaskForMedium(parsed.data, medium);
}

function selectGateReader(
  state: StudioBindingState, scope: StudioStageScope, stages: Iterable<StudioStageDefinition>, notApplicable: ReadonlySet<CreativeStation>,
  gate: StudioGateActionPayload["gate"], unitKind: StudioUnitRef["kind"], taskFor: StudioAgentTaskLookup,
): { readonly stage: StudioStageDefinition; readonly role: StudioAgentWorkRecord["role"] } | null {
  let selected: { readonly stage: StudioStageDefinition; readonly role: StudioAgentWorkRecord["role"] } | null = null;
  for (const stage of stages) {
    if (notApplicable.has(stage.id) || studioAgentGateNodes(state, scope.medium, stage, gate, unitKind).length === 0) continue;
    const task = checkedTask(taskFor, stage.id, scope.medium);
    if (task === null) continue;
    const roles = new Set(task.reads.filter((read) => read.enabled && read.gate).map((read) => read.role));
    if (task.make?.enabled && task.make.returns === "read" && task.make.gate) roles.add(task.make.role);
    for (const role of roles) {
      if (selected !== null) throw new StateValueIntegrityError("agent gate matches multiple stage readers");
      selected = { stage, role };
    }
  }
  return selected;
}

/** Select a prospective gate's reader using the same rules as the producer. */
export function selectStudioAgentGateReader(input: {
  readonly state: StudioBindingState; readonly scope: StudioStageScope; readonly gate: StudioGateActionPayload["gate"];
  readonly unitKind: StudioUnitRef["kind"]; readonly taskFor: StudioAgentTaskLookup;
}): { readonly stageId: CreativeStation; readonly role: StudioAgentWorkRecord["role"] } | null {
  const registry = loadStudioStageRegistry();
  const definitions = registry.inPhaseOrder.map((stage) => effectiveStageDefinition(registry, stage.id, input.scope));
  const selected = selectGateReader(input.state, input.scope, definitions.map((item) => item.definition),
    new Set(definitions.filter((item) => item.notApplicable !== null).map((item) => item.definition.id)), input.gate, input.unitKind, input.taskFor);
  return selected === null ? null : { stageId: selected.stage.id, role: selected.role };
}
export function workTaskEnabled(taskFor: StudioAgentTaskLookup, work: StudioAgentWorkRecord, medium: StudioMedium = "picture"): boolean {
  const stageId = work.kind === "revise" ? work.notesStageId ?? work.stageId : work.stageId;
  const task = checkedTask(taskFor, stageId, medium);
  if (work.kind === "read") {
    const gate = work.subject?.kind === "gate";
    return task?.reads.some((read) => read.role === work.role && read.enabled && (!gate || read.gate)) === true
      || (gate && task?.make?.enabled === true && task.make.returns === "read" && task.make.gate && task.make.role === work.role);
  }
  if (work.kind === "make") return task?.make?.enabled === true && task.make.role === work.role && !(task.make.returns === "read" && task.make.gate);
  return task?.revise?.enabled === true && task.revise.role === work.role && (task.revise.at ?? stageId) === work.stageId;
}
function mergeProvenance(target: Map<string, string>, source: ReadonlyMap<string, string>): void {
  for (const [path, digest] of source) {
    const previous = target.get(path);
    if (previous !== undefined && previous !== digest) throw new StateConflict("view_changed");
    target.set(path, digest);
  }
}

async function currentRevisionMakers(reader: StudioReader, address: StudioAddress, work: StudioAgentWorkRecord): Promise<
  { readonly current: false; readonly makers: null } | { readonly current: true; readonly makers: StudioAgentMakers }
> {
  if (work.subject?.kind !== "revision") return { current: false, makers: null };
  const subject = work.subject;
  const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, subject.artifactId));
  if (pointer === null) return { current: false, makers: null };
  if (!validateStudioPointer(pointer).valid || pointer.artifactId !== subject.artifactId) throw new StateValueIntegrityError("invalid read pointer");
  if (pointer.revision !== subject.revision || pointer.digest !== subject.digest) return { current: false, makers: null };
  const makers = await agentRowMakers(reader, address.accountId, { layer: { kind: "production", productionId: address.productionId }, artifactId: subject.artifactId, revision: subject.revision, digest: subject.digest });
  return { current: true, makers };
}

/**
 * Retire revision reads whose source has a proven newer revision. Running
 * connected reads must also be expired and have no possible Studio liability.
 */
export async function retireObsoleteStudioRevisionReads(
  rt: StudioRuntime, address: StudioAddress, taskFor: StudioAgentTaskLookup,
  options: { readonly expectedEpoch?: string | null; readonly after?: string } = {},
): Promise<{ readonly retired: number; readonly nextCursor: string | null }> {
  if (options.after !== undefined && !studioAgentWorkIdSchema.safeParse(options.after).success) throw new StateValueIntegrityError("invalid agent work cleanup cursor");
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, options.expectedEpoch);
    const [production, index, open] = await Promise.all([
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
      readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId),
    ]);
    if (!production || !isStudioState(production.state) || production.status === "cancelled" || production.status === "completed") {
      return { retired: 0, nextCursor: null };
    }
    const now = nowOf(rt);
    const medium = (await readStudioCommission(tx, address))?.medium ?? "picture";
    const remaining = index.open.filter((entry) => options.after === undefined || entry.workId > options.after)
      .sort((a, b) => a.workId.localeCompare(b.workId));
    const entries = remaining.slice(0, 16);
    const changed: StudioAgentWorkRecord[] = [];
    const removed = new Set<string>();
    let scanned = 0;
    for (const entry of entries) {
      scanned++;
      if (entry.state !== "queued" && entry.state !== "running") continue;
      const work = await readAgentWork(tx, address, entry.workId);
      if (!work || work.stageId !== entry.stageId || work.kind !== entry.kind || work.state !== entry.state || work.executor !== entry.executor
        || !open.items.some((item) => item.productionId === address.productionId && item.workId === entry.workId)) {
        throw new StateValueIntegrityError("agent work indexes disagree");
      }
      if (work.kind !== "read" || work.subject?.kind !== "revision" || !workTaskEnabled(taskFor, work, medium)) continue;
      if (work.state === "queued") {
        if (work.lease !== null) continue;
      } else {
        // Keep the boundary itself, then check ordinal zero in the same
        // transaction. Studio creates that action before any provider operation.
        if (work.executor !== "assistant" || work.lease === null || !work.lease.owner.startsWith("assistant:")
          || work.lease.owner.length === "assistant:".length || work.lease.expiresAtMs + rt.maxClockSkewMs >= now
          || work.operationIds.length !== 0 || work.hold !== null || work.resultId !== null
          || await tx.get(hostedActionPath(address.accountId, studioAgentWorkActionId(address, work, 0))) !== null) continue;
      }
      const subject = work.subject;
      const base = work.bases[0];
      if (work.bases.length !== 1 || !base || base.artifactId !== subject.artifactId || base.revision !== subject.revision || base.digest !== subject.digest
        || work.inputBindingDigest !== studioDigest({ subject, role: work.role })) continue;
      const pointer = validateStudioPointer(await tx.get<unknown>(studioArtifactPointerPath(address.accountId, address.productionId, subject.artifactId)));
      if (!pointer.valid || pointer.value.artifactId !== subject.artifactId || pointer.value.revision <= subject.revision) continue;
      const [source, latest] = await Promise.all([
        tx.get<unknown>(studioArtifactRevisionPath(address.accountId, address.productionId, subject.artifactId, subject.revision)),
        tx.get<unknown>(studioArtifactRevisionPath(address.accountId, address.productionId, subject.artifactId, pointer.value.revision)),
      ]);
      const sourceRevision = validateStudioRevision(source), latestRevision = validateStudioRevision(latest);
      if (!sourceRevision.valid || !latestRevision.valid
        || sourceRevision.value.artifactId !== subject.artifactId || sourceRevision.value.revision !== subject.revision || sourceRevision.value.digest !== subject.digest
        || latestRevision.value.artifactId !== subject.artifactId || latestRevision.value.revision !== pointer.value.revision || latestRevision.value.digest !== pointer.value.digest
        || sourceRevision.value.type !== pointer.value.type || latestRevision.value.type !== pointer.value.type) continue;
      // Provenance resolution can follow copied revisions. Cap those reads and
      // leave an overly deep or incomplete chain untouched rather than guessing.
      const exhausted = Symbol("provenance read limit");
      let reads = 0;
      const provenance: StudioReader = {
        async get<T>(path: string): Promise<T | null> {
          if (++reads > 32) throw exhausted;
          return tx.get<T>(path);
        },
      };
      try {
        const layer = { kind: "production" as const, productionId: address.productionId };
        const oldMakers = await agentRowMakers(provenance, address.accountId, { layer, artifactId: subject.artifactId, revision: subject.revision, digest: subject.digest });
        const newMakers = await agentRowMakers(provenance, address.accountId, { layer, artifactId: subject.artifactId, revision: pointer.value.revision, digest: pointer.value.digest });
        if (oldMakers.unknown !== null || newMakers.unknown !== null) continue;
      } catch (error) {
        if (error === exhausted || error instanceof StateValueIntegrityError) continue;
        throw error;
      }
      const stopped = checkedWork({ ...work, state: "superseded", lease: null, hold: null, updatedAt: new Date(now).toISOString() });
      const nextRemoved = new Set([...removed, work.workId]);
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => !nextRemoved.has(item.workId)) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || !nextRemoved.has(item.workId)) });
      try { assertStateMutationBudget([nextIndex, nextOpen, ...changed, stopped]); }
      catch (error) {
        if (changed.length > 0 && error instanceof StateValueIntegrityError && error.message.startsWith("state mutation exceeds")) { scanned--; break; }
        throw error;
      }
      removed.add(work.workId);
      changed.push(stopped);
    }
    if (changed.length > 0) {
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => !removed.has(item.workId)) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || !removed.has(item.workId)) });
      for (const work of changed) tx.set(agentWorkPath(address, work.workId), work);
      tx.set(agentWorkIndexPath(address), nextIndex);
      tx.set(agentWorkOpenPath(address.accountId), nextOpen);
    }
    return { retired: changed.length, nextCursor: scanned < remaining.length ? entries[scanned - 1]!.workId : null };
  });
}

async function gateSourceRows(
  rt: StudioRuntime, address: StudioAddress, env: PreparedEnvironment, view: StudioProductionView,
  selection: { readonly gate: StudioGateActionPayload["gate"]; readonly unit: StudioUnitRef }, stage: StudioStageDefinition,
  compiledPlanWillChange = false,
): Promise<readonly StudioMakerRow[]> {
  const nodes = studioAgentGateNodes(view.state, env.scope.medium, stage, selection.gate, selection.unit.kind);
  if (nodes.length === 0) throw new StateValueIntegrityError("gate action has no registered read for this stage");
  const rows: StudioMakerRow[] = [];
  for (const node of nodes) for (const input of studioBoundInputs(view.state, node)) {
    if (compiledPlanWillChange && selection.gate === "plan" && selection.unit.kind === "intent" && input.selector === "production-plan") continue;
    const selector = parseStudioSelector(input.selector);
    if (!selector.series && !Object.hasOwn(STUDIO_DEPENDENCY_GRAPH().artifactTypes, selector.type)) continue;
    const resolved = resolveStudioSelector(view.state, input.selector, selector.series ? {} : selection.unit.params);
    if ("unavailable" in resolved) throw new StateValueIntegrityError(`gate maker input is unavailable: ${resolved.unavailable}`);
    if (selector.series) {
      const series = view.state.series;
      const seriesId = view.state.layers === undefined ? env.source.source.series?.id ?? null : view.state.layers.placement.seriesId;
      if (!series || series.seriesId !== seriesId || (view.state.layers !== undefined &&
        !view.state.layers.placement.chain.some((project) => project.projectId === series.seriesId && project.kind === "series"))) {
        throw new StateValueIntegrityError("gate maker series is outside the production binding");
      }
      for (const entry of resolved.entries) {
        const artifact = series.artifacts.get(entry.id);
        if (!artifact || artifact.artifactId !== entry.id || artifact.digest !== entry.digest || artifact.content === null || studioDigest(artifact.content) !== artifact.digest) {
          throw new StateValueIntegrityError("gate maker series source is unavailable");
        }
        rows.push({ layer: { kind: "project", projectId: series.seriesId }, artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest });
      }
      continue;
    }
    for (const entry of resolved.entries) {
      const bound = studioEntrySnapshot(view.state, entry);
      const artifact = bound === undefined ? undefined : env.source.snapshots.find((item) => item.artifactId === bound.artifactId && item.revision === bound.revision && item.digest === bound.digest);
      if (!artifact) throw new StateValueIntegrityError("gate maker artifact has no bound source");
      const sources = await effectiveSources(rt, address, env.source, artifact);
      if (sources.length > 0) rows.push(...sources);
      else rows.push({ layer: { kind: "production", productionId: address.productionId }, artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest });
    }
  }
  return rows;
}

function matches(id: string, pattern: string): boolean {
  const actual = id.split("/"); const wanted = pattern.split("/");
  return actual.length === wanted.length && wanted.every((part, index) => part === "*" || part === actual[index]);
}
function readNeedsReviewCopy(stage: StudioStageDefinition, read: StudioAgentTask["reads"][number], medium: StudioMedium): boolean {
  return read.medium === "video" || read.medium === "audio"
    || (read.medium === "image" && studioStageModuleFor(stage.id, medium).reviewSourceDeferred === true);
}
async function requiredInstrumentsPassed(env: PreparedEnvironment, stageId: CreativeStation): Promise<boolean> {
  const view = await env.source.productionView();
  const registry = loadStudioStageRegistry();
  const nodes = studioEvidenceNodes(view.state, env.scope.medium).filter((node) => studioEvidenceStation(registry, node.station, env.scope) === stageId && node.authority === "instrument"
    && (node.requiredFor === undefined || (env.scope.form !== null && node.requiredFor.includes(env.scope.form)))
    && view.state.policy.gates.some((gate) => gate.gate === node.gate && gate.unitKind === node.unitKind && gate.authorities.includes("instrument")));
  if (nodes.length === 0) return true;
  if (view.run === null || view.evaluation === null) return false;
  return nodes.every((node) => {
    const pattern = node.unit.split(/(\{[^}]+\})/).map((part) => /^\{[^}]+\}$/.test(part) ? "[^/]+" : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
    const units = view.evaluation!.units.filter((unit) => unit.unit.kind === node.unitKind && new RegExp(`^${pattern}$`).test(unit.unit.id));
    return units.length > 0 && units.every((unit) => {
      // Instrument evidence is scoped to its cost group, not the combined gate binding.
      const cost = studioInstrumentCost({ node, state: view.state, unit: unit.unit, release: view.state.release, registry: STUDIO_INSTRUMENTS() });
      const groups = unit.instrumentBindings[node.gate];
      return view.run!.evidence.some((evidence) => {
        if (evidence.unitId !== unit.unit.id || evidence.gate !== node.gate || evidence.authority !== "instrument"
          || evidence.result !== "pass" || !evidence.instrumentAvailable || (evidence.cost ?? "free") !== cost) return false;
        const live = evidence.cost !== undefined ? groups?.[evidence.cost]
          : groups?.judged !== undefined ? undefined
            : [unit.bindings[node.gate], unit.authorityBindings[node.gate]?.instrument].find((binding) => binding !== undefined && studioDigest(binding) === studioDigest(evidence.binding));
        return live !== undefined && studioDigest(evidence.binding) === studioDigest(live);
      });
    });
  });
}
type NewWork = Pick<StudioAgentWorkRecord, "stageId" | "role" | "kind" | "startedBy" | "bases" | "from" | "subject" | "noteIds" | "notesStageId" | "inputBindingDigest" | "attempt"> & { readonly budgetId?: string };

interface AgentReadSubject {
  /** The budget of the action that made the revision this subject is, when it was generated. */
  readonly budgetId?: string;
  readonly subject: Extract<NonNullable<StudioAgentWorkRecord["subject"]>, { readonly kind: "candidate" | "revision" }>;
  readonly startedBy: StudioAgentWorkRecord["startedBy"];
  readonly bases: StudioAgentWorkRecord["bases"];
  readonly makers: StudioAgentMakers;
}

/** Bind a read of accepted editorial material to the particular acceptance that paid for it. */
async function acceptedEditorialReadOrigin(
  rt: StudioRuntime, address: StudioAddress, env: PreparedEnvironment, stageId: CreativeStation,
  item: StudioAgentWorkRecord["bases"][number], watched: Map<string, string>,
): Promise<StudioAgentWorkRecord["startedBy"] | null> {
  const sources: readonly CreativeStation[] = stageId === "cut" || stageId === "sound-edit" || stageId === "cut-review"
    ? ["cut", "sound-edit"] : stageId === "picture" || stageId === "mix" || stageId === "titles-captions" ? [stageId] : [];
  if (sources.length === 0) return null;
  const primary = env.bindings.get(stageId)?.artifacts.find((ref) => ref.artifactId === env.stages.get(stageId)?.artifacts.primary);
  const derived = primary?.artifactId === "edit-decision" ? await readStudioArtifact(rt.db, { ...address, artifactId: primary.artifactId, revision: primary.revision }) : null;
  const roots: StudioAgentWorkRecord["startedBy"][] = [];
  for (const source of sources) {
    const acceptance = env.inputs.get(source);
    if (!acceptance || acceptance.kind !== "stage_call") continue;
    const candidate = (await readStageAgentState(rt.db, address, source)).candidate;
    if (!candidate || candidate.state !== "accepted") continue;
    const expectedId = `call_${studioDigest({ stageId: source, candidateId: candidate.candidateId }).slice(7, 39)}`;
    if (acceptance.id !== expectedId) continue;
    const refs = candidate.documents.map((doc) => ({ artifactId: doc.artifactId, revision: (doc.base?.revision ?? 0) + 1, digest: doc.content.digest }));
    const matchesRef = (a: { artifactId: string; revision: number; digest: string }, b: { artifactId: string; revision: number; digest: string }) =>
      a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest;
    const subjectMatches = refs.some((ref) => matchesRef(ref, item));
    const derivedMatches = derived !== null && primary !== undefined && derived.pointer.digest === primary.digest
      && refs.every((ref) => derived.revision.inputs?.some((input) => matchesRef(ref, input)))
      && (matchesRef(primary, item) || subjectMatches);
    if (!subjectMatches && !derivedMatches) continue;
    if (derived !== null && !derivedMatches) continue;
    const candidatePath = agentCandidatePath(address, candidate.candidateId);
    const headPath = agentCandidateHeadPath(address, source);
    watched.set(candidatePath, studioDigest(await rt.db.get(candidatePath)));
    watched.set(headPath, studioDigest(await rt.db.get(headPath)));
    roots.push({ kind: "stage_call", stageId: source, id: acceptance.id, at: acceptance.at, person: acceptance.person });
  }
  return roots.sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id))[0] ?? null;
}


/** One subject resolver serves both media-ready admission and ordinary read proposals. */
async function collectAgentReadSubjects(
  rt: StudioRuntime,
  address: StudioAddress,
  env: PreparedEnvironment,
  stage: StudioStageDefinition,
  selection: StudioAgentTask["reads"][number]["subjects"],
  state: StudioStageAgentState,
  commission: Awaited<ReturnType<typeof commissionOf>>,
  watchedProvenance: Map<string, string>,
): Promise<readonly AgentReadSubject[]> {
  if (state.candidate?.state === "current") {
    const source = await readAgentWork(rt.db, address, state.candidate.workId);
    if (!source || source.state !== "done" || source.kind === "read" || source.startedBy.person.kind !== "person"
      || source.resultId !== state.candidate.candidateId || source.role !== state.candidate.role) return [];
    // The review of a candidate draws on what the maker drew on: a retry's origin is Make again, which names no call.
    const budgetId = await studioActionBudgetId(rt.db, address, { studioWorkId: source.workId });
    return [{ subject: { kind: "candidate", candidateId: state.candidate.candidateId }, startedBy: source.startedBy, bases: source.bases, makers: { roles: new Set([state.candidate.role]), unknown: null, fences: new Map() }, ...(budgetId === null ? {} : { budgetId }) }];
  }
  if (!await requiredInstrumentsPassed(env, stage.id)) return [];
  let refs: StudioAgentWorkRecord["bases"] = env.bindings.get(stage.id)?.artifacts ?? [];
  if (selection !== undefined) {
    if (stage.artifacts.primary === null) return [];
    const primary = refs.find((item) => item.artifactId === stage.artifacts.primary);
    if (!primary) return [];
    if (selection === "primary") {
      refs = [primary];
    } else {
      const patterns = studioAgentItemPatterns(stage);
      if (patterns.length === 0) return [];
      const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: primary.artifactId, revision: primary.revision });
      if (!artifact || artifact.pointer.revision !== primary.revision || artifact.pointer.digest !== primary.digest) return [];
      refs = (artifact.revision.inputs ?? []).filter((item) => patterns.some((pattern) => matches(item.artifactId, pattern)));
    }
  }
  const subjects: AgentReadSubject[] = [];
  for (const item of refs) {
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: item.artifactId, revision: item.revision });
    if (!artifact || artifact.pointer.revision !== item.revision || artifact.pointer.digest !== item.digest) continue;
    if (selection === undefined && artifact.revision.author.kind !== "person" &&
      !(stage.maker.kind === "generation" && stage.artifacts.primary === null)) continue;
    const ownAcceptance = isStudioEditorialStage(stage.id) ? env.inputs.get(stage.id) : undefined;
    const inherited = ownAcceptance === undefined ? null : {
      kind: ownAcceptance.kind, stageId: ownAcceptance.stageId, id: ownAcceptance.id, at: ownAcceptance.at, person: ownAcceptance.person,
    };
    const editorialOrigin = await acceptedEditorialReadOrigin(rt, address, env, stage.id, item, watchedProvenance)
      ?? inherited ?? (isStudioEditorialStage(stage.id) ? inputDigest(stage.id, env, commission, address.productionId)?.startedBy ?? null : null);
    const startedBy: StudioAgentWorkRecord["startedBy"] | null = editorialOrigin ?? (artifact.revision.author.kind === "person"
      ? { kind: "version", stageId: stage.id, id: `${item.artifactId}/${item.revision}`, at: artifact.revision.createdAt, person: artifact.revision.author }
      : inputDigest(stage.id, env, commission, address.productionId)?.startedBy ?? null);
    if (startedBy === null) continue;
    // A generated study's review shares the action that made it; accepted editorial work shares its acceptance instead.
    const budgetId = editorialOrigin !== null || artifact.revision.author.kind === "person" || artifact.revision.operationId === undefined ? null
      : await studioOperationBudgetId(rt.db, address, artifact.revision.operationId) ?? STUDIO_UNPRICED_BUDGET;
    const makers = await agentRowMakers(rt.db, address.accountId, { layer: { kind: "production", productionId: address.productionId }, artifactId: item.artifactId, revision: item.revision, digest: item.digest });
    mergeProvenance(watchedProvenance, makers.fences);
    subjects.push({ subject: { kind: "revision", artifactId: item.artifactId, revision: item.revision, digest: item.digest }, startedBy, bases: [item], makers, ...(budgetId === null ? {} : { budgetId }) });
  }
  return subjects;
}

export interface StudioAgentWorkPorts {
  readonly reviewSource?: StudioAgentReviewSourcePort;
  /** Read-only metadata for Resume projection; execution keeps its guarded media store. */
  readonly readMediaMetadata?: (address: StudioAddress, digest: string) => Promise<StudioStoredMedia | null>;
}

export type StudioAgentAct = Exclude<StudioAct, { readonly kind: "proposal_accepted" | "plan_assessed" | "action_finished" | "retry" }>;
export type StudioAgentMediaDisposition = "none" | "unverified" | "confirmed";

export interface StudioAgentAdvanceResult {
  readonly workIds: readonly string[];
  readonly dispatch: boolean;
  readonly capacity?: { readonly openWork: number };
  readonly incomplete?: "batch" | "capacity" | "review";
  readonly durablyQueued?: true;
  readonly existingPinned?: true;
  readonly mediaDisposition?: StudioAgentMediaDisposition;
}

async function assertAgentReplayScope(tx: StateTransaction, address: StudioAddress, act: StudioAgentAct, epoch: string | null, scope?: StudioReplayScope): Promise<void> {
  if (scope === undefined) return;
  if (scope.source.kind === "journal" && scope.source.key !== studioDigest(act)) throw new StateConflict("reviewed journal act changed");
  // after-act imports this module; defer the shared guard to break initialization cycles.
  const { assertStudioReplayScope } = await import("./after-act.ts");
  await assertStudioReplayScope(tx, address, epoch, scope);
}

function reviewedAgentWork(scope: StudioReplayScope | undefined, workId: string, inputBindingDigest: string, executor: "assistant" | "studio" | null): boolean {
  return scope === undefined || scope.release.agentWork.some((item) =>
    item.workId === workId && item.inputBindingDigest === inputBindingDigest && item.executor === executor);
}


function agentWorkMayRequeue(work: StudioAgentWorkRecord, epoch: string | null, release: StudioReviewedResumeAct | null): boolean {
  const scope = studioReleaseScope(work, epoch);
  if (epoch === null) return true;
  if (release === null) return false;
  const reviewed = release.agentWork.find((item) => item.workId === work.workId);
  if (reviewed !== undefined && reviewed.inputBindingDigest !== work.inputBindingDigest) return false;
  return scope === null || reviewed !== undefined;
}

/** Requeueing held work after a release requires its exact reviewed binding and executor. */
function heldReadMayRequeue(work: StudioAgentWorkRecord, epoch: string | null, release: StudioReviewedResumeAct | null, executor: "assistant" | "studio" | null): boolean {
  if (epoch === null) return true;
  return executor !== null && release !== null && release.agentWork.some((item) =>
    item.workId === work.workId && item.inputBindingDigest === work.inputBindingDigest && item.executor === executor);
}

function mergeMediaDisposition(a: StudioAgentMediaDisposition, b: StudioAgentMediaDisposition): StudioAgentMediaDisposition {
  return a === "unverified" || b === "unverified" ? "unverified" : a === "confirmed" || b === "confirmed" ? "confirmed" : "none";
}

export interface StudioAgentContinuationEffect {
  readonly workId: string | null;
  readonly inputBindingDigest: string | null;
  readonly actionId: string | null;
  readonly state: "ready" | "waiting" | "blocked" | "orphan";
  readonly executor: "studio" | "assistant" | null;
  readonly operationClass: "model-review" | "agent-authoring" | null;
  readonly stationId: CreativeStation | null;
  /** A person-rooted read proposed only by the Resume preview. */
  readonly approval?: { readonly stageId: CreativeStation; readonly role: StudioAgentWorkRecord["role"] };
  readonly evidence: unknown;
}

export interface StudioAgentContinuationPreview {
  readonly effects: readonly StudioAgentContinuationEffect[];
  readonly gateOrigin: "valid" | "none" | "unresolved";
  readonly evidence: readonly { readonly path: string; readonly digest: string }[];
  revalidate(reader: StudioReader): Promise<boolean>;
}

/** A clock boundary observed while projecting hosted agent work. */
export type StudioAgentPreviewDeadline = { readonly at: number; readonly passed: boolean };

interface AgentPreviewCollector {
  readonly effects: StudioAgentContinuationEffect[];
  readonly deadlines: StudioAgentPreviewDeadline[];
  gateOrigin: "valid" | "none" | "unresolved";
}

function previewEffect(work: Pick<NewWork, "stageId" | "kind" | "subject"> & { readonly inputBindingDigest?: string | null }, id: string | null, state: StudioAgentContinuationEffect["state"], executor: "studio" | "assistant" | null, evidence: unknown): StudioAgentContinuationEffect {
  const inputBindingDigest = digestSchema.safeParse(work.inputBindingDigest).success ? work.inputBindingDigest! : null;
  const identified = id !== null && studioAgentWorkIdSchema.safeParse(id).success && inputBindingDigest !== null;
  const resolved = (state === "ready" || state === "waiting") && !identified ? "orphan" : state;
  const releasable = resolved === "ready" || resolved === "waiting";
  return {
    workId: id, inputBindingDigest, actionId: work.subject?.kind === "gate" ? work.subject.actionId : null,
    state: resolved, executor: releasable ? executor : null,
    operationClass: releasable && executor === "studio" ? (work.kind === "read" ? "model-review" : "agent-authoring") : null,
    stationId: releasable && executor === "studio" ? work.stageId : null,
    evidence,
  };
}

/** Stage owner-approved orphan reads and missing named-gate links without writing. */
export async function prepareStudioApprovalReads(tx: StateTransaction, address: StudioAddress, input: {
  readonly reads: readonly StudioResumeApprovalRead[];
  readonly agentWork: readonly StudioResumeAgent[];
  readonly holdId: string;
  readonly at: string;
  readonly by: StudioPerson;
  readonly executor: { readonly choice: "assistant" | "studio"; readonly revision: number };
  readonly index: StudioAgentWorkIndex;
  readonly open: StudioAgentWorkOpen;
  readonly records: readonly (StudioAgentWorkRecord | null)[];
  readonly nowMs: number;
  readonly maxClockSkewMs: number;
  readonly confirmedHeadroomMicros?: number;
}): Promise<{ readonly documents: readonly unknown[]; write(): void }> {
  if (input.reads.length > STUDIO_RESUME_APPROVAL_READ_LIMIT || input.by.kind !== "person" || input.by.accountId !== address.accountId
    || !Number.isSafeInteger(input.nowMs) || input.nowMs < 0 || !Number.isSafeInteger(input.maxClockSkewMs) || input.maxClockSkewMs < 0
    || !Number.isFinite(Date.parse(input.at)) || new Date(input.at).toISOString() !== input.at
    || !Number.isFinite(new Date(input.nowMs).getTime()) || new Date(input.nowMs).toISOString() !== input.at) {
    throw new StateValueIntegrityError("invalid approval read preparation");
  }
  const [fence, index, open, choice] = await Promise.all([
    readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId),
  ]);
  if (fence.state !== "paused" || fence.epoch !== input.holdId || canonicalStateJson(index) !== canonicalStateJson(input.index)
    || canonicalStateJson(open) !== canonicalStateJson(input.open) || choice.choice !== input.executor.choice || choice.revision !== input.executor.revision) {
    throw new StateConflict("resume snapshot moved");
  }
  if (input.records.length !== index.open.length) throw new StateValueIntegrityError("agent work indexes disagree");
  const records = new Map<string, StudioAgentWorkRecord>();
  for (let i = 0; i < index.open.length; i++) {
    const entry = index.open[i]!, work = input.records[i];
    if (!work || work.workId !== entry.workId || work.productionId !== address.productionId || work.stageId !== entry.stageId
      || work.kind !== entry.kind || work.state !== entry.state || work.executor !== entry.executor) throw new StateValueIntegrityError("agent work indexes disagree");
    const accountEntry = open.items.some((item) => item.productionId === address.productionId && item.workId === work.workId);
    if (accountEntry !== (work.state === "queued" || work.state === "running")) throw new StateValueIntegrityError("agent work indexes disagree");
    records.set(work.workId, work);
  }
  if (open.items.some((item) => item.productionId === address.productionId && !records.has(item.workId))
    || new Set(input.agentWork.map((item) => item.workId)).size !== input.agentWork.length) throw new StateValueIntegrityError("agent work indexes disagree");
  const actions = new Map<string, Action>();
  const updates = new Map<string, Action>();
  const getGate = async (actionId: string): Promise<Action> => {
    const cached = actions.get(actionId);
    if (cached) return cached;
    const action = await tx.get<Action>(hostedActionPath(address.accountId, actionId));
    const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
    if (!action || action.id !== actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND || action.paid
      || payload?.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent" || payload.binding === undefined
      || typeof action.fingerprint !== "string" || action.fingerprint.length === 0 || Buffer.byteLength(action.fingerprint, "utf8") > 500) {
      throw new StateConflict("resume snapshot moved");
    }
    actions.set(actionId, action);
    return action;
  };
  const stageLink = (action: Action, workId: string, approval: boolean): void => {
    if (action.studioWorkId !== undefined && action.studioWorkId !== workId) throw new StateValueIntegrityError("gate work link changed");
    if (approval && action.studioWorkHandoff !== undefined) throw new StateValueIntegrityError("approval gate has an owner handoff");
    if (action.studioWorkHandoff !== undefined && (!validStudioWorkHandoff(action.studioWorkHandoff) || action.studioWorkHandoff.workId !== workId || action.studioWorkId !== workId)) throw new StateValueIntegrityError("gate work handoff changed");
    if (action.studioWorkId === undefined) updates.set(action.id, { ...action, studioWorkId: workId });
  };
  for (const named of input.agentWork) {
    const work = records.get(named.workId);
    if (!work || work.kind !== "read" || work.subject?.kind !== "gate") continue;
    if (work.inputBindingDigest !== named.inputBindingDigest) throw new StateValueIntegrityError("gate work binding changed");
    const actionId = work.subject.actionId;
    const linked = [...records.values()].filter((item) => item.kind === "read" && item.subject?.kind === "gate" && item.subject.actionId === actionId);
    if (linked.length !== 1) throw new StateValueIntegrityError("gate has multiple linked reads");
    const action = await getGate(work.subject.actionId);
    const payload = action.payload as unknown as StudioGateActionPayload;
    if (studioDigest({ actionId: action.id, binding: payload.binding }) !== work.inputBindingDigest) throw new StateConflict("resume snapshot moved");
    const expired = action.status === "running" && Number.isSafeInteger(action.expiresAtMs) && action.expiresAtMs !== null
      && action.expiresAtMs <= input.nowMs - input.maxClockSkewMs;
    if (action.status !== "pending" && !expired) throw new StateConflict("resume snapshot moved");
    if (action.status === "pending" && (action.owner !== null || action.claimId !== null || action.expiresAtMs !== null)) throw new StateValueIntegrityError("invalid pending gate");
    stageLink(action, work.workId, false);
  }
  const approvalBudget = input.confirmedHeadroomMicros === undefined || choice.choice !== "studio"
    || !input.reads.some((read) => isStudioEditorialStage(read.stageId)) ? null
    : newStudioCallBudget(address, studioCallBudgetId("decision", `resume_${input.holdId}`), input.confirmedHeadroomMicros);
  if (approvalBudget !== null && await tx.get(approvalBudget.path) !== null) throw new StateConflict("resume snapshot moved");
  const works: StudioAgentWorkRecord[] = [];
  const approvalActions = new Set<string>();
  let previousId = "";
  for (const read of input.reads) {
    if (read.workId <= previousId || approvalActions.has(read.actionId) || read.executor !== choice.choice
      || !input.agentWork.some((item) => item.workId === read.workId && item.inputBindingDigest === read.inputBindingDigest && item.executor === read.executor)) {
      throw new StateValueIntegrityError("invalid approval read manifest");
    }
    previousId = read.workId;
    approvalActions.add(read.actionId);
    const parsed = studioAgentWorkRecordSchema.safeParse({
      schemaVersion: 1, format: STUDIO_AGENT_WORK_FORMAT, workId: read.workId, productionId: address.productionId,
      stageId: read.stageId, role: read.role, kind: "read", executor: null,
      startedBy: { kind: "approval", stageId: read.stageId, id: input.holdId, at: input.at, person: input.by },
      ...(approvalBudget !== null && isStudioEditorialStage(read.stageId) ? { budgetId: approvalBudget.value.budgetId } : {}),
      attempt: 1, bases: [], from: null, subject: { kind: "gate", actionId: read.actionId }, noteIds: [], notesStageId: null,
      inputBindingDigest: read.inputBindingDigest, authorizedEpoch: input.holdId, releaseHoldId: input.holdId,
      instructionsDigest: null, contextDigest: null, context: null, state: "queued", hold: null, lease: null,
      operationIds: [], resultId: null, createdAt: input.at, updatedAt: input.at,
    });
    if (!parsed.success || studioAgentWorkId(address.productionId, parsed.data.stageId, "read", parsed.data.role, parsed.data.inputBindingDigest, 1) !== read.workId) {
      throw new StateValueIntegrityError("invalid approval read identity");
    }
    if (await readAgentWork(tx, address, read.workId) !== null
      || [...records.values()].some((item) => item.kind === "read" && item.subject?.kind === "gate" && item.subject.actionId === read.actionId)) {
      throw new StateConflict("resume snapshot moved");
    }
    const head = await readStageAgentReadHead(tx, address, read.stageId);
    if (head.reads.some((item) => item.subject.kind === "gate" && item.subject.actionId === read.actionId)) throw new StateConflict("resume snapshot moved");
    const action = await getGate(read.actionId);
    const payload = action.payload as unknown as StudioGateActionPayload;
    if (action.status !== "pending" || action.owner !== null || action.claimId !== null || action.expiresAtMs !== null
      || action.fingerprint !== read.fingerprint || studioDigest({ actionId: action.id, binding: payload.binding }) !== read.inputBindingDigest) {
      throw new StateConflict("resume snapshot moved");
    }
    stageLink(action, read.workId, true);
    works.push(parsed.data);
  }
  const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: [...index.open, ...works.map(workEntry)] });
  const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: [...open.items, ...works.map((work) => ({ productionId: address.productionId, workId: work.workId }))] });
  if (!agentWorkOpenFits(nextOpen)) throw new StateValueIntegrityError("agent work open index is full");
  const documents: readonly unknown[] = [...works, ...updates.values(), ...(works.length === 0 ? [] : [nextIndex, nextOpen]), ...(approvalBudget === null ? [] : [approvalBudget.value])];
  assertStateMutationBudget(documents);
  let written = false;
  return {
    documents,
    write() {
      if (written) throw new StateConflict("approval reads already written");
      written = true;
      if (approvalBudget !== null) tx.create(approvalBudget.path, approvalBudget.value);
      for (const work of works) tx.create(agentWorkPath(address, work.workId), work);
      for (const action of updates.values()) tx.set(hostedActionPath(address.accountId, action.id), action);
      if (works.length > 0) { tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen); }
    },
  };
}

/** Records only work caused by a recorded act. Dispatch is the caller's responsibility. */
async function advanceAgentWorkOnce(rt: StudioRuntime, address: StudioAddress, act: StudioAgentAct, taskFor: StudioAgentTaskLookup, ports: StudioAgentWorkPorts, expectedEpoch: string | null, preview?: AgentPreviewCollector, scope?: StudioReplayScope, hypothetical?: StudioHypotheticalCall): Promise<StudioAgentAdvanceResult> {
  const reviewSource: StudioAgentReviewSourcePort | undefined = ports.reviewSource === undefined ? undefined : async (runtime, target, input) => {
    if (preview === undefined) await assertStudioWorkActive(runtime.db, target, expectedEpoch);
    return ports.reviewSource!(runtime, target, input);
  };
  if (act.kind === "work_finished" && !studioAgentWorkIdSchema.safeParse(act.workId).success) return { workIds: [], dispatch: false };
  const commission = await commissionOf(rt, address);
  if (act.kind === "commission" && commission === null) return { workIds: [], dispatch: false };
  // The study engine queues its art-director reads through stage_call and decision acts, which can reach this step without
  // the intent step first. Those reads need the board's free instrument evidence before they are judged.
  const studyAdvisory = act.kind === "stage_call" || act.kind === "decision";
  if (studyAdvisory && preview === undefined && scope === undefined) await runFreeIntentInstruments(rt.db, address, { isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, editJudge: rt.editJudge, clock: rt.clock, release: rt.release ?? STUDIO_GATE_RELEASE(), leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch, ...studioLoopOptionsOf(rt, address) });
  const prepared = await prepareEnvironment(rt, address);
  const env = hypothetical === undefined ? prepared : await withHypotheticalCall(rt, address, prepared, hypothetical);
  const view = await env.source.productionView();
  const proposals: NewWork[] = [];
  const watchedNotes = new Map<CreativeStation, string>();
  const watchedStates = new Map<CreativeStation, StudioStageAgentState>();
  const watchedProvenance = new Map<string, string>();
  const stateFor = async (stageId: CreativeStation) => {
    const existing = watchedStates.get(stageId);
    if (existing !== undefined) return existing;
    const state = await readStageAgentState(rt.db, address, stageId);
    watchedStates.set(stageId, state);
    return state;
  };
  const readSubjects = new Map<string, readonly AgentReadSubject[]>();
  const subjectsFor = async (stage: StudioStageDefinition, selection: StudioAgentTask["reads"][number]["subjects"]) => {
    const key = `${stage.id}:${selection ?? "person"}`;
    const existing = readSubjects.get(key);
    if (existing !== undefined) return existing;
    const subjects = await collectAgentReadSubjects(rt, address, env, stage, selection, await stateFor(stage.id), commission, watchedProvenance);
    readSubjects.set(key, subjects);
    return subjects;
  };

  let validMediaEvent = true;
  let mediaDisposition: StudioAgentMediaDisposition = "none";
  const readyMediaSubjects = new Set<string>();
  let finished: StudioAgentWorkRecord | null = null;
  let transitionsSendBack: StageCall | null = null;
  if (act.kind === "stage_call") {
    if (act.stageId === "shot-plan" && !await studioShotCallExecutorMatches(rt.db, address, act.callId, "follow-on")) {
      if (preview !== undefined) return { workIds: [], dispatch: false };
      throw new StudioProductionWaiting();
    }
    const binding = env.bindings.get(act.stageId);
    const calls = env.calls.get(act.stageId) ?? [];
    const latest = calls.at(-1);
    if (binding && act.stageId === "bridges" && latest?.id === act.callId && latest.call === "send_back"
      && studioDigest(latest.binding.artifacts) === studioDigest(binding.artifacts)) transitionsSendBack = latest;
    if (!binding || (stageCallState(calls, binding.digest)?.id !== act.callId && transitionsSendBack === null)) return { workIds: [], dispatch: false };
  } else if (act.kind === "decision") {
    const stage = env.stages.get(act.stageId)!;
    const decisions = view.review.versions.flatMap((entry) => entry.decisions).filter((decision) =>
      act.decisionIds.includes(decision.id) && decision.stage === stage.decision?.humanStage
      && decision.actor.kind === "person" && view.review.head?.current[studioSubjectKey(decision.stage, decision.subject)] === decision.version);
    if (decisions.length !== act.decisionIds.length || decisions.length === 0) return { workIds: [], dispatch: false };
  } else if (act.kind === "version") {
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision });
    if (!artifact || artifact.pointer.revision !== act.revision || artifact.revision.author.kind !== "person"
      || !env.stages.get(act.stageId)!.artifacts.patterns.some((pattern) => matches(act.artifactId, pattern))) return { workIds: [], dispatch: false };
  } else if (act.kind === "make_again") {
    const work = await readAgentWork(rt.db, address, act.workId);
    if (!work || work.stageId !== act.stageId || work.state !== "queued" || work.startedBy.kind !== "make_again") return { workIds: [], dispatch: false };
  } else if (act.kind === "work_finished") {
    finished = await readAgentWork(rt.db, address, act.workId);
    if (!finished || finished.state !== "done" || finished.kind === "read" || finished.resultId === null || finished.startedBy.person.kind !== "person") return { workIds: [], dispatch: false };
    const state = await stateFor(finished.stageId);
    if (state.candidate?.state !== "current" || state.candidate.candidateId !== finished.resultId || state.candidate.workId !== finished.workId) return { workIds: [], dispatch: false };
  } else if (act.kind === "media_ready") {
    if (env.notApplicable.has(act.stageId)) return { workIds: [], dispatch: false, mediaDisposition: "none" };
    const stage = env.stages.get(act.stageId)!;
    const task = checkedTask(taskFor, stage.id, env.scope.medium);
    const subjects = new Map<string, AgentReadSubject["subject"]>();
    let unknownMaker = false;
    for (const read of task?.reads ?? []) {
      if (!read.enabled || read.gate || !readNeedsReviewCopy(stage, read, env.scope.medium)) continue;
      for (const value of await subjectsFor(stage, read.subjects)) {
        if (value.makers.unknown !== null) { unknownMaker = true; continue; }
        if (!value.makers.roles.has(read.role)) subjects.set(studioDigest(value.subject), value.subject);
      }
    }
    const candidates = [...subjects.values()];
    const answers = reviewSource === undefined
      ? candidates.map(() => ({ kind: "waiting" as const }))
      : await Promise.all(candidates.map((subject) => reviewSource(rt, address, { stageId: act.stageId, subject, version: act.version })));
    for (let i = 0; i < candidates.length; i++) {
      const answer = answers[i];
      if (answer?.kind === "ready" && answer.version === act.version) readyMediaSubjects.add(studioDigest(candidates[i]));
    }
    validMediaEvent = readyMediaSubjects.size > 0;
    mediaDisposition = unknownMaker || answers.some((answer) => answer.kind === "waiting")
      ? "unverified" : validMediaEvent ? "confirmed" : "none";
  }

  const humanAct = act.kind !== "work_finished" && act.kind !== "media_ready" && act.kind !== "make_ready";
  const stages = [...env.stages.values()].filter((stage) => act.kind === "work_finished" ? stage.id === finished!.stageId
    : act.kind === "media_ready" || act.kind === "make_ready" ? stage.id === act.stageId : true);
  for (const stage of stages) {
    if (env.notApplicable.has(stage.id)) continue;
    const task = checkedTask(taskFor, stage.id, env.scope.medium);
    if (task === null) continue;
    const target = env.bindings.get(stage.id)!;

    if ((humanAct || act.kind === "make_ready") && task.make?.enabled && !(task.make.returns === "read" && task.make.gate)) {
      const input = inputDigest(stage.id, env, commission, address.productionId);
      if (input !== null) {
        const targets = task.make.targets;
        const missing = targets.some((pattern) => !target.artifacts.some((artifact) => matches(artifact.artifactId, pattern)));
        const stale = target.artifacts.some((artifact) => {
          if (!targets.some((pattern) => matches(artifact.artifactId, pattern))) return false;
          const currency = studioArtifactCurrency(view.state, artifact.artifactId);
          return currency.recorded !== null && !currency.current;
        });
        if (missing || stale || (task.make.returns === "read" && target.artifacts.length === 0)) {
          const check = studioStageModuleFor(stage.id, env.scope.medium).canMake;
          const state = await stateFor(stage.id);
          const alreadyWorking = act.kind === "make_ready" && (state.candidate?.state === "current"
            || state.work.some((work) => work.kind === "make" && (work.state === "queued" || work.state === "running" || work.state === "held")
              && !(env.scope.medium === "audio" && recordingConsentHeld(work) && work.inputBindingDigest !== input.digest)));
          if (!alreadyWorking && (check ? (await check(rt, address)).ok : act.kind !== "make_ready")) {
            const prior = state.candidate?.state === "current" ? await readAgentWork(rt.db, address, state.candidate.workId) : null;
            if (!prior || prior.inputBindingDigest !== input.digest) proposals.push({ stageId: stage.id, role: task.make.role, kind: "make", startedBy: input.startedBy, bases: target.artifacts.filter((artifact) => targets.some((pattern) => matches(artifact.artifactId, pattern))), from: null, subject: null, noteIds: [], notesStageId: null, inputBindingDigest: input.digest, attempt: 1 });
          }
        }
      }
    }
    if (act.kind === "make_ready") continue;


    if (humanAct && task.revise?.enabled) {
      const destination = task.revise.at ?? stage.id;
      const targetBinding = env.bindings.get(destination);
      if (targetBinding === undefined) throw new StateValueIntegrityError("revision destination is missing");
      const targetPatterns = checkedTask(taskFor, destination, env.scope.medium)?.make?.targets ?? env.stages.get(destination)!.artifacts.patterns;
      const bases = targetBinding.artifacts.filter((artifact) => targetPatterns.some((pattern) => matches(artifact.artifactId, pattern)));
      const calls = env.calls.get(stage.id) ?? [];
      const currentCall = stageCallState(calls, target.digest) ?? (stage.id === "bridges" ? transitionsSendBack : null);
      const decisions = view.review.versions.flatMap((entry) => entry.decisions).filter((decision) => {
        if (decision.stage !== stage.decision?.humanStage || decision.actor.kind !== "person"
          || view.review.head?.current[studioSubjectKey(decision.stage, decision.subject)] !== decision.version) return false;
        const live = studioDecisionBinding(view.state, decision.stage, decision.subject);
        return live.ok && HUMAN_CURRENCY_KEYS.every((key) => live.binding[key] === decision.digests[key]);
      });
      const latest = new Map<string, (typeof decisions)[number]>();
      for (const decision of decisions) {
        const key = studioSubjectKey(decision.stage, decision.subject);
        if ((latest.get(key)?.committedSequence ?? -1) < decision.committedSequence) latest.set(key, decision);
      }
      const rejects = [...latest.values()].filter((decision) => decision.decision === "reject");
      if (currentCall?.call === "send_back" || rejects.length > 0) {
        const notes = await readStageNotes(rt.db, address, stage.id);
        const sends = await readStageNoteSends(rt.db, address, stage.id, calls);
        const states = noteStates(notes, sends);
        watchedNotes.set(stage.id, studioDigest(notes));
        const candidate = (await stateFor(destination)).candidate;
        const currentCandidate = candidate?.state === "sent_back" ? candidate : null;
        const belongsToCandidate = (note: (typeof states)[number]["note"]): boolean => currentCandidate !== null
          && note.target?.candidateId === currentCandidate.candidateId && note.target.digest === studioCandidateTargetDigest(currentCandidate);
        if (currentCall?.call === "send_back") {
          const sent = states.filter((item) => item.state === "sent" && currentCall.noteIds.includes(item.note.id));
          const candidateCall = sent.some((item) => belongsToCandidate(item.note));
          const noteIds = sent.filter((item) => candidateCall ? belongsToCandidate(item.note) : item.note.target === undefined).map((item) => item.note.id);
          const from = candidateCall && currentCandidate !== null ? { candidateId: currentCandidate.candidateId } : null;
          if (noteIds.length > 0) proposals.push({ stageId: destination, role: task.revise.role, kind: "revise", startedBy: { kind: "stage_call", stageId: stage.id, id: currentCall.id, at: currentCall.createdAt, person: currentCall.actor }, bases, from, subject: null, noteIds, notesStageId: stage.id, inputBindingDigest: studioDigest({ call: currentCall.id, destination }), attempt: 1 });
        }
        for (const decision of rejects) {
          if (decision.actor.kind !== "person") continue;
          const challenge = await readStudioReviewChallenge(rt.db, address, decision.challengeId);
          watchedProvenance.set(studioReviewChallengePath(address.accountId, address.productionId, decision.challengeId), studioDigest(challenge));
          const candidateId = challenge?.candidateBinding?.candidateId ?? null;
          if (candidateId !== null && (currentCandidate === null || currentCandidate.candidateId !== candidateId)) continue;
          const noteIds = states.filter((item) => {
            if (item.state !== "sent" || item.note.createdAt > decision.createdAt) return false;
            if (candidateId === null ? item.note.target !== undefined : !belongsToCandidate(item.note)) return false;
            if (decision.subject.kind !== "shot") return true;
            const anchor = item.note.anchor;
            return anchor !== null && (("sourceShotId" in anchor && anchor.sourceShotId === decision.subject.shotId) || (anchor.kind === "object" && anchor.objectId === decision.subject.shotId));
          }).map((item) => item.note.id);
          const from = candidateId === null ? null : { candidateId };
          if (noteIds.length > 0) proposals.push({ stageId: destination, role: task.revise.role, kind: "revise", startedBy: { kind: "decision", stageId: stage.id, id: decision.id, at: decision.createdAt, person: decision.actor }, bases, from, subject: null, noteIds, notesStageId: stage.id, inputBindingDigest: studioDigest({ decision: decision.id, destination }), attempt: 1 });
        }
      }
    }

    const subjects = new Map<string, { readonly value: AgentReadSubject; readonly reads: StudioAgentTask["reads"] }>();
    for (const read of task.reads) {
      if (!read.enabled || read.gate) continue;
      for (const value of await subjectsFor(stage, read.subjects)) {
        const key = studioDigest(value.subject);
        const existing = subjects.get(key);
        if (existing !== undefined) existing.reads.push(read);
        else subjects.set(key, { value, reads: [read] });
      }
    }
    for (const { value: { subject, startedBy, bases, makers, budgetId }, reads } of subjects.values()) {
      if (makers.unknown !== null) continue;
      const eligibleReads = reads.filter((read) => !makers.roles.has(read.role));
      const isMediaStage = act.kind === "media_ready" && stage.id === act.stageId;
      const needsMedia = eligibleReads.some((read) => readNeedsReviewCopy(stage, read, env.scope.medium));
      const media = reviewSource === undefined || !needsMedia ? null : await reviewSource(rt, address, { stageId: stage.id, subject, version: isMediaStage ? act.version : null });
      if (isMediaStage && (!needsMedia || media?.kind !== "ready" || media.version !== act.version)) continue;
      for (const read of eligibleReads) {
        const needsMedia = readNeedsReviewCopy(stage, read, env.scope.medium);
        if (needsMedia && media?.kind !== "ready" && media?.kind !== "no_source") continue;
        proposals.push({ stageId: stage.id, role: read.role, kind: "read", startedBy, bases, from: null, subject, noteIds: [], notesStageId: null, inputBindingDigest: studioDigest({ subject, role: read.role }), attempt: 1, ...(budgetId === undefined ? {} : { budgetId }) });
      }
    }
  }
  if (!validMediaEvent) proposals.length = 0;
  if (preview !== undefined) {
    const [index, choice] = await Promise.all([readAgentWorkIndex(rt.db, address), readAgentExecutor(rt.db, address.accountId)]);
    const current = await Promise.all(index.open.map((entry) => readAgentWork(rt.db, address, entry.workId)));
    for (const proposal of proposals) {
      const id = studioAgentWorkId(address.productionId, proposal.stageId, proposal.kind, proposal.role, proposal.inputBindingDigest, proposal.attempt);
      const existing = await readAgentWork(rt.db, address, id);
      if (existing !== null || index.open.some((item) => item.workId === id)) continue;
      if (proposal.kind === "read" && proposal.subject !== null) {
        const subject = studioDigest(proposal.subject);
        const state = await stateFor(proposal.stageId);
        if (state.reads.some((read) => read.role === proposal.role && studioDigest(read.subject) === subject)
          || current.some((item) => item?.stageId === proposal.stageId && item.kind === "read" && item.role === proposal.role && studioDigest(item.subject) === subject)) continue;
      }
      preview.effects.push(previewEffect(proposal, id, "ready", choice.choice, proposal));
    }
    for (const old of current) {
      if (!old || old.kind !== "read" || old.subject?.kind === "gate" || old.state !== "held" || old.hold?.reason !== "binding_unavailable" || !workTaskEnabled(taskFor, old, env.scope.medium)) continue;
      const media = old.hold.media;
      const moved = media?.version != null && currentMediaVersion(env, media.stageId) !== media.version;
      const ready = act.kind === "media_ready" && media !== undefined && old.subject !== null
        && readyMediaSubjects.has(studioDigest(old.subject)) && media.failure === null && media.stageId === act.stageId
        && (media.version === null || media.version === act.version) && currentMediaVersion(env, act.stageId) === act.version;
      if (!moved && !ready) continue;
      const currentSubject = old.subject?.kind === "revision" ? (await currentRevisionMakers(rt.db, address, old)).current
        : old.subject?.kind === "candidate" && (await readStageAgentState(rt.db, address, old.stageId)).candidate?.candidateId === old.subject.candidateId;
      if (currentSubject) preview.effects.push(previewEffect(old, old.workId, "ready", choice.choice, { work: old, act, moved, media }));
    }
    return { workIds: [], dispatch: false };
  }

  const retirementFences = new Map<CreativeStation, { readonly bases: StudioStageBinding["artifacts"]; readonly fence: StudioConsentFence }>();
  if (env.scope.medium === "audio") {
    const index = await readAgentWorkIndex(rt.db, address);
    const held = await Promise.all(index.open.filter((entry) => entry.kind === "revise" && entry.state === "held")
      .map((entry) => readAgentWork(rt.db, address, entry.workId)));
    for (const old of held) {
      if (!old || !recordingConsentHeld(old) || retirementFences.has(old.stageId)
        || !old.bases.some((base) => !env.source.snapshots.some((item) =>
          item.artifactId === base.artifactId && item.revision === base.revision && item.digest === base.digest))) continue;
      const stage = env.stages.get(old.stageId);
      const binding = env.bindings.get(old.stageId);
      if (!stage || !binding) continue;
      const patterns = checkedTask(taskFor, old.stageId, env.scope.medium)?.make?.targets ?? stage.artifacts.patterns;
      const bases = binding.artifacts.filter((artifact) => patterns.some((pattern) => matches(artifact.artifactId, pattern)));
      if (bases.length === 0 || old.bases.some((base) => !bases.some((replacement) => replacement.artifactId === base.artifactId))) continue;
      const rows = await studioAudioPlanSources(rt.db, address, view.state, bases);
      if (rows.some((row) => row.sources.length === 0)) continue;
      const fence = await prepareStudioConsentFence(rt, address, { refs: [], digests: [], sources: rows.flatMap((row) => row.sources) });
      retirementFences.set(old.stageId, { bases, fence });
    }
  }

  const now = nowOf(rt); const at = new Date(now).toISOString();
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    await assertAgentReplayScope(tx, address, act, expectedEpoch, scope);
    const release = expectedEpoch === null ? null : await readStudioReviewedRelease(tx, address, expectedEpoch);
    const heldJournal = scope === undefined && expectedEpoch !== null ? await readStudioActJournal(tx, address) : null;
    const [index, open, choice] = await Promise.all([readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId), activeProduction(tx, address), assertEnvironment(tx, address, env)]);
    if (act.kind === "stage_call" && act.stageId === "shot-plan" && !await studioShotCallExecutorMatches(tx, address, act.callId, "follow-on", choice)) {
      throw new StudioProductionWaiting();
    }
    const storedCommission = await tx.get(`${hostedProductionPath(address.accountId, address.productionId)}/commission/current`);
    if ((storedCommission === null ? null : studioDigest(storedCommission)) !== (commission?.digest ?? null)) throw new StateConflict("view_changed");
    for (const [stageId, digest] of watchedNotes) {
      if (studioDigest(await readStageNotes(tx, address, stageId)) !== digest) throw new StateConflict("view_changed");
    }
    for (const [path, digest] of watchedProvenance) {
      if (studioDigest(await tx.get(path)) !== digest) throw new StateConflict("view_changed");
    }
    const liveStates = new Map<CreativeStation, StudioStageAgentState>();
    for (const [stageId, previous] of watchedStates) {
      const state = await readStageAgentState(tx, address, stageId);
      if (studioDigest(state.candidate) !== studioDigest(previous.candidate)) throw new StateConflict("view_changed");
      if (state.candidate?.state === "current" && proposals.some((item) => item.stageId === stageId && item.subject?.kind === "candidate")) {
        const source = await readAgentWork(tx, address, state.candidate.workId);
        if (!source || source.state !== "done" || source.kind === "read" || source.resultId !== state.candidate.candidateId) throw new StateConflict("view_changed");
      }
      liveStates.set(stageId, state);
    }
    const current = await Promise.all(index.open.map((entry) => readAgentWork(tx, address, entry.workId)));
    const ids = proposals.map((item) => studioAgentWorkId(address.productionId, item.stageId, item.kind, item.role, item.inputBindingDigest, item.attempt));
    const existing = await Promise.all(ids.map((id) => readAgentWork(tx, address, id)));
    const { prepareStudioOpenWork } = await import("./open-work-index.ts");
    const markOpen = await prepareStudioOpenWork(tx, address, now);
    const changes: StudioAgentWorkRecord[] = [];
    let nextOpen = [...index.open];
    let accountItems = [...open.items];
    const queued: string[] = [];
    let existingPinned = false;
    let incomplete: "batch" | "capacity" | undefined;
    let reviewBlocked = false;
    const holdNew = scope === undefined && expectedEpoch !== null;
    let heldCreated = false;
    const stageChange = (work: StudioAgentWorkRecord, entries: typeof nextOpen, items: typeof accountItems): "applied" | "batch" | "capacity" => {
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: entries });
      const nextAccount = studioAgentWorkOpenSchema.parse({ ...open, items });
      if (!agentWorkOpenFits(nextAccount)) { incomplete = "capacity"; return incomplete; }
      if (changes.length + 3 + markOpen.documents.length > STATE_MUTATION_MAX_DOCUMENTS) { incomplete = "batch"; return incomplete; }
      try { assertStateMutationBudget([nextIndex, nextAccount, ...changes, work, ...markOpen.documents]); }
      catch (error) {
        if (changes.length > 0 && error instanceof StateValueIntegrityError && error.message.startsWith("state mutation exceeds")) { incomplete = "batch"; return incomplete; }
        throw error;
      }
      changes.push(work); nextOpen = entries; accountItems = items;
      return "applied";
    };
    // A consent-held maker cannot use its old material again. Once its binding moves, retire it rather than retrying it against another take.
    if (env.scope.medium === "audio") for (const old of current) {
      if (!old || old.kind === "read" || !recordingConsentHeld(old)) continue;
      const input = old.kind === "make" ? inputDigest(old.stageId, env, commission, address.productionId) : null;
      const moved = (input !== null && input.digest !== old.inputBindingDigest) || old.bases.some((base) =>
        !env.source.snapshots.some((item) => item.artifactId === base.artifactId && item.revision === base.revision && item.digest === base.digest));
      if (!moved) continue;
      if (scope !== undefined && !reviewedAgentWork(scope, old.workId, old.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
      if (old.kind === "revise") {
        const replacement = retirementFences.get(old.stageId);
        if (!replacement || old.bases.some((base) => !replacement.bases.some((item) => item.artifactId === base.artifactId))) continue;
        try { await assertStudioConsentFence(tx, address, at, replacement.fence); }
        catch (error) { if (error instanceof StudioConsentHeld) continue; throw error; }
      }
      const stopped = checkedWork({ ...old, state: "superseded", lease: null, hold: null, updatedAt: at });
      if (stageChange(stopped, nextOpen.filter((entry) => entry.workId !== old.workId),
        accountItems.filter((entry) => entry.productionId !== address.productionId || entry.workId !== old.workId)) !== "applied") break;
    }
    if (!incomplete) for (const old of current) {
      if (!old || old.kind !== "read" || old.subject?.kind === "gate" || old.state !== "held" || old.hold?.reason !== "binding_unavailable") continue;
      const media = old.hold.media;
      const version = media ? currentMediaVersion(env, media.stageId) : null;
      const moved = media?.version != null && version !== media.version;
      const ready = act.kind === "media_ready" && media !== undefined && validMediaEvent && old.subject !== null
        && readyMediaSubjects.has(studioDigest(old.subject)) && media.failure === null && media.stageId === act.stageId
        && (media.version === null || media.version === act.version) && currentMediaVersion(env, act.stageId) === act.version;
      if (!moved && !ready) continue;
      if (choice.choice === "studio" && isStudioEditorialStage(old.stageId) && !await hasFiniteStudioWorkBudget(tx, address, old)) continue;
      if (!heldReadMayRequeue(old, expectedEpoch, release, choice.choice) || !reviewedAgentWork(scope, old.workId, old.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
      let currentSubject = false;
      if (old.subject?.kind === "revision") currentSubject = (await currentRevisionMakers(tx, address, old)).current;
      else if (old.subject?.kind === "candidate") currentSubject = (await readStageAgentState(tx, address, old.stageId)).candidate?.candidateId === old.subject.candidateId;
      if (!currentSubject) {
        const stopped = checkedWork({ ...old, state: "superseded", lease: null, hold: null, updatedAt: at });
        if (stageChange(stopped, nextOpen.filter((entry) => entry.workId !== old.workId), accountItems.filter((entry) => entry.productionId !== address.productionId || entry.workId !== old.workId)) !== "applied") break;
        continue;
      }
      const resumed = checkedWork({ ...old, state: "queued", hold: null, executor: null, lease: null, context: null, contextDigest: null, instructionsDigest: null, updatedAt: at });
      const remaining = accountItems.filter((entry) => entry.productionId !== address.productionId || entry.workId !== old.workId);
      if (stageChange(resumed, nextOpen.map((entry) => entry.workId === old.workId ? workEntry(resumed) : entry), [...remaining, { productionId: address.productionId, workId: old.workId }]) !== "applied") break;
      queued.push(old.workId);
    }
    proposalsLoop: for (let i = 0; !incomplete && i < proposals.length; i++) {
      const proposal = proposals[i]!; const id = ids[i]!;
      const heldForPrice = existing[i];
      if (heldForPrice?.state === "held" && heldForPrice.hold?.detail === STUDIO_EDITORIAL_PRICE_LINE
        && nextOpen.some((entry) => entry.workId === id)) {
        if (heldForPrice.kind === "make") continue;
        if (choice.choice === "studio" && !await hasFiniteStudioWorkBudget(tx, address, proposal)) continue;
        if (!agentWorkMayRequeue(heldForPrice, expectedEpoch, release) || !reviewedAgentWork(scope, id, proposal.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
        const { budgetId: _oldBudget, ...previous } = heldForPrice;
        const resumed = checkedWork({ ...previous, ...proposal, state: "queued", hold: null, executor: null, lease: null, updatedAt: at });
        const staged = stageChange(resumed, nextOpen.map((entry) => entry.workId === id ? workEntry(resumed) : entry), [...accountItems, { productionId: address.productionId, workId: id }]);
        if (staged !== "applied") break;
        queued.push(id);
        continue;
      }
      if (proposal.kind === "read" && proposal.subject?.kind === "candidate" && heldJournal !== null) {
        const candidate = liveStates.get(proposal.stageId)?.candidate;
        const entry = candidate?.candidateId === proposal.subject.candidateId
          ? heldJournal.entries[studioDigest({ kind: "work_finished", workId: candidate.workId })] : undefined;
        if (entry && studioJournalEntryHeld(entry, expectedEpoch, release)) continue;
      }
      if (proposal.kind === "read" && proposal.subject !== null) {
        const subjectDigest = studioDigest(proposal.subject);
        if (liveStates.get(proposal.stageId)?.reads.some((read) => read.role === proposal.role && studioDigest(read.subject) === subjectDigest)) continue;
        const prior = current.find((item) => item?.stageId === proposal.stageId && item.kind === "read" && item.role === proposal.role && studioDigest(item.subject) === subjectDigest);
        if (prior !== undefined && prior !== null) {
          if (prior.state === "queued" || prior.state === "running") {
            if (!accountItems.some((item) => item.productionId === address.productionId && item.workId === prior.workId)) throw new StateValueIntegrityError("agent work indexes disagree");
            const executor = effectiveAgentExecutor(prior, choice.choice, now, rt.maxClockSkewMs);
            if (executor !== null && agentWorkAuthority(prior, expectedEpoch, executor, release) !== null && reviewedAgentWork(scope, prior.workId, prior.inputBindingDigest, executor)) existingPinned = true;
            else reviewBlocked = true;
          }
          continue;
        }
      }
      if (scope !== undefined && existing[i] === null && !nextOpen.some((item) => item.workId === id)
        && !reviewedAgentWork(scope, id, proposal.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
      if (proposal.kind === "make") {
        if (holdNew && nextOpen.some((entry) => {
          const old = changes.find((item) => item.workId === entry.workId) ?? current.find((item) => item?.workId === entry.workId);
          return old?.stageId === proposal.stageId && old.kind === "make" && old.inputBindingDigest !== proposal.inputBindingDigest;
        })) { reviewBlocked = true; continue proposalsLoop; }
        {
          const blocked = nextOpen.some((entry) => {
            const old = changes.find((item) => item.workId === entry.workId) ?? current.find((item) => item?.workId === entry.workId);
            return old?.stageId === proposal.stageId && old.kind === "make" && old.inputBindingDigest !== proposal.inputBindingDigest
              && (!agentWorkMayRequeue(old, expectedEpoch, release) || !reviewedAgentWork(scope, old.workId, old.inputBindingDigest, effectiveAgentExecutor(old, choice.choice, now, rt.maxClockSkewMs)));
          });
          if (blocked) { reviewBlocked = true; continue proposalsLoop; }
        }
        for (let j = nextOpen.length - 1; j >= 0; j--) {
          const entry = nextOpen[j]!; const old = changes.find((item) => item.workId === entry.workId) ?? current.find((item) => item?.workId === entry.workId);
          if (!old) throw new StateValueIntegrityError("agent work index names a missing record");
          if (old.stageId === proposal.stageId && old.kind === "make" && old.inputBindingDigest !== proposal.inputBindingDigest) {
            const stopped = checkedWork({ ...old, state: "superseded", lease: null, hold: null, updatedAt: at });
            const staged = stageChange(stopped, nextOpen.filter((item) => item.workId !== old.workId), accountItems.filter((item) => item.productionId !== address.productionId || item.workId !== old.workId));
            if (staged !== "applied") break proposalsLoop;
          }
        }
      }
      if (existing[i] !== null || nextOpen.some((item) => item.workId === id)) {
        const prior = existing[i];
        if (prior && (prior.state === "queued" || prior.state === "running") && nextOpen.some((entry) => entry.workId === id)) {
          if (!accountItems.some((item) => item.productionId === address.productionId && item.workId === id)) throw new StateValueIntegrityError("agent work indexes disagree");
          const executor = effectiveAgentExecutor(prior, choice.choice, now, rt.maxClockSkewMs);
          if (executor !== null && agentWorkAuthority(prior, expectedEpoch, executor, release) !== null && reviewedAgentWork(scope, prior.workId, prior.inputBindingDigest, executor)) existingPinned = true;
          else reviewBlocked = true;
        }
        continue;
      }
      const deferredMake = proposal.kind === "make" && (act.kind === "make_ready"
        || (proposal.startedBy.kind === "decision" && proposal.startedBy.stageId === "cut-review" && (proposal.stageId === "mix" || proposal.stageId === "titles-captions")));
      const priceHeld = choice.choice === "studio" && isStudioEditorialStage(proposal.stageId)
        && (deferredMake || !await hasFiniteStudioWorkBudget(tx, address, proposal));
      const work = checkedWork({ schemaVersion: 1, format: STUDIO_AGENT_WORK_FORMAT, workId: id, productionId: address.productionId, ...proposal, ...(priceHeld && proposal.kind === "make" ? { budgetId: studioEditorialMakeBudgetId(id) } : {}), authorizedEpoch: expectedEpoch, ...(scope !== undefined ? { releaseHoldId: scope.release.holdId } : holdNew ? { releaseHoldId: expectedEpoch } : {}), executor: null, instructionsDigest: null, contextDigest: null, context: null, state: priceHeld ? "held" : "queued", hold: priceHeld ? { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE } : null, lease: null, operationIds: [], resultId: null, createdAt: at, updatedAt: at });
      const staged = stageChange(work, [...nextOpen, workEntry(work)], priceHeld ? accountItems : [...accountItems, { productionId: address.productionId, workId: id }]);
      if (staged !== "applied") break;
      if (priceHeld) continue;
      if (holdNew) { heldCreated = true; reviewBlocked = true; }
      else queued.push(id);
    }
    const resultIncomplete = incomplete ?? (reviewBlocked ? "review" as const : undefined);
    const pin = queued.length > 0 || existingPinned || heldCreated;
    if (changes.length === 0) {
      if (pin) { assertStateMutationBudget(markOpen.documents); markOpen(); }
      return { workIds: [], dispatch: false, ...(act.kind === "media_ready" ? { mediaDisposition } : {}), ...(existingPinned ? { existingPinned: true as const } : {}), ...(resultIncomplete ? { incomplete: resultIncomplete } : {}), ...(incomplete === "capacity" ? { capacity: { openWork: open.items.length } } : {}) };
    }
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: nextOpen });
    const nextAccount = studioAgentWorkOpenSchema.parse({ ...open, items: accountItems });
    if (!agentWorkOpenFits(nextAccount)) return { workIds: [], dispatch: false, capacity: { openWork: open.items.length }, incomplete: "capacity" as const };
    assertStateMutationBudget([nextIndex, nextAccount, ...changes, ...(pin ? markOpen.documents : [])]);
    if (pin) markOpen();
    tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextAccount);
    for (const work of changes) tx.set(agentWorkPath(address, work.workId), work);
    return { workIds: queued, dispatch: queued.length > 0 && choice.choice === "studio", ...(act.kind === "media_ready" ? { mediaDisposition } : {}), ...(existingPinned ? { existingPinned: true as const } : {}), ...(resultIncomplete ? { incomplete: resultIncomplete } : {}), ...(incomplete === "capacity" ? { capacity: { openWork: open.items.length } } : {}) };
  });
}

/** The launch transaction and the producer use the same task and source eligibility. */
export async function hasClaimableStudioWorkInTransaction(
  tx: StateTransaction, address: StudioAddress, index: StudioAgentWorkIndex,
  taskFor: StudioAgentTaskLookup, now: number, skew: number, env: PreparedEnvironment | null,
): Promise<boolean> {
  const [open, fence] = await Promise.all([readAgentWorkOpen(tx, address.accountId), readStudioWorkFence(tx, address)]);
  if (fence.state !== "active") return false;
  const release = fence.epoch === null ? null : await readStudioReviewedRelease(tx, address, fence.epoch);
  const entries = index.open.filter((entry) => entry.state === "queued" || entry.state === "running");
  const records = await Promise.all(entries.map((entry) => readAgentWork(tx, address, entry.workId)));
  const medium = env?.scope.medium ?? (await readStudioCommission(tx, address))?.medium ?? "picture";
  let current: boolean | null = null;
  let eligible = false;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    const work = records[i];
    if (!work || work.stageId !== entry.stageId || work.kind !== entry.kind || work.state !== entry.state || work.executor !== entry.executor
      || !open.items.some((item) => item.productionId === address.productionId && item.workId === entry.workId)) {
      throw new StateValueIntegrityError("agent work indexes disagree");
    }
    if (!workTaskEnabled(taskFor, work, medium)) continue;
    if (agentWorkAuthority(work, fence.epoch, "studio", release) === null) continue;
    if (!await hasStudioEditorialMakeConfirmation(tx, address, work, "studio")) continue;
    if (work.state !== "queued" && !(work.state === "running" && work.lease !== null && work.lease.expiresAtMs + skew <= now)) continue;
    if (work.kind === "read" && work.subject?.kind === "candidate") {
      const state = await readStageAgentState(tx, address, work.stageId);
      if (state.candidate?.state !== "current" || state.candidate.candidateId !== work.subject.candidateId || state.candidate.role === work.role) continue;
    }
    if (work.kind === "read" && work.subject?.kind === "revision") {
      const maker = await currentRevisionMakers(tx, address, work);
      if (!maker.current || maker.makers.unknown !== null || maker.makers.roles.has(work.role)) continue;
    }
    if (work.kind === "read" && work.subject?.kind === "gate") {
      const action = await tx.get<Action>(hostedActionPath(address.accountId, work.subject.actionId));
      const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
      if (!action || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND
        || action.paid || payload?.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent"
        || payload.binding === undefined || work.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })
        || !gateActionClaimable(action, now, skew)) continue;
      if ((work.startedBy.kind === "make_again" || action.studioWorkHandoff !== undefined) && studioReleaseScope(work, fence.epoch) === null
        && !await studioGateRetryAuthorizes(tx, address, action, work, fence.epoch, "studio")) continue;
    }
    if (work.kind === "read" && work.subject?.kind !== "gate") {
      if (env === null) continue;
      current ??= await gateEnvironmentCurrent(tx, address, env);
      if (!current || !await readInputsAccepted(env, work.stageId)) continue;
    }
    eligible = true;
  }
  return eligible;
}

async function pinClaimableStudioWork(rt: StudioRuntime, address: StudioAddress, taskFor: StudioAgentTaskLookup, expectedEpoch: string | null): Promise<boolean> {
  const env = await prepareAgentInputEnvironment(rt, address);
  return rt.db.transaction(async (tx) => {
    const [production, index, choice] = await Promise.all([
      tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
      readAgentWorkIndex(tx, address), readAgentExecutor(tx, address.accountId),
      assertStudioWorkActive(tx, address, expectedEpoch),
    ]);
    if (!production || !isStudioState(production.state) || production.status === "cancelled" || production.status === "completed" || choice.choice !== "studio") return false;
    const now = nowOf(rt);
    if (!await hasClaimableStudioWorkInTransaction(tx, address, index, taskFor, now, rt.maxClockSkewMs, env)) return false;
    const { prepareStudioOpenWork } = await import("./open-work-index.ts");
    const markOpen = await prepareStudioOpenWork(tx, address, now);
    assertStateMutationBudget(markOpen.documents);
    markOpen();
    return true;
  });
}

/** Requeue a held non-gate read only after every exact source remains current. */
async function resumeMediaReads(rt: StudioRuntime, address: StudioAddress, act: Extract<StudioAgentAct, { kind: "media_ready" }>, taskFor: StudioAgentTaskLookup, ports: StudioAgentWorkPorts, expectedEpoch: string | null, preview?: AgentPreviewCollector, scope?: StudioReplayScope): Promise<StudioAgentAdvanceResult> {
  const source = ports.reviewSource;
  const initial = await readAgentWorkIndex(rt.db, address);
  const records = await Promise.all(initial.open.filter((entry) => entry.kind === "read" && entry.state === "held").map((entry) => readAgentWork(rt.db, address, entry.workId)));
  const resumed: string[] = [];
  let dispatch = false;
  let capacity: number | undefined;
  let reviewBlocked = false;
  let mediaDisposition: StudioAgentMediaDisposition = "none";
  const release = preview !== undefined || expectedEpoch === null ? null : await readStudioReviewedRelease(rt.db, address, expectedEpoch);
  const medium = (await readStudioCommission(rt.db, address))?.medium ?? "picture";
  const executor = preview === undefined && expectedEpoch !== null ? (await readAgentExecutor(rt.db, address.accountId)).choice : null;
  for (const work of records) {
    if (!work || work.subject === null || work.subject.kind === "gate" || work.hold?.reason !== "binding_unavailable" ||
      work.hold.detail !== STUDIO_AGENT_REVIEW_NOT_READY || !workTaskEnabled(taskFor, work, medium)) continue;
    const heldMedia = work.hold.media;
    if (heldMedia && (heldMedia.failure !== null || heldMedia.stageId !== act.stageId || (heldMedia.version !== null && heldMedia.version !== act.version))) continue;
    if (preview === undefined && !heldReadMayRequeue(work, expectedEpoch, release, executor)) { reviewBlocked = true; mediaDisposition = "unverified"; continue; }
    if (scope !== undefined) {
      const choice = await readAgentExecutor(rt.db, address.accountId);
      if (!reviewedAgentWork(scope, work.workId, work.inputBindingDigest, choice.choice)) { reviewBlocked = true; mediaDisposition = "unverified"; continue; }
    }
    if (work.subject.kind === "revision") {
      const live = await currentRevisionMakers(rt.db, address, work);
      if (!live.current || live.makers.roles.has(work.role)) continue;
      if (live.makers.unknown !== null) { mediaDisposition = "unverified"; continue; }
    } else {
      const state = await readStageAgentState(rt.db, address, work.stageId);
      if (state.candidate?.state !== "current" || state.candidate.candidateId !== work.subject.candidateId || state.candidate.role === work.role) continue;
    }
    if (source === undefined) { mediaDisposition = "unverified"; continue; }
    let matched = false;
    let terminalFailure = false;
    const reviewSource: StudioAgentReviewSourcePort = async (runtime, target, input) => {
      if (preview === undefined) await assertStudioWorkActive(runtime.db, target, expectedEpoch);
      const result = await source(runtime, target, input);
      if (input.stageId === act.stageId && result.kind === "ready" && result.version === act.version) matched = true;
      if (input.stageId === act.stageId && result.kind === "failed" && result.version === act.version) terminalFailure = true;
      return result;
    };
    let assembled;
    try { assembled = await assembleAgentContext(rt, address, work, { reviewSource, ...(ports.readMediaMetadata === undefined ? {} : { readMediaMetadata: ports.readMediaMetadata }) }, preview === undefined ? { expectedEpoch } : undefined); }
    catch (error) {
      if (error instanceof StudioWorkStopped) throw error;
      if (error instanceof StateConflict && preview === undefined) { mediaDisposition = "unverified"; continue; }
      throw error;
    }
    if (assembled.kind !== "ready" || !matched) {
      if (!terminalFailure && (assembled.kind === "ready" || assembled.reason === "binding_unavailable")) mediaDisposition = "unverified";
      continue;
    }
    mediaDisposition = mergeMediaDisposition(mediaDisposition, "confirmed");
    const [env, commission] = await Promise.all([prepareEnvironment(rt, address), commissionOf(rt, address)]);
    if (studioDigest(env.source.source) !== studioDigest(assembled.sourceFence)) { mediaDisposition = "unverified"; continue; }
    const refs = [...assembled.parts.flatMap((part) => part.kind !== "text" && "rendition" in part ? [part.rendition] : []), ...assembled.evidence];
    const snapshots = await Promise.all(refs.map((ref) => studioReviewMediaFor(rt.db, address, ref.stageId, ref.version)));
    if (snapshots.some((snapshot, i) => {
      const ref = refs[i]!, selection = ref.rendition;
      return !matchesReviewRendition(ref, snapshot, selection.role === "item" || selection.role === "item-strip" ? assembled.items.get(selection.index) ?? null : null);
    })) { mediaDisposition = "unverified"; continue; }
    if (preview !== undefined) {
      const choice = await readAgentExecutor(rt.db, address.accountId);
      preview.effects.push(previewEffect(work, work.workId, "ready", choice.choice, { work, act, sourceFence: assembled.sourceFence, refs, snapshots }));
      continue;
    }
    const result = await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, expectedEpoch);
      await assertAgentReplayScope(tx, address, act, expectedEpoch, scope);
      const release = expectedEpoch === null ? null : await readStudioReviewedRelease(tx, address, expectedEpoch);
      const [index, open, choice, current, storedCommission, media] = await Promise.all([
        readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId),
        readAgentWork(tx, address, work.workId), tx.get(studioCommissionPath(address)),
        Promise.all(refs.map((ref) => studioReviewMediaFrom(tx, address, ref.stageId, ref.version))),
        activeProduction(tx, address), assertEnvironment(tx, address, env),
      ]);
      if (!current || canonicalStateJson(current) !== canonicalStateJson(work) ||
        (storedCommission === null ? null : studioDigest(storedCommission)) !== (commission?.digest ?? null) ||
        media.some((item, i) => !item || studioDigest(item) !== studioDigest(snapshots[i]))) return false;
      if (choice.choice === "studio" && isStudioEditorialStage(current.stageId) && !await hasFiniteStudioWorkBudget(tx, address, current)) return false;
      if (!heldReadMayRequeue(current, expectedEpoch, release, choice.choice) || !reviewedAgentWork(scope, current.workId, current.inputBindingDigest, choice.choice)) return "review" as const;
      if (current.subject?.kind === "revision") {
        const live = await currentRevisionMakers(tx, address, current);
        if (!live.current || live.makers.unknown !== null || live.makers.roles.has(current.role)) return false;
      } else if (current.subject?.kind === "candidate") {
        const state = await readStageAgentState(tx, address, current.stageId);
        if (state.candidate?.state !== "current" || state.candidate.candidateId !== current.subject.candidateId || state.candidate.role === current.role) return false;
      } else return false;
      const items = open.items.filter((item) => item.productionId !== address.productionId || item.workId !== current.workId);
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: [...items, { productionId: address.productionId, workId: current.workId }] });
      if (!agentWorkOpenFits(nextOpen)) return { capacity: open.items.length };
      const next = checkedWork({ ...current, state: "queued", hold: null, executor: null, lease: null, context: null, contextDigest: null, instructionsDigest: null, updatedAt: new Date(nowOf(rt)).toISOString() });
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((entry) => entry.workId === next.workId ? workEntry(next) : entry) });
      const { prepareStudioOpenWork } = await import("./open-work-index.ts");
      const markOpen = await prepareStudioOpenWork(tx, address, nowOf(rt));
      assertStateMutationBudget([next, nextIndex, nextOpen, ...markOpen.documents]);
      markOpen();
      tx.set(agentWorkPath(address, next.workId), next);
      tx.set(agentWorkIndexPath(address), nextIndex);
      tx.set(agentWorkOpenPath(address.accountId), nextOpen);
      return choice.choice === "studio" ? "studio" : "assistant";
    });
    if (result === false) mediaDisposition = "unverified";
    else if (result === "review") { reviewBlocked = true; mediaDisposition = "unverified"; }
    else if (typeof result === "object") capacity = result.capacity;
    else { resumed.push(work.workId); dispatch ||= result === "studio"; }
  }
  return { workIds: resumed, dispatch, mediaDisposition, ...(capacity !== undefined ? { capacity: { openWork: capacity }, incomplete: "capacity" as const } : reviewBlocked ? { incomplete: "review" as const } : {}) };
}

export async function advanceAgentWork(rt: StudioRuntime, address: StudioAddress, act: StudioAgentAct, taskFor: StudioAgentTaskLookup, ports: StudioAgentWorkPorts = {}, expectedEpoch?: string | null, scope?: StudioReplayScope): Promise<StudioAgentAdvanceResult> {
  if (!act || !["commission", "stage_call", "decision", "version", "make_again", "work_finished", "media_ready", "make_ready"].includes(act.kind)) return { workIds: [], dispatch: false };
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)) {
    if (expectedEpoch !== undefined) throw new StudioWorkStopped(fence);
    return { workIds: [], dispatch: false };
  }
  const resumed: StudioAgentAdvanceResult = act.kind === "media_ready" ? await resumeMediaReads(rt, address, act, taskFor, ports, fence.epoch, undefined, scope) : { workIds: [], dispatch: false };
  let result = await advanceAgentWorkOnce(rt, address, act, taskFor, ports, fence.epoch, undefined, scope);
  if (scope === undefined && result.capacity !== undefined && await pruneTerminalAgentWork(rt, address.accountId) > 0) {
    const next = await advanceAgentWorkOnce(rt, address, act, taskFor, ports, fence.epoch, undefined, scope);
    result = { ...next, workIds: [...new Set([...result.workIds, ...next.workIds])], dispatch: result.dispatch || next.dispatch };
  }
  result = {
    ...result, workIds: [...new Set([...resumed.workIds, ...result.workIds])], dispatch: resumed.dispatch || result.dispatch,
    ...(act.kind === "media_ready" ? { mediaDisposition: mergeMediaDisposition(resumed.mediaDisposition ?? "none", result.mediaDisposition ?? "none") } : {}),
    ...(resumed.incomplete === undefined ? {} : { incomplete: resumed.incomplete, capacity: resumed.capacity })
  };
  const existingPinned = result.existingPinned === true || (scope === undefined && act.kind !== "media_ready" && act.kind !== "make_ready" && !result.dispatch
    && await pinClaimableStudioWork(rt, address, taskFor, fence.epoch));
  return {
    ...result, ...(result.workIds.length > 0 ? { durablyQueued: true as const } : {}),
    ...(existingPinned ? { existingPinned: true as const } : {})
  };
}


interface LiveAgentGate {
  readonly action: Action;
  readonly payload: StudioGateActionPayload;
  readonly unit: StudioUnitRef;
}

function currentAgentGate(action: Action | null, actionId: string, address: StudioAddress, view: StudioProductionView): LiveAgentGate | null {
  if (action === null || action.id !== actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND
    || action.paid || (action.status !== "pending" && action.status !== "running")) return null;
  const payload = action.payload as unknown as StudioGateActionPayload | null;
  if (payload === null || payload.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent"
    || !engineGateSchema.safeParse(payload.gate).success || payload.binding === undefined) return null;
  const unit = view.evaluation?.units.find((entry) => entry.unit.id === payload.unitId && entry.unit.kind === payload.unitKind)?.unit;
  if (unit === undefined) return null;
  const live = studioGateBinding(view.state, unit, payload.gate, "agent");
  return live.ok && canonicalStateJson(live.binding) === canonicalStateJson(payload.binding) ? { action, payload, unit } : null;
}

function gateActionClaimable(action: Action, now: number, skew: number): boolean {
  return action.status === "pending"
    || (action.status === "running" && !action.paid && action.expiresAtMs !== null && action.expiresAtMs + skew <= now);
}

async function gateWorkOrigin(
  rt: StudioRuntime, address: StudioAddress, act: StudioAgentAct, env: PreparedEnvironment,
  view: StudioProductionView, commission: Awaited<ReturnType<typeof commissionOf>>, watchedWorks: Map<string, string>,
): Promise<StudioAgentWorkRecord["startedBy"] | null> {
  if (act.kind === "commission") return commission === null ? null
    : { kind: "commission", stageId: "brief", id: address.productionId, at: commission.at, person: commission.person };
  if (act.kind === "stage_call") {
    if (act.stageId === "shot-plan" && !await studioShotCallExecutorMatches(rt.db, address, act.callId, "follow-on")) return null;
    const binding = env.bindings.get(act.stageId);
    const call = binding === undefined ? null : stageCallState(env.calls.get(act.stageId) ?? [], binding.digest);
    return call?.id === act.callId ? { kind: "stage_call", stageId: act.stageId, id: call.id, at: call.createdAt, person: call.actor } : null;
  }
  if (act.kind === "decision") {
    const stage = env.stages.get(act.stageId);
    const decisions = view.review.versions.flatMap((entry) => entry.decisions).filter((decision) =>
      act.decisionIds.includes(decision.id) && decision.stage === stage?.decision?.humanStage
      && decision.actor.kind === "person" && view.review.head?.current[studioSubjectKey(decision.stage, decision.subject)] === decision.version);
    if (decisions.length === 0 || decisions.length !== act.decisionIds.length) return null;
    const decision = decisions.sort((a, b) => b.committedSequence - a.committedSequence)[0]!;
    return decision.actor.kind === "person" ? { kind: "decision", stageId: act.stageId, id: decision.id, at: decision.createdAt, person: decision.actor } : null;
  }
  if (act.kind === "version") {
    const artifact = await readStudioArtifact(rt.db, { ...address, artifactId: act.artifactId, revision: act.revision });
    if (!artifact || artifact.pointer.revision !== act.revision || artifact.revision.author.kind !== "person"
      || !env.stages.get(act.stageId)?.artifacts.patterns.some((pattern) => matches(act.artifactId, pattern))) return null;
    return { kind: "version", stageId: act.stageId, id: `${act.artifactId}/${act.revision}`, at: artifact.revision.createdAt, person: artifact.revision.author };
  }
  if (act.kind === "make_again" || act.kind === "work_finished") {
    if (!studioAgentWorkIdSchema.safeParse(act.workId).success) return null;
    const work = await readAgentWork(rt.db, address, act.workId);
    if (work === null || work.startedBy.person.kind !== "person") return null;
    if (act.kind === "make_again" ? work.stageId !== act.stageId || work.state !== "queued" || work.startedBy.kind !== "make_again"
      : work.state !== "done" || work.resultId === null) return null;
    watchedWorks.set(work.workId, studioDigest(work));
    return work.startedBy;
  }
  return null;
}


async function gateReviewSourcesReady(rt: StudioRuntime, address: StudioAddress, env: PreparedEnvironment, view: StudioProductionView, gate: LiveAgentGate, stage: StudioStageDefinition, ports: StudioAgentWorkPorts, act: StudioAgentAct | null, expectedEpoch: string | null, preview: boolean, signal: { unverified: boolean; confirmed: boolean }): Promise<boolean> {
  const nodes = studioAgentGateNodes(view.state, env.scope.medium, stage, gate.payload.gate, gate.unit.kind);
  if (nodes.length === 0) return false;
  let needsMedia = nodes.some((node) => node.media.some((kind) => kind !== "document"));
  const media = new Map<string, { readonly stageId: CreativeStation; readonly subject: Extract<NonNullable<StudioAgentWorkRecord["subject"]>, { readonly kind: "revision" }> }>();
  const registry = loadStudioStageRegistry();
  for (const node of nodes) for (const input of studioBoundInputs(view.state, node)) {
    const parsed = parseStudioSelector(input.selector);
    if (parsed.series || !Object.hasOwn(STUDIO_DEPENDENCY_GRAPH().artifactTypes, parsed.type)) continue;
    const resolved = resolveStudioSelector(view.state, input.selector, gate.unit.params);
    if ("unavailable" in resolved) { if (act?.kind === "media_ready") signal.unverified = true; return false; }
    for (const entry of resolved.entries) {
      const bound = studioEntrySnapshot(view.state, entry);
      const artifact = bound === undefined ? undefined : env.source.snapshots.find((item) => item.artifactId === bound.artifactId && item.revision === bound.revision && item.digest === bound.digest);
      if (artifact === undefined) { if (act?.kind === "media_ready") signal.unverified = true; return false; }
      if (artifact.content !== null) continue;
      needsMedia = true;
      const owner = studioAgentMediaOwner(registry, env.scope, node.station, artifact.artifactId);
      if (owner === null) { if (act?.kind === "media_ready") signal.unverified = true; return false; }
      const subject = { kind: "revision" as const, artifactId: artifact.artifactId, revision: artifact.revision, digest: artifact.digest };
      media.set(`${owner}:${studioDigest(subject)}`, { stageId: owner, subject });
    }
  }
  if (!needsMedia || act?.kind !== "media_ready" || media.size === 0) return false;
  const inputs = [...media.values()];
  const matching = inputs.filter((item) => item.stageId === act.stageId);
  if (matching.length === 0) return false;
  if (ports.reviewSource === undefined) { signal.unverified = true; return false; }
  let matched = false;
  for (const input of matching) {
    if (!preview) await assertStudioWorkActive(rt.db, address, expectedEpoch);
    const answer = await ports.reviewSource(rt, address, { ...input, version: act.version });
    if (answer.kind === "waiting") signal.unverified = true;
    if (answer.kind === "ready" && answer.version === act.version) matched = true;
  }
  if (!matched) return false;
  for (const input of inputs) {
    if (!preview) await assertStudioWorkActive(rt.db, address, expectedEpoch);
    const answer = await ports.reviewSource(rt, address, { ...input, version: null });
    if (answer.kind !== "ready" && answer.kind !== "no_source") {
      if (answer.kind === "waiting") signal.unverified = true;
      return false;
    }
  }
  signal.confirmed = true;
  return true;
}

async function advanceAgentGateWorkOnce(rt: StudioRuntime, address: StudioAddress, act: StudioAgentAct | null, taskFor: StudioAgentTaskLookup, ports: StudioAgentWorkPorts, expectedEpoch: string | null, preview?: AgentPreviewCollector, scope?: StudioReplayScope, hypothetical?: StudioHypotheticalCall): Promise<StudioAgentAdvanceResult> {
  const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || production.status === "cancelled" || production.status === "completed") return { workIds: [], dispatch: false };
  const [prepared, commission, observedIndex, actions] = await Promise.all([
    prepareEnvironment(rt, address), commissionOf(rt, address), readAgentWorkIndex(rt.db, address), outstandingStudioActions(rt.db, address),
  ]);
  const env = hypothetical === undefined ? prepared : await withHypotheticalCall(rt, address, prepared, hypothetical);
  const view = await env.source.productionView();
  const watchedWorks = new Map<string, string>();
  let startedBy: StudioAgentWorkRecord["startedBy"] | null = null;
  try {
    startedBy = act === null ? null : await gateWorkOrigin(rt, address, act, env, view, commission, watchedWorks);
    if (preview !== undefined) preview.gateOrigin = startedBy === null ? "none" : "valid";
  } catch (error) {
    if (preview === undefined || !(error instanceof StateValueIntegrityError)) throw error;
    preview.gateOrigin = "unresolved";
  }
  const current = await Promise.all(observedIndex.open.map((entry) => readAgentWork(rt.db, address, entry.workId)));
  const observedActions = new Map<string, Action | null>(actions.map((action) => [action.id, action]));
  for (const work of current) {
    if (work === null) throw new StateValueIntegrityError("agent work index names a missing record");
    watchedWorks.set(work.workId, studioDigest(work));
    if (work.subject?.kind === "gate" && !observedActions.has(work.subject.actionId)) {
      observedActions.set(work.subject.actionId, await rt.db.get<Action>(hostedActionPath(address.accountId, work.subject.actionId)));
    }
  }
  const gates = new Map<string, { readonly gate: LiveAgentGate; readonly stage: StudioStageDefinition; readonly role: StudioAgentWorkRecord["role"]; readonly eligible: boolean; readonly unresolved: boolean; readonly ready: boolean }>();
  const provenance = new Map<string, string>();
  const now = nowOf(rt);
  const mediaSignal = { unverified: false, confirmed: false };
  const scopeChoice = scope === undefined ? null : (await readAgentExecutor(rt.db, address.accountId)).choice;
  const previewRelease = preview !== undefined || expectedEpoch === null ? null : await readStudioReviewedRelease(rt.db, address, expectedEpoch);
  let preparationBlocked = false;
  const at = new Date(now).toISOString();
  for (const action of actions) {
    const gate = currentAgentGate(action, action.id, address, view);
    if (gate === null) {
      const payload = action.payload as unknown as StudioGateActionPayload | null;
      if (preview !== undefined && action.kind === STUDIO_GATE_ACTION_KIND && payload?.format === STUDIO_GATE_ACTION_FORMAT && payload.authority === "agent") {
        preview.effects.push({ workId: null, inputBindingDigest: null, actionId: action.id, state: payload.binding !== undefined && engineGateSchema.safeParse(payload.gate).success ? "blocked" : "orphan", executor: null, operationClass: null, stationId: null, evidence: { action, act } });
      }
      continue;
    }
    if (preview === undefined && scope === undefined && expectedEpoch !== null && studioReleaseScope(action, expectedEpoch) !== null) continue;
    const match = selectGateReader(view.state, env.scope, env.stages.values(), env.notApplicable, gate.payload.gate, gate.unit.kind, taskFor);
    if (match === null) {
      if (preview !== undefined) preview.effects.push({ workId: null, inputBindingDigest: null, actionId: action.id, state: "orphan", executor: null, operationClass: null, stationId: null, evidence: { action, act } });
      continue;
    }
    const rows = await gateSourceRows(rt, address, env, view, { gate: gate.payload.gate, unit: gate.unit }, match.stage);
    const makers = await agentRowsMakers(rt.db, address.accountId, rows);
    mergeProvenance(provenance, makers.fences);
    const eligible = makers.unknown === null && !makers.roles.has(match.role);
    const waitingRecords = current.filter((work): work is StudioAgentWorkRecord => work?.subject?.kind === "gate" && work.subject.actionId === action.id
      && work.stageId === match.stage.id && work.role === match.role && ((work.state === "held" && work.hold?.reason === "binding_unavailable")
        || (act?.kind === "media_ready" && (work.state === "queued" || work.state === "running"))));
    const waiting = waitingRecords.some((work) => (preview !== undefined || agentWorkMayRequeue(work, expectedEpoch, previewRelease))
      && reviewedAgentWork(scope, work.workId, work.inputBindingDigest, scopeChoice));
    if (waitingRecords.some((work) => (preview === undefined && !agentWorkMayRequeue(work, expectedEpoch, previewRelease))
      || !reviewedAgentWork(scope, work.workId, work.inputBindingDigest, scopeChoice))) preparationBlocked = true;
    const sourceReady = eligible && waiting
      && await gateReviewSourcesReady(rt, address, env, view, gate, match.stage, ports, act, expectedEpoch, preview !== undefined, mediaSignal);
    if (sourceReady && !gateActionClaimable(action, now, rt.maxClockSkewMs) && act?.kind === "media_ready") mediaSignal.unverified = true;
    const ready = sourceReady && gateActionClaimable(action, now, rt.maxClockSkewMs);
    gates.set(action.id, { gate, ...match, eligible, unresolved: makers.unknown !== null, ready });
  }
  const proposals: NewWork[] = startedBy === null ? [] : [...gates.values()].filter((gate) => gate.eligible).map(({ gate, stage, role }) => ({
    stageId: stage.id, role, kind: "read", startedBy, bases: [], from: null, subject: { kind: "gate", actionId: gate.action.id },
    noteIds: [], notesStageId: null, inputBindingDigest: studioDigest({ actionId: gate.action.id, binding: gate.payload.binding }), attempt: 1,
  }));
  if (preview !== undefined) {
    const choice = await readAgentExecutor(rt.db, address.accountId);
    for (const [actionId, selected] of gates) {
      const links = current.filter((work) => work?.subject?.kind === "gate" && work.subject.actionId === actionId);
      const linked = links[0] ?? null;
      for (const expiry of [selected.gate.action.expiresAtMs, linked?.lease?.expiresAtMs ?? null]) {
        if (expiry === null) continue;
        for (const at of [expiry - rt.maxClockSkewMs, expiry + rt.maxClockSkewMs]) {
          preview.deadlines.push({ at, passed: now >= at });
        }
      }
      const evidence = { action: selected.gate.action, binding: selected.gate.payload.binding, role: selected.role, work: linked, act };
      const shape = { stageId: selected.stage.id, kind: "read" as const, subject: { kind: "gate" as const, actionId }, inputBindingDigest: linked?.inputBindingDigest ?? null };
      if (links.length > 1 || (linked !== null && (linked.stageId !== selected.stage.id || linked.role !== selected.role
        || linked.inputBindingDigest !== studioDigest({ actionId, binding: selected.gate.payload.binding })))) {
        preview.effects.push(previewEffect(shape, linked?.workId ?? null, "orphan", null, evidence));
      } else if (!selected.eligible) {
        preview.effects.push(previewEffect(shape, linked?.workId ?? null, selected.unresolved ? "orphan" : "blocked", null, evidence));
      } else if (linked === null) {
        const proposal = proposals.find((item) => item.subject?.kind === "gate" && item.subject.actionId === actionId);
        const binding = studioDigest({ actionId, binding: selected.gate.payload.binding });
        const approval = act === null && selected.gate.action.status === "pending"
          && selected.gate.action.owner === null && selected.gate.action.claimId === null && selected.gate.action.expiresAtMs === null
          && selected.gate.action.studioWorkHandoff === undefined
          && typeof selected.gate.action.fingerprint === "string" && selected.gate.action.fingerprint.length > 0
          && Buffer.byteLength(selected.gate.action.fingerprint, "utf8") <= 500
          ? { stageId: selected.stage.id, role: selected.role } : null;
        const id = proposal
          ? studioAgentWorkId(address.productionId, proposal.stageId, proposal.kind, proposal.role, proposal.inputBindingDigest, proposal.attempt)
          : approval === null ? null : studioAgentWorkId(address.productionId, approval.stageId, "read", approval.role, binding, 1);
        const conflictingLink = approval !== null && selected.gate.action.studioWorkId !== undefined && selected.gate.action.studioWorkId !== id;
        if ((id !== null && await readAgentWork(rt.db, address, id) !== null) || conflictingLink) {
          preview.effects.push(previewEffect(shape, id, "orphan", null, evidence));
        } else if (approval !== null && id !== null) {
          preview.effects.push({ ...previewEffect({ ...shape, inputBindingDigest: binding }, id, "ready", choice.choice, evidence), approval });
        } else {
          preview.effects.push(previewEffect(proposal ?? shape, id, proposal && act?.kind !== "media_ready" ? "ready" : "orphan", proposal ? choice.choice : null, evidence));
        }
      } else if (linked.state === "held" || linked.state === "unusable") {
        const media = linked.hold?.media;
        const matchesEvent = act?.kind === "media_ready" && (media === undefined || (media.failure === null && media.stageId === act.stageId && (media.version === null || media.version === act.version) && currentMediaVersion(env, act.stageId) === act.version));
        const state = matchesEvent && selected.ready ? "ready" : matchesEvent && ports.reviewSource === undefined ? "orphan" : "blocked";
        preview.effects.push(previewEffect(shape, linked.workId, state, state === "ready" ? choice.choice : null, evidence));
      } else {
        const executor = effectiveAgentExecutor(linked, choice.choice, now, rt.maxClockSkewMs);
        const claimable = gateActionClaimable(selected.gate.action, now, rt.maxClockSkewMs)
          && (linked.state === "queued" || (linked.state === "running" && linked.lease !== null && linked.lease.expiresAtMs + rt.maxClockSkewMs <= now));
        const state = claimable ? "ready" : "waiting";
        preview.effects.push(previewEffect(shape, linked.workId, executor === null ? "orphan" : state, executor, evidence));
      }
    }
    return { workIds: [], dispatch: false };
  }
  if (act === null) throw new StateConflict("agent act required");
  if (act.kind === "media_ready" && ![...gates.values()].some((gate) => gate.ready)) {
    return { workIds: [], dispatch: false, mediaDisposition: mediaSignal.unverified ? "unverified" : mediaSignal.confirmed ? "confirmed" : "none", ...(preparationBlocked ? { incomplete: "review" as const } : {}) };
  }
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    await assertAgentReplayScope(tx, address, act, expectedEpoch, scope);
    const release = expectedEpoch === null ? null : await readStudioReviewedRelease(tx, address, expectedEpoch);
    const [index, open, choice] = await Promise.all([
      readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId),
      activeProduction(tx, address), assertEnvironment(tx, address, env),
    ]);
    if (act.kind === "stage_call" && act.stageId === "shot-plan" && !await studioShotCallExecutorMatches(tx, address, act.callId, "follow-on", choice)) {
      throw new StudioProductionWaiting();
    }
    if (canonicalStateJson(index) !== canonicalStateJson(observedIndex)) throw new StateConflict("view_changed");
    const storedCommission = await tx.get(studioCommissionPath(address));
    if ((storedCommission === null ? null : studioDigest(storedCommission)) !== (commission?.digest ?? null)) throw new StateConflict("view_changed");
    for (const [id, digest] of watchedWorks) if (studioDigest(await tx.get(agentWorkPath(address, id))) !== digest) throw new StateConflict("view_changed");
    for (const [id, action] of observedActions) {
      if (canonicalStateJson(await tx.get(hostedActionPath(address.accountId, id))) !== canonicalStateJson(action)) throw new StateConflict("view_changed");
    }
    for (const [path, digest] of provenance) if (studioDigest(await tx.get(path)) !== digest) throw new StateConflict("view_changed");
    const ids = proposals.map((proposal) => studioAgentWorkId(address.productionId, proposal.stageId, proposal.kind, proposal.role, proposal.inputBindingDigest, proposal.attempt));
    const existing = await Promise.all(ids.map((id) => readAgentWork(tx, address, id)));
    // As above, prepare the shared discovery writer before any transaction writes.
    const { prepareStudioOpenWork } = await import("./open-work-index.ts");
    const markOpen = await prepareStudioOpenWork(tx, address, now);
    const changes: StudioAgentWorkRecord[] = [];
    let nextOpen = [...index.open];
    let accountItems = [...open.items];
    const queued: string[] = [];
    let reviewBlocked = preparationBlocked;
    const holdNew = scope === undefined && expectedEpoch !== null;
    let heldCreated = false;
    const existingPinned = current.some((work) => {
      if (!work || work.subject?.kind !== "gate" || (work.state !== "queued" && work.state !== "running")) return false;
      const selected = gates.get(work.subject.actionId);
      if (!selected || !selected.eligible || selected.stage.id !== work.stageId || selected.role !== work.role || (act.kind === "media_ready" && !selected.ready)) return false;
      const executor = effectiveAgentExecutor(work, choice.choice, now, rt.maxClockSkewMs);
      if (executor === null || agentWorkAuthority(work, expectedEpoch, executor, release) === null || (scope !== undefined
        && (work.inputBindingDigest !== studioDigest({ actionId: work.subject.actionId, binding: selected.gate.payload.binding })
          || !reviewedAgentWork(scope, work.workId, work.inputBindingDigest, executor)))) {
        reviewBlocked = true;
        return false;
      }
      if (!open.items.some((item) => item.productionId === address.productionId && item.workId === work.workId)) throw new StateValueIntegrityError("agent work indexes disagree");
      return true;
    });
    let full = false;
    let capacity = false;
    const stageChange = (work: StudioAgentWorkRecord, entries: typeof nextOpen, items: typeof accountItems): "applied" | "batch" | "capacity" => {
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: entries });
      const nextAccount = studioAgentWorkOpenSchema.parse({ ...open, items });
      if (!agentWorkOpenFits(nextAccount)) return "capacity";
      if (changes.length + 3 + markOpen.documents.length > STATE_MUTATION_MAX_DOCUMENTS) return "batch";
      try { assertStateMutationBudget([nextIndex, nextAccount, ...changes, work, ...markOpen.documents]); }
      catch (error) {
        if (changes.length > 0 && error instanceof StateValueIntegrityError && error.message.startsWith("state mutation exceeds")) return "batch";
        throw error;
      }
      changes.push(work); nextOpen = entries; accountItems = items;
      return "applied";
    };
    for (const work of current) {
      if (work === null) throw new StateValueIntegrityError("agent work index names a missing record");
      const task = checkedTask(taskFor, work.stageId, env.scope.medium);
      const obsoleteMake = work.kind === "make" && task?.make?.returns === "read" && task.make.gate;
      const staleGate = work.subject?.kind === "gate" && currentAgentGate(observedActions.get(work.subject.actionId) ?? null, work.subject.actionId, address, view) === null;
      if (!obsoleteMake && !staleGate) continue;
      if (!agentWorkMayRequeue(work, expectedEpoch, release) || !reviewedAgentWork(scope, work.workId, work.inputBindingDigest, effectiveAgentExecutor(work, choice.choice, now, rt.maxClockSkewMs))) continue;
      const stopped = checkedWork({ ...work, state: "superseded", lease: null, hold: null, updatedAt: at });
      const result = stageChange(stopped, nextOpen.filter((entry) => entry.workId !== work.workId), accountItems.filter((entry) => entry.productionId !== address.productionId || entry.workId !== work.workId));
      if (result !== "applied") { full = result === "batch"; capacity = result === "capacity"; break; }
    }
    if (!full && !capacity) for (const work of current) {
      if (work?.subject?.kind !== "gate" || work.state !== "held" || work.hold?.reason !== "binding_unavailable") continue;
      const media = work.hold.media;
      const moved = media?.version != null && currentMediaVersion(env, media.stageId) !== media.version;
      const readyEvent = act.kind === "media_ready" && (media === undefined || (media.failure === null && media.stageId === act.stageId && (media.version === null || media.version === act.version) && currentMediaVersion(env, act.stageId) === act.version));
      if (!moved && !readyEvent) continue;
      const gate = gates.get(work.subject.actionId);
      if (!gate || !gate.eligible || (!moved && !gate.ready) || gate.stage.id !== work.stageId || gate.role !== work.role || !nextOpen.some((entry) => entry.workId === work.workId)) continue;
      if (choice.choice === "studio" && isStudioEditorialStage(work.stageId) && !await hasFiniteStudioWorkBudget(tx, address, work)) continue;
      if (!heldReadMayRequeue(work, expectedEpoch, release, choice.choice) || !reviewedAgentWork(scope, work.workId, work.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
      const resumed = checkedWork({ ...work, state: "queued", hold: null, executor: null, lease: null, context: null, contextDigest: null, instructionsDigest: null, updatedAt: at });
      const items = accountItems.filter((entry) => entry.productionId !== address.productionId || entry.workId !== work.workId);
      const result = stageChange(resumed, nextOpen.map((entry) => entry.workId === work.workId ? workEntry(resumed) : entry), [...items, { productionId: address.productionId, workId: work.workId }]);
      if (result !== "applied") { full = result === "batch"; capacity = result === "capacity"; break; }
      queued.push(work.workId);
    }
    if (!full && !capacity) for (let index = 0; index < proposals.length; index++) {
      const proposal = proposals[index]!;
      const id = ids[index]!;
      const priceHeld = current.find((work) => work?.subject?.kind === "gate" && proposal.subject?.kind === "gate"
        && work.subject.actionId === proposal.subject.actionId && work.state === "held" && work.hold?.detail === STUDIO_EDITORIAL_PRICE_LINE);
      if (priceHeld && nextOpen.some((entry) => entry.workId === priceHeld.workId)) {
        if (choice.choice === "studio" && !await hasFiniteStudioWorkBudget(tx, address, proposal)) continue;
        if (!agentWorkMayRequeue(priceHeld, expectedEpoch, release) || !reviewedAgentWork(scope, priceHeld.workId, priceHeld.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
        const { budgetId: _oldBudget, ...previous } = priceHeld;
        const resumed = checkedWork({ ...previous, ...proposal, state: "queued", hold: null, executor: null, lease: null, updatedAt: at });
        const result = stageChange(resumed, nextOpen.map((entry) => entry.workId === priceHeld.workId ? workEntry(resumed) : entry), [...accountItems, { productionId: address.productionId, workId: priceHeld.workId }]);
        if (result !== "applied") { full = result === "batch"; capacity = result === "capacity"; break; }
        queued.push(priceHeld.workId);
        continue;
      }
      if (existing[index] !== null || current.some((work) => work?.subject?.kind === "gate"
        && proposal.subject?.kind === "gate" && work.subject.actionId === proposal.subject.actionId
        && nextOpen.some((entry) => entry.workId === work.workId))) continue;
      if (!reviewedAgentWork(scope, id, proposal.inputBindingDigest, choice.choice)) { reviewBlocked = true; continue; }
      const withoutPrice = choice.choice === "studio" && isStudioEditorialStage(proposal.stageId) && !await hasFiniteStudioWorkBudget(tx, address, proposal);
      const work = checkedWork({
        schemaVersion: 1, format: STUDIO_AGENT_WORK_FORMAT, workId: id, productionId: address.productionId, ...proposal, authorizedEpoch: expectedEpoch, ...(scope !== undefined ? { releaseHoldId: scope.release.holdId } : holdNew ? { releaseHoldId: expectedEpoch } : {}),
        executor: null, instructionsDigest: null, contextDigest: null, context: null, state: withoutPrice ? "held" : "queued",
        hold: withoutPrice ? { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE } : null, lease: null,
        operationIds: [], resultId: null, createdAt: at, updatedAt: at
      });
      const result = stageChange(work, [...nextOpen, workEntry(work)], withoutPrice ? accountItems : [...accountItems, { productionId: address.productionId, workId: id }]);
      if (result !== "applied") { full = result === "batch"; capacity = result === "capacity"; break; }
      if (withoutPrice) continue;
      if (holdNew) { heldCreated = true; reviewBlocked = true; }
      else queued.push(id);
    }
    const pin = queued.length > 0 || existingPinned || heldCreated;
    if (changes.length > 0) {
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: nextOpen });
      const nextAccount = studioAgentWorkOpenSchema.parse({ ...open, items: accountItems });
      assertStateMutationBudget([nextIndex, nextAccount, ...changes, ...(pin ? markOpen.documents : [])]);
      if (pin) markOpen();
      tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextAccount);
      for (const work of changes) tx.set(agentWorkPath(address, work.workId), work);
    } else if (pin) {
      assertStateMutationBudget(markOpen.documents);
      markOpen();
    }
    return { workIds: queued, dispatch: queued.length > 0 && choice.choice === "studio", ...(act.kind === "media_ready" ? { mediaDisposition: mediaSignal.unverified ? "unverified" as const : mediaSignal.confirmed ? "confirmed" as const : "none" as const } : {}), ...(existingPinned ? { existingPinned: true as const } : {}), ...(capacity ? { capacity: { openWork: accountItems.length }, incomplete: "capacity" as const } : full ? { incomplete: "batch" as const } : reviewBlocked ? { incomplete: "review" as const } : {}) };
  });
}

/** Record all mutable reads without allowing preview code to write. */
function observeAgentPreview(rt: StudioRuntime, address: StudioAddress): { readonly runtime: StudioRuntime; readonly observed: Map<string, string> } {
  const observed = new Map<string, string>();
  const db: StateDatabase = {
    async get<T>(path: string): Promise<T | null> {
      const value = await rt.db.get<T>(path);
      const digest = studioDigest(value);
      const previous = observed.get(path);
      if (previous !== undefined && previous !== digest) throw new StateConflict("view_changed");
      observed.set(path, digest);
      return value;
    },
    async listActions(accountKey, productionId) {
      const actions = await rt.db.listActions(accountKey, productionId);
      for (const action of actions) {
        if (action.productionId !== address.productionId) throw new StateConflict("view_changed");
        const current = await db.get<Action>(hostedActionPath(address.accountId, action.id));
        if (studioDigest(current) !== studioDigest(action)) throw new StateConflict("view_changed");
      }
      return actions;
    },
    async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
      // Read-only helper transactions participate in the recorded read set.
      // The release transaction later revalidates every observed value.
      const refuse = () => { throw new StateConflict("preview cannot write"); };
      return body({ get: <V>(path: string) => db.get<V>(path), create: refuse, set: refuse, delete: refuse });
    },
  };
  // The preview's source port must be a database-only selector. Do not expose
  // the media store, which could otherwise read GCS while preparing a preview.
  studioRecordingsThrough(db, rt.db);
  const { media: _media, ...withoutMedia } = rt;
  const runtime: StudioRuntime = { ...withoutMedia, db };
  return { runtime, observed };
}

/**
 * Reuse the producer's preparation without invoking its write transaction.
 * Each mutable read is compared again by the caller's release transaction.
 */
export async function prepareStudioAgentContinuation(
  rt: StudioRuntime, address: StudioAddress, act: StudioAgentAct | null, taskFor: StudioAgentTaskLookup, _ports: StudioAgentWorkPorts = {},
): Promise<StudioAgentContinuationPreview> {
  const { runtime, observed } = observeAgentPreview(rt, address);
  const db = runtime.db;
  const collector: AgentPreviewCollector = { effects: [], deadlines: [], gateOrigin: "none" };
  await Promise.all([
    readAgentExecutor(db, address.accountId), readAgentWorkOpen(db, address.accountId),
    db.get(hostedProductionPath(address.accountId, address.productionId)),
  ]);
  const previewPorts: StudioAgentWorkPorts = {
    reviewSource: (current, target, input) => readStudioAgentReviewSource(current, target, input, "state"),
    readMediaMetadata: (target, digest) => studioGrantedMediaFrom(db, target, digest, true),
  };
  if (act?.kind === "media_ready") await resumeMediaReads(runtime, address, act, taskFor, previewPorts, null, collector);
  if (act !== null) await advanceAgentWorkOnce(runtime, address, act, taskFor, previewPorts, null, collector);
  await advanceAgentGateWorkOnce(runtime, address, act, taskFor, previewPorts, null, collector);
  const evidence = [...observed].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path));
  return {
    effects: collector.effects,
    gateOrigin: collector.gateOrigin,
    evidence,
    async revalidate(reader) {
      const now = nowOf(rt);
      if (collector.deadlines.some((deadline) => (now >= deadline.at) !== deadline.passed)) return false;
      for (const item of evidence) if (studioDigest(await reader.get(item.path)) !== item.digest) return false;
      return true;
    },
  };
}

/** One piece of hosted agent work a stage call would start, with the operation it is billed as. */
export interface StudioCallAgentStart {
  readonly stageId: CreativeStation;
  readonly kind: "make" | "revise" | "read";
  readonly role: StudioAgentWorkRecord["role"];
  /** A read of a plan gate, linked to its gate action, and not of a document or a candidate. */
  readonly gate: boolean;
  readonly operationClass: "agent-authoring" | "model-review";
  /**
   * Whether admission debits THIS call's budget for this work (`studioWorkBilledTo`): only billed work is part of the price the call
   * shows. Work of an earlier call (a candidate review that inherited its budget) or of none is not. Work that is not billed (a read of something the owner wrote) still spends on the production's budget, so the check on
   * who may authorize a start counts every start.
   */
  readonly billed: boolean;
}

/** The two shapes of a maker effect's evidence: a newly proposed piece of work, or the requeue of work that already exists (`{ work, act, moved, media }`). */
type StudioAgentEffectEvidence =
  | (Pick<StudioAgentWorkRecord, "stageId" | "kind" | "role" | "startedBy"> & { readonly budgetId?: string })
  | { readonly work: Pick<StudioAgentWorkRecord, "stageId" | "kind" | "role" | "startedBy" | "budgetId"> };

/** One maker effect as a start of paid work, whether it proposes new work or requeues held work; null where nothing the studio spends on starts. */
export function studioAgentStartOfEffect(effect: Pick<StudioAgentContinuationEffect, "operationClass" | "evidence">, callBudgetId: string): StudioCallAgentStart | null {
  if (effect.operationClass === null) return null;
  const evidence = effect.evidence as StudioAgentEffectEvidence;
  const record = "work" in evidence ? evidence.work : evidence;
  return { stageId: record.stageId, kind: record.kind, role: record.role, gate: false, operationClass: effect.operationClass, billed: studioWorkBilledTo(record, callBudgetId) };
}

export interface StudioCallAgentPreview {
  readonly starts: readonly StudioCallAgentStart[];
  /** Work the call may start whose inputs could not be resolved before it runs: it cannot be bounded. */
  readonly unresolved: boolean;
  /** Claim and lease boundaries observed by both preview passes. */
  readonly deadlines: readonly StudioAgentPreviewDeadline[];
}

/**
 * The hosted agent work a stage call would start, found by the rules that start it: the engine's own makers, revisions and
 * reads for the call as if recorded, and the gate reads the same call links (the live after-act runs both), with nothing
 * written. Work that already exists is not repeated, as it is not in the real pass. An assistant-executed effect has no
 * operation class: only the studio's own work spends.
 */
export async function previewStudioCallAgentWork(rt: StudioRuntime, address: StudioAddress, hypothetical: StudioHypotheticalCall, taskFor: StudioAgentTaskLookup): Promise<StudioCallAgentPreview> {
  const { runtime } = observeAgentPreview(rt, address);
  const makers: AgentPreviewCollector = { effects: [], deadlines: [], gateOrigin: "none" };
  const gates: AgentPreviewCollector = { effects: [], deadlines: [], gateOrigin: "none" };
  const previewPorts: StudioAgentWorkPorts = {
    reviewSource: (current, target, input) => readStudioAgentReviewSource(current, target, input, "state"),
    readMediaMetadata: (target, digest) => studioGrantedMediaFrom(runtime.db, target, digest, true),
  };
  const act: StudioAgentAct = { kind: "stage_call", stageId: hypothetical.stageId, callId: STUDIO_HYPOTHETICAL_CALL_ID };
  let unresolved = false;
  try {
    await advanceAgentWorkOnce(runtime, address, act, taskFor, previewPorts, null, makers, undefined, hypothetical);
    await advanceAgentGateWorkOnce(runtime, address, act, taskFor, previewPorts, null, gates, undefined, hypothetical);
  } catch (error) {
    // Work whose inputs cannot be resolved now (a gate's maker source, a task, a record) is resolved only when it runs: say so
    // instead of pricing it as nothing.
    if (!(error instanceof StateValueIntegrityError)) throw error;
    unresolved = true;
  }
  if (gates.gateOrigin === "unresolved") unresolved = true;
  const starts: StudioCallAgentStart[] = [];
  for (const effect of makers.effects) {
    const start = studioAgentStartOfEffect(effect, studioCallBudgetId("stage_call", STUDIO_HYPOTHETICAL_CALL_ID));
    if (start !== null) starts.push(start);
  }
  for (const effect of gates.effects) {
    // A gate effect with linked work is work that already exists; only an unlinked gate is a new read.
    const evidence = effect.evidence as { readonly work?: unknown; readonly role?: StudioAgentWorkRecord["role"] };
    if (effect.operationClass === null || effect.state !== "ready" || effect.stationId === null || evidence.work !== null || evidence.role === undefined) continue;
    starts.push({ stageId: effect.stationId, kind: "read", role: evidence.role, gate: true, operationClass: effect.operationClass, billed: true });
  }
  return { starts, unresolved, deadlines: [...makers.deadlines, ...gates.deadlines] };
}

/** Resolve prospective gate makers without constructing an action or writing a plan. */
export async function prepareStudioAgentGateProvenance(rt: StudioRuntime, address: StudioAddress, input: {
  readonly gate: StudioGateActionPayload["gate"];
  readonly unit: StudioUnitRef;
  readonly stageId: CreativeStation;
  readonly role: StudioAgentWorkRecord["role"];
  readonly compiledPlanWillChange?: boolean;
}): Promise<{
  readonly state: "eligible" | "self" | "unknown";
  readonly evidence: readonly { readonly path: string; readonly digest: string }[];
  revalidate(reader: StudioReader): Promise<boolean>;
}> {
  const { runtime, observed } = observeAgentPreview(rt, address);
  const env = await prepareEnvironment(runtime, address);
  const view = await env.source.productionView();
  const stage = env.stages.get(input.stageId);
  let state: "eligible" | "self" | "unknown" = "unknown";
  if (stage !== undefined && !env.notApplicable.has(stage.id)
    && (!input.compiledPlanWillChange || (input.gate === "plan" && input.unit.kind === "intent"))) {
    try {
      const rows = await gateSourceRows(runtime, address, env, view, { gate: input.gate, unit: input.unit }, stage, input.compiledPlanWillChange === true);
      const makers = await agentRowsMakers(runtime.db, address.accountId, rows);
      state = makers.unknown !== null ? "unknown" : makers.roles.has(input.role) ? "self" : "eligible";
    } catch (error) {
      if (!(error instanceof StateValueIntegrityError)) throw error;
    }
  }
  const evidence = [...observed].map(([path, digest]) => ({ path, digest })).sort((a, b) => a.path.localeCompare(b.path));
  return {
    state, evidence,
    async revalidate(reader) {
      for (const item of evidence) if (studioDigest(await reader.get(item.path)) !== item.digest) return false;
      return true;
    },
  };
}

/** Gate work is admitted after the controllers have enqueued their unpaid actions. */
export async function advanceAgentGateWork(rt: StudioRuntime, address: StudioAddress, act: StudioAgentAct, taskFor: StudioAgentTaskLookup, ports: StudioAgentWorkPorts = {}, expectedEpoch?: string | null, scope?: StudioReplayScope): Promise<StudioAgentAdvanceResult> {
  if (!act || !["commission", "stage_call", "decision", "version", "make_again", "work_finished", "media_ready"].includes(act.kind)) return { workIds: [], dispatch: false };
  const fence = await readStudioWorkFence(rt.db, address);
  if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)) {
    if (expectedEpoch !== undefined) throw new StudioWorkStopped(fence);
    return { workIds: [], dispatch: false };
  }
  let result = await advanceAgentGateWorkOnce(rt, address, act, taskFor, ports, fence.epoch, undefined, scope);
  if (scope === undefined && result.capacity !== undefined && await pruneTerminalAgentWork(rt, address.accountId) > 0) {
    const next = await advanceAgentGateWorkOnce(rt, address, act, taskFor, ports, fence.epoch, undefined, scope);
    result = { ...next, workIds: [...new Set([...result.workIds, ...next.workIds])], dispatch: result.dispatch || next.dispatch };
  }
  const existingPinned = result.existingPinned === true || (scope === undefined && act.kind !== "media_ready" && !result.dispatch
    && await pinClaimableStudioWork(rt, address, taskFor, fence.epoch));
  return {
    ...result, ...(result.workIds.length > 0 ? { durablyQueued: true as const } : {}),
    ...(existingPinned ? { existingPinned: true as const } : {})
  };
}

export async function claimAgentWork(rt: StudioRuntime, address: StudioAddress, input: { readonly workId: string; readonly owner: string; readonly runner?: AgentRunnerLease; readonly taskFor: StudioAgentTaskLookup; readonly expectedWorkEpoch?: string | null; readonly authority?: (tx: StateTransaction) => Promise<void> }): Promise<StudioAgentWorkRecord | null> {
  const initialFence = await readStudioWorkFence(rt.db, address);
  if (initialFence.state !== "active" || (input.expectedWorkEpoch !== undefined && input.expectedWorkEpoch !== initialFence.epoch) || (input.runner !== undefined && (input.runner.workEpoch ?? null) !== initialFence.epoch)) return null;
  const before = await readAgentWork(rt.db, address, input.workId);
  if (before === null) return null;
  const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
  if (production === null || production.status === "cancelled" || production.status === "completed") {
    await closeProductionAgentWork(rt, address, { expectedEpoch: initialFence.epoch, ...(input.authority === undefined ? {} : { authority: input.authority }) });
    return null;
  }
  // A malformed revision pointer fails the claim before its inputs are read, as it did before inputs were checked.
  if (before.kind === "read" && before.subject?.kind === "revision") await currentRevisionMakers(rt.db, address, before);
  const env = before.kind === "make" || before.kind === "read" ? await prepareEnvironment(rt, address) : null;
  const commission = before.kind === "make" ? await commissionOf(rt, address) : null;
  const gateView = env !== null && before.subject?.kind === "gate" ? await env.source.productionView() : null;
  let gateRows: readonly StudioMakerRow[] | null = null;
  if (env !== null && gateView !== null && before.subject?.kind === "gate") {
    const gate = currentAgentGate(await rt.db.get<Action>(hostedActionPath(address.accountId, before.subject.actionId)), before.subject.actionId, address, gateView);
    const stage = env.stages.get(before.stageId);
    if (gate !== null && stage !== undefined) {
      gateRows = await gateSourceRows(rt, address, env, gateView, { gate: gate.payload.gate, unit: gate.unit }, stage);
    }
  }
  return rt.db.transaction(async (tx) => {
    if (input.authority !== undefined) await input.authority(tx);
    const fence = await readStudioWorkFence(tx, address);
    if (fence.state !== "active" || fence.epoch !== initialFence.epoch) return null;
    const now = nowOf(rt);
    const [work, index, open, choice, currentProduction] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId), tx.get<Production>(hostedProductionPath(address.accountId, address.productionId))]);
    if (!work) return null;
    if (currentProduction === null || currentProduction.status === "cancelled" || currentProduction.status === "completed") {
      const superseded = checkedWork({ ...work, state: "superseded", lease: null, hold: null, updatedAt: new Date(now).toISOString() });
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => item.workId !== work.workId) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
      assertStateMutationBudget([superseded, nextIndex, nextOpen]);
      tx.set(agentWorkPath(address, work.workId), superseded); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen);
      return null;
    }
    if (!isStudioState(currentProduction.state)) throw new StateConflict("studio production not found");
    if (work.state === "done" || work.state === "superseded") return null;
    const entry = index.open.find((item) => item.workId === work.workId);
    if (!entry || entry.stageId !== work.stageId || entry.kind !== work.kind || entry.state !== work.state || entry.executor !== work.executor) throw new StateValueIntegrityError("agent work index disagrees with its record");
    const assistant = input.owner.startsWith("assistant:") && input.owner.length > "assistant:".length;
    if (!assistant && input.owner !== "studio-work") throw new StateConflict("invalid work owner");
    const requested = assistant ? "assistant" : "studio";
    if (!workTaskEnabled(input.taskFor, work, (await readStudioCommission(tx, address))?.medium ?? "picture") || (work.state !== "queued" && work.state !== "running")) return null;
    if (!open.items.some((item) => item.productionId === address.productionId && item.workId === work.workId)) throw new StateValueIntegrityError("account work index disagrees with its record");
    const renewing = work.state === "running" && work.lease?.owner === input.owner && work.lease.expiresAtMs > now + rt.maxClockSkewMs;
    const expired = work.state === "running" && work.lease !== null && work.lease.expiresAtMs + rt.maxClockSkewMs <= now;
    if (renewing && (work.lease!.workEpoch ?? null) !== fence.epoch) return null;
    if (!renewing && !expired && work.state !== "queued") return null;
    if ((work.state === "queued" || expired) && choice.choice !== requested) return null;
    if (renewing && work.executor !== requested) throw new StateValueIntegrityError("work claim disagrees with its executor");
    if (!assistant) assertRunner(index, input.runner, now, rt.maxClockSkewMs);
    const release = fence.epoch === null ? null : await readStudioReviewedRelease(tx, address, fence.epoch);
    const authority = agentWorkAuthority(work, fence.epoch, requested, release);
    if (authority === null) return null;
    if (!await hasStudioEditorialMakeConfirmation(tx, address, work, requested)
      || (!assistant && isStudioEditorialStage(work.stageId) && !await hasFiniteStudioWorkBudget(tx, address, work))) {
      const held = checkedWork({ ...work, ...(work.kind === "make" ? { budgetId: studioEditorialMakeBudgetId(work.workId) } : {}), state: "held", executor: null, lease: null, hold: { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE }, updatedAt: new Date(now).toISOString() });
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((item) => item.workId === work.workId ? workEntry(held) : item) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
      assertStateMutationBudget([held, nextIndex, nextOpen]);
      tx.set(agentWorkPath(address, work.workId), held);
      tx.set(agentWorkIndexPath(address), nextIndex);
      tx.set(agentWorkOpenPath(address.accountId), nextOpen);
      return null;
    }
    if (authority === "reviewed" && !renewing) {
      const journal = await readStudioActJournal(tx, address);
      const running = index.open.filter((item) => item.state === "running").length;
      if (Object.keys(journal?.entries ?? {}).length + running + 1 > STUDIO_ACT_JOURNAL_LIMIT - STUDIO_ACT_JOURNAL_OWNER_RESERVE) return null;
    }
    let staleRead = false;
    if (work.kind === "read" && work.subject?.kind === "candidate") {
      const state = await readStageAgentState(tx, address, work.stageId);
      staleRead = state.candidate?.state !== "current" || state.candidate.candidateId !== work.subject.candidateId;
      if (!staleRead && state.candidate?.role === work.role) return null;
    }
    if (work.kind === "read" && work.subject?.kind === "revision") {
      const maker = await currentRevisionMakers(tx, address, work);
      staleRead = !maker.current || maker.makers.unknown !== null || maker.makers.roles.has(work.role);
    }
    if (work.kind === "read" && work.subject?.kind === "gate") {
      if (env === null || gateView === null) throw new StateConflict("view_changed");
      await assertEnvironment(tx, address, env);
      const action = await tx.get<Action>(hostedActionPath(address.accountId, work.subject.actionId));
      if ((work.startedBy.kind === "make_again" || action?.studioWorkHandoff !== undefined) && studioReleaseScope(work, fence.epoch) === null
        && !await studioGateRetryAuthorizes(tx, address, action, work, fence.epoch, requested)) return null;
      const gate = currentAgentGate(action, work.subject.actionId, address, gateView);
      staleRead = gate === null;
      if (gate !== null) {
        const claimable = renewing
          ? gate.action.status === "pending" || (gate.action.status === "running" && gate.action.owner === work.lease!.owner && gate.action.claimId === work.lease!.claimId && (gate.action.workEpoch ?? null) === (work.lease!.workEpoch ?? null))
          : gateActionClaimable(gate.action, now, rt.maxClockSkewMs);
        if (!claimable) return null;
        if (gateRows === null) throw new StateConflict("view_changed");
        const makers = await agentRowsMakers(tx, address.accountId, gateRows);
        staleRead = makers.unknown !== null || makers.roles.has(work.role);
      }
    }
    if (staleRead) {
      // A live claimant keeps its lease until it finishes or expires.
      if (renewing) return null;
      const superseded = checkedWork({ ...work, state: "superseded", lease: null, hold: null, updatedAt: new Date(now).toISOString() });
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => item.workId !== work.workId) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
      assertStateMutationBudget([superseded, nextIndex, nextOpen]);
      tx.set(agentWorkPath(address, work.workId), superseded); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen);
      return null;
    }
    // A renewal keeps a read its claimant already holds. Its inputs were gated when it was claimed, and a later write to the production must not drop the lease.
    if (!renewing && work.kind === "read" && work.subject?.kind !== "gate" && (env === null || !await gateEnvironmentCurrent(tx, address, env) || !await readInputsAccepted(env, work.stageId))) return null;
    if (env !== null && work.kind === "make") {
      await assertEnvironment(tx, address, env);
      const current = inputDigest(work.stageId, env, commission, address.productionId);
      if (current === null || current.digest !== work.inputBindingDigest) {
        const superseded = checkedWork({ ...work, state: "superseded", lease: null, hold: null, updatedAt: new Date(now).toISOString() });
        const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => item.workId !== work.workId) });
        const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
        assertStateMutationBudget([superseded, nextIndex, nextOpen]);
        tx.set(agentWorkPath(address, work.workId), superseded); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen); return null;
      }
    }
    const epoch = renewing ? work.lease!.epoch : (work.lease?.epoch ?? 0) + 1;
    // Release clears the lease, so a new claim needs an identity even when its epoch and clock repeat.
    const claimId = renewing ? work.lease!.claimId : `${input.owner}:${work.workId}:${epoch}:${randomBytes(16).toString("hex")}`;
    const lease = { owner: input.owner, claimId, epoch, expiresAtMs: now + (assistant ? AGENT_ASSISTANT_LEASE_MS : AGENT_STUDIO_LEASE_MS), workEpoch: fence.epoch };
    const next = checkedWork({ ...work, state: "running", executor: requested, lease, updatedAt: new Date(now).toISOString() });
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((item) => item.workId === work.workId ? workEntry(next) : item) });
    assertStateMutationBudget([next, nextIndex]); tx.set(agentWorkPath(address, work.workId), next); tx.set(agentWorkIndexPath(address), nextIndex); return next;
  });
}

export interface AgentWorkTransition {
  readonly workId: string;
  readonly lease: AgentWorkLease;
  readonly runner?: AgentRunnerLease;
  readonly authority?: (tx: StateTransaction) => Promise<void>;
}

/** Recheck the current persisted claim and its authorization before completion. */
export async function agentWorkFinishedOrigin(reader: StudioReader, rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition): Promise<{
  readonly retained: boolean;
  readonly work: StudioAgentWorkRecord;
}> {
  const fence = await assertStudioWorkActive(reader, address, input.lease.workEpoch ?? null);
  if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
  const work = await readAgentWork(reader, address, input.workId);
  if (!work) throw new StateConflict("work not found");
  const now = nowOf(rt);
  assertLease(work, input.lease, now, rt.maxClockSkewMs);
  if (work.executor === "studio") assertRunner(await readAgentWorkIndex(reader, address), input.runner, now, rt.maxClockSkewMs);
  if (work.executor === null) throw new StateConflict("work has no executor");
  if (!await hasStudioEditorialMakeConfirmation(reader, address, work, work.executor)) throw new StudioEditorialBudgetUnconfirmed();
  const retained = studioReleaseScope(work, fence.epoch) !== null;
  const release = fence.epoch === null ? null : await readStudioReviewedRelease(reader, address, fence.epoch);
  if (agentWorkAuthority(work, fence.epoch, work.executor, release) === null) throw new StateConflict("reviewed agent work unavailable");
  if (!retained && work.subject?.kind === "gate") {
    const action = await reader.get<Action>(hostedActionPath(address.accountId, work.subject.actionId));
    if ((work.startedBy.kind === "make_again" || action?.studioWorkHandoff !== undefined)
      && !await studioGateRetryAuthorizes(reader, address, action, work, fence.epoch)) throw new StateConflict("gate retry authorization changed");
  }
  return { retained, work };
}

/** Used by E3 after its own reads, in the same transaction as the result record. */
export async function finishAgentWorkInTransaction(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition & { readonly resultId: string }, journalDocuments: readonly unknown[] = []): Promise<StudioAgentWorkRecord> {
  await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);
  if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
  const now = nowOf(rt);
  const [work, index, open] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), activeProduction(tx, address)]);
  if (!work) throw new StateConflict("work not found");
  assertLease(work, input.lease, now, rt.maxClockSkewMs);
  if (work.executor === "studio") assertRunner(index, input.runner, now, rt.maxClockSkewMs);
  if (!input.resultId || !index.open.some((item) => item.workId === work.workId)) throw new StateConflict("invalid work result");
  const next = checkedWork({ ...work, state: "done", resultId: input.resultId, lease: null, updatedAt: new Date(now).toISOString() });
  const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => item.workId !== work.workId) });
  const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
  assertStateMutationBudget([next, nextIndex, nextOpen, ...journalDocuments]);
  tx.set(agentWorkPath(address, work.workId), next); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen); return next;
}
export async function finishAgentWork(rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition & { readonly resultId: string }): Promise<StudioAgentWorkRecord> {
  const committed = await rt.db.transaction(async (tx) => {
    const { work: parent } = await agentWorkFinishedOrigin(tx, rt, address, input);
    const journal = await prepareStudioActJournal(tx, address, nowOf(rt), input.lease.workEpoch ?? null, studioWorkOrigin(parent));
    const token = journal.append({ kind: "work_finished", workId: input.workId });
    const work = await finishAgentWorkInTransaction(tx, rt, address, input, journal.mutationDocuments());
    journal.write();
    return { work, token };
  });
  try { await deliverStudioJournalAct(rt, address, committed.token, input.lease.workEpoch ?? null); }
  catch (error) { console.error("Agent result continuation failed", error instanceof Error ? error.name : typeof error); }
  return committed.work;
}
export async function holdAgentWork(rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition & { readonly reason: StatusReasonCode; readonly detail: string; readonly media?: StudioAgentHoldMedia; readonly unusable?: boolean }): Promise<StudioAgentWorkRecord> {
  return rt.db.transaction(async (tx) => {
    if (input.authority !== undefined) await input.authority(tx);
    await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);
    if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
    const now = nowOf(rt); const [work, index, open] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), activeProduction(tx, address)]);
    if (!work) throw new StateConflict("work not found");
    assertLease(work, input.lease, now, rt.maxClockSkewMs);
    if (work.executor === "studio") assertRunner(index, input.runner, now, rt.maxClockSkewMs);
    if (!index.open.some((item) => item.workId === work.workId)) throw new StateValueIntegrityError("work is not indexed");
    const priceHeldMake = !input.unusable && work.kind === "make" && isStudioEditorialStage(work.stageId) && input.detail === STUDIO_EDITORIAL_PRICE_LINE;
    const next = checkedWork({ ...work, ...(priceHeldMake ? { budgetId: studioEditorialMakeBudgetId(work.workId) } : {}), state: input.unusable ? "unusable" : "held", executor: null, hold: { reason: input.reason, detail: input.detail, ...(input.media === undefined ? {} : { media: input.media }) }, lease: null, updatedAt: new Date(now).toISOString() });
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((item) => item.workId === work.workId ? workEntry(next) : item) });
    const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
    assertStateMutationBudget([next, nextIndex, nextOpen]); tx.set(agentWorkPath(address, work.workId), next); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen); return next;
  });
}

/** Count only a semantic failure made against the still-current served claim and inputs. */
export async function recordConnectedAgentFailure(
  rt: StudioRuntime, address: StudioAddress,
  input: { readonly workId: string; readonly lease: AgentWorkLease; readonly challengeId: string; readonly fence: StudioAgentInputFence; readonly detail: string; readonly authority?: (tx: StateTransaction) => Promise<void> },
): Promise<{ readonly failures: 1 | 2; readonly work: StudioAgentWorkRecord }> {
  return rt.db.transaction(async (tx) => {
    if (input.authority !== undefined) await input.authority(tx);
    if (input.fence.workId !== input.workId) throw new StateConflict("stale_challenge");
    await assertAgentWorkFenceInTransaction(tx, rt, address, input.fence, input.lease);
    const [work, index, open] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId)]);
    if (!work || work.executor !== "assistant" || agentWorkChallenge(work) !== input.challengeId
      || !index.open.some((item) => item.workId === work.workId)
      || !open.items.some((item) => item.productionId === address.productionId && item.workId === work.workId)) throw new StateConflict("stale_challenge");
    if (work.context?.items.some((item) => item.kind === "media" || item.kind === "media-audio" || item.kind === "words" || item.kind === "no-speech" || item.kind === "no-sound" || /^strip-(?:[1-9]|1[0-9]|2[0-4])$/.test(item.kind)) && input.fence.reviewMedia === undefined) throw new StateConflict("binding_moved");
    const failures: 1 | 2 = work.connectedFailures === 1 ? 2 : 1;
    const now = nowOf(rt);
    if (failures < AGENT_WORK_ATTEMPT_LIMIT) {
      const next = checkedWork({ ...work, connectedFailures: failures, updatedAt: new Date(now).toISOString() });
      assertStateMutationBudget([next]);
      tx.set(agentWorkPath(address, work.workId), next);
      return { failures, work: next };
    }
    const next = checkedWork({ ...work, connectedFailures: failures, state: "unusable", executor: null, hold: { reason: "work_unusable", detail: input.detail.slice(0, 2000) }, lease: null, updatedAt: new Date(now).toISOString() });
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((item) => item.workId === work.workId ? workEntry(next) : item) });
    const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
    assertStateMutationBudget([next, nextIndex, nextOpen]);
    tx.set(agentWorkPath(address, work.workId), next); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen);
    return { failures, work: next };
  });
}
export async function supersedeAgentWork(rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition): Promise<StudioAgentWorkRecord> {
  return rt.db.transaction(async (tx) => {
    if (input.authority !== undefined) await input.authority(tx);
    await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);
    if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
    const now = nowOf(rt); const [work, index, open] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId)]);
    if (!work) throw new StateConflict("work not found");
    assertLease(work, input.lease, now, rt.maxClockSkewMs);
    if (work.executor === "studio") assertRunner(index, input.runner, now, rt.maxClockSkewMs);
    const next = checkedWork({ ...work, state: "superseded", hold: null, lease: null, updatedAt: new Date(now).toISOString() });
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => item.workId !== work.workId) });
    const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) });
    assertStateMutationBudget([next, nextIndex, nextOpen]); tx.set(agentWorkPath(address, work.workId), next); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen); return next;
  });
}

export interface StudioMakeAgainInput { readonly person: StudioPerson; readonly stageId: CreativeStation; readonly viewDigest: string; readonly options: StudioStageViewOptions; /** The digest of the price a held row showed: a Make again that prices held media names it. */ readonly priceDigest?: string }
export interface StudioMakeAgainResult { readonly workId: string | null; readonly dispatch: boolean; readonly studyPriced?: true; readonly superseded?: boolean; readonly capacity?: { readonly openWork: number } }
async function queueMakeAgainOnce(rt: StudioRuntime, address: StudioAddress, input: StudioMakeAgainInput, expectedEpoch: string | null): Promise<StudioMakeAgainResult & { readonly token?: StudioActToken }> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StateConflict("not_found");
  const view = await readStudioStageCallView(rt, address, input.person, input.stageId, input.options);
  if (input.viewDigest !== view.viewDigest) throw new StateConflict("view_changed");
  const makeCheck = input.stageId === "bridges" ? await studioStageModuleFor("bridges", "picture").canMake?.(rt, address) : undefined;
  const now = nowOf(rt); const at = new Date(now).toISOString();
  const againId = `again_${randomBytes(16).toString("hex")}`;
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    const [index, open, choice, source] = await Promise.all([readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId), readStageSourceFence(tx, address, view.fence.source.series?.id ?? null), activeProduction(tx, address)]);
    const [calls, notes] = await Promise.all([readStageCallsHead(tx, address, input.stageId), tx.get<unknown>(`${hostedProductionPath(address.accountId, address.productionId)}/stageNotes/${input.stageId}`)]);
    if (studioDigest(source) !== studioDigest(view.fence.source) || studioDigest(calls) !== view.fence.callsHead || studioDigest(notes) !== view.fence.notesHead) throw new StateConflict("view_changed");
    const entries = index.open.filter((item) => item.stageId === input.stageId && (item.state === "held" || item.state === "unusable"));
    const records = await Promise.all(entries.map((item) => readAgentWork(tx, address, item.workId)));
    const previous = records.filter((item): item is StudioAgentWorkRecord => item !== null).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0];
    if (!previous) throw new StateConflict("nothing_to_make_again");
    if (previous.kind === "make" && makeCheck !== undefined && !makeCheck.ok) throw new StateConflict(makeCheck.line);
    const previousEntry = entries.find((entry) => entry.workId === previous.workId);
    if (!previousEntry || previousEntry.stageId !== previous.stageId || previousEntry.kind !== previous.kind
      || previousEntry.state !== previous.state || previousEntry.executor !== previous.executor) throw new StateValueIntegrityError("agent work index disagrees with its record");
    let gateAction: Action | null = null;
    if (previous.kind === "read") {
      let current = false;
      if (previous.subject?.kind === "candidate") {
        const state = await readStageAgentState(tx, address, previous.stageId);
        current = state.candidate?.state === "current" && state.candidate.candidateId === previous.subject.candidateId;
      } else if (previous.subject?.kind === "revision") {
        const pointer = await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, previous.subject.artifactId));
        current = pointer !== null && validateStudioPointer(pointer).valid && pointer.revision === previous.subject.revision && pointer.digest === previous.subject.digest;
      } else if (previous.subject?.kind === "gate") {
        const action = await tx.get<Action>(hostedActionPath(address.accountId, previous.subject.actionId));
        const payload = action?.payload as unknown as StudioGateActionPayload | undefined;
        current = action !== null && action.id === previous.subject.actionId && action.productionId === address.productionId
          && action.kind === STUDIO_GATE_ACTION_KIND && !action.paid && (action.status === "pending" || action.status === "running")
          && payload?.format === STUDIO_GATE_ACTION_FORMAT && payload.authority === "agent";
        if (current && action !== null) {
          if (previous.lease !== null || previous.executor !== null || action.status !== "pending" || action.owner !== null
            || action.claimId !== null || action.expiresAtMs !== null || (action.studioWorkId !== undefined && action.studioWorkId !== previous.workId)
            || payload?.binding === undefined || previous.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) {
            throw new StateConflict("gate retry binding or claim changed");
          }
          gateAction = action;
        }
      }
      if (!current) {
        const stale = checkedWork({ ...previous, state: "superseded", lease: null, hold: null, updatedAt: at });
        const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => item.workId !== previous.workId) });
        const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== previous.workId) });
        assertStateMutationBudget([stale, nextIndex, nextOpen]);
        tx.set(agentWorkPath(address, previous.workId), stale); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen);
        return { workId: null, dispatch: false, superseded: true };
      }
    }
    const ownConfirmation = studioEditorialMakeNeedsConfirmation(previous);
    if (ownConfirmation && !await hasStudioEditorialMakeConfirmation(tx, address, previous, choice.choice)) throw new StateConflict(STUDIO_EDITORIAL_PRICE_LINE);
    if (choice.choice === "studio" && isStudioEditorialStage(previous.stageId)
      && (previous.hold?.detail === STUDIO_EDITORIAL_PRICE_LINE || !await hasFiniteStudioWorkBudget(tx, address, previous)))
      throw new StateConflict(STUDIO_EDITORIAL_PRICE_LINE);
    // Make again is the owner's own new act: it never reuses the price an earlier act confirmed (a ceiling is never raised, a new price is a new record). Analysis work
    // (a make, a revise, a read of something that is not editorial) runs under the standing limits like any work a person starts. Editorial work keeps the finite call
    // budget its stage requires, or the owner's own confirmation of this make.
    const inheritedBudget = isStudioEditorialStage(previous.stageId) ? await studioActionBudgetId(tx, address, { studioWorkId: previous.workId }) : null;
    const attempt = previous.attempt + 1; const id = studioAgentWorkId(address.productionId, previous.stageId, previous.kind, previous.role, previous.inputBindingDigest, attempt);
    if (await readAgentWork(tx, address, id)) throw new StateConflict("nothing_to_make_again");
    const old = checkedWork({ ...previous, state: "superseded", lease: null, hold: null, updatedAt: at });
    const { connectedFailures: _connectedFailures, authorizedEpoch: _authorizedEpoch, releaseHoldId: _releaseHoldId, budgetId: _previousBudgetId, ...previousWithoutFailures } = previous;
    const next = checkedWork({ ...previousWithoutFailures, workId: id, attempt, authorizedEpoch: expectedEpoch, executor: null, ...(ownConfirmation ? { budgetId: studioEditorialMakeBudgetId(id) } : inheritedBudget === null ? {} : { budgetId: inheritedBudget }), startedBy: { kind: "make_again", stageId: input.stageId, id: againId, at, person: input.person }, state: ownConfirmation ? "held" : "queued", hold: ownConfirmation ? { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE } : null, lease: null, instructionsDigest: null, contextDigest: null, context: null, operationIds: [], resultId: null, createdAt: at, updatedAt: at });
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: [...index.open.filter((item) => item.workId !== previous.workId), workEntry(next)] });
    const items = open.items.filter((item) => item.productionId !== address.productionId || item.workId !== previous.workId);
    if (!ownConfirmation) items.push({ productionId: address.productionId, workId: id });
    const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items });
    if (!agentWorkOpenFits(nextOpen)) return { workId: null, dispatch: false, capacity: { openWork: open.items.length } };
    // Before the first hold, Make again only creates the requested retry.
    const journal = expectedEpoch === null || ownConfirmation ? null : await prepareStudioActJournal(tx, address, now, expectedEpoch);
    const token = journal?.append({ kind: "make_again", stageId: input.stageId, workId: id });
    // The no-hold path has no journal to pin this retry for the scheduled sweep.
    const markOpen = expectedEpoch === null && !ownConfirmation ? await prepareStudioOpenWork(tx, address, now) : null;
    const nextGate: Action | null = gateAction === null ? null : {
      ...gateAction, studioWorkId: id, studioWorkHandoff: {
        format: "studio-work-handoff-v1", workId: id, previousWorkId: previous.workId,
        authorizedEpoch: expectedEpoch, executor: choice.choice, executorRevision: choice.revision,
        againId, viewDigest: input.viewDigest, ownerAccountId: input.person.accountId,
      },
    };
    if (nextGate !== null && !validStudioWorkHandoff(nextGate.studioWorkHandoff)) throw new StateConflict("invalid gate retry handoff");
    assertStateMutationBudget([old, next, nextIndex, nextOpen, ...(nextGate === null ? [] : [nextGate]), ...(journal?.mutationDocuments() ?? []), ...(markOpen?.documents ?? [])]);
    tx.set(agentWorkPath(address, old.workId), old); tx.create(agentWorkPath(address, id), next); tx.set(agentWorkIndexPath(address), nextIndex); tx.set(agentWorkOpenPath(address.accountId), nextOpen);
    if (nextGate !== null) tx.set(hostedActionPath(address.accountId, nextGate.id), nextGate);
    markOpen?.();
    journal?.write();
    return { workId: id, dispatch: !ownConfirmation && choice.choice === "studio", ...(token === undefined ? {} : { token }) };
  });
}

export async function queueMakeAgain(rt: StudioRuntime, address: StudioAddress, input: StudioMakeAgainInput, expectedEpoch?: string | null): Promise<StudioMakeAgainResult> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StateConflict("not_found");
  const fence = await assertStudioWorkActive(rt.db, address, expectedEpoch);
  // The listening price imports stage pricing, which reaches this module through the stage view.
  if (await confirmStudioStudyPrice(rt, address, { person: input.person, stageId: input.stageId, priceDigest: input.priceDigest, expectedEpoch: fence.epoch })
    || await confirmStudioAnimaticPrice(rt, address, { person: input.person, stageId: input.stageId, priceDigest: input.priceDigest, expectedEpoch: fence.epoch })
    || await (await import("./audio/listening-price.ts")).confirmStudioListeningPrice(rt, address, { person: input.person, stageId: input.stageId, priceDigest: input.priceDigest, expectedEpoch: fence.epoch })
    || await (await import("./audio/held-price.ts")).confirmStudioAudioPrice(rt, address, { person: input.person, stageId: input.stageId, priceDigest: input.priceDigest, expectedEpoch: fence.epoch })
    || await (await import("./audio/lipsync-price.ts")).confirmStudioLipSyncPrice(rt, address, { person: input.person, stageId: input.stageId, priceDigest: input.priceDigest, expectedEpoch: fence.epoch })) return { workId: null, dispatch: false, studyPriced: true };
  let result = await queueMakeAgainOnce(rt, address, input, fence.epoch);
  if (result.capacity !== undefined && await pruneTerminalAgentWork(rt, address.accountId) > 0) result = await queueMakeAgainOnce(rt, address, input, fence.epoch);
  const { token, ...answer } = result;
  if (token !== undefined) {
    try { await deliverStudioJournalAct(rt, address, token, fence.epoch); }
    catch (error) { console.error("Agent make-again continuation failed", error instanceof Error ? error.name : typeof error); }
  }
  return answer;
}
/** Confirm exactly the displayed price for a held editorial make without authorizing a new unpriced retry. */
export async function confirmStudioEditorialHeldMake(rt: StudioRuntime, address: StudioAddress, input: {
  readonly person: StudioPerson; readonly stageId: CreativeStation; readonly startsDigest: string | undefined; readonly expectedEpoch: string | null;
}): Promise<string> {
  if (input.person.kind !== "person" || input.person.accountId !== address.accountId) throw new StateConflict("not_found");
  const held = await studioEditorialHeldMake(rt, address, input.stageId);
  if (held === null) throw new StateConflict("view_changed");
  const priceFence = await studioPriceFence(rt.db, address);
  const detail = await studioEditorialHeldMakeStartsDetailed(rt, address, held);
  const ceiling = detail?.ceilings.accept;
  if (typeof ceiling !== "number" || !Number.isSafeInteger(ceiling) || ceiling < 0 || detail?.quoteWorkId !== held.workId || detail.quoteExecutor === undefined
    || input.startsDigest !== studioDigest({ starts: detail.starts, workId: held.workId, executor: detail.quoteExecutor })) throw new StateConflict("view_changed");
  const quoteExecutor = detail.quoteExecutor;
  const [env, commission] = await Promise.all([prepareEnvironment(rt, address), commissionOf(rt, address)]);
  if (inputDigest(held.stageId, env, commission, address.productionId)?.digest !== held.inputBindingDigest
    || held.bases.some((base) => !env.source.snapshots.some((item) => item.artifactId === base.artifactId && item.revision === base.revision && item.digest === base.digest)))
    throw new StateConflict("view_changed");
  const canMake = studioStageModuleFor(held.stageId, env.scope.medium).canMake;
  if (canMake !== undefined && !(await canMake(rt, address)).ok) throw new StateConflict("view_changed");
  const now = nowOf(rt);
  const budgetId = studioEditorialMakeBudgetId(held.workId);
  const confirmationPath = studioEditorialMakeConfirmationPath(address, held.workId);
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, input.expectedEpoch);
    await assertStudioPriceFence(tx, address, priceFence);
    const [index, open, choice, current, storedCommission, existingBudget, existingConfirmation] = await Promise.all([
      readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId),
      readAgentWork(tx, address, held.workId), tx.get(studioCommissionPath(address)), readStudioCallBudget(tx, address, budgetId), tx.get(confirmationPath),
      activeProduction(tx, address), assertEnvironment(tx, address, env),
    ]);
    if (choice.choice !== quoteExecutor.choice || choice.revision !== quoteExecutor.revision || current === null || studioDigest(current) !== studioDigest(held)
      || (storedCommission === null ? null : studioDigest(storedCommission)) !== (commission?.digest ?? null)) throw new StateConflict("view_changed");
    const priorCommitted = existingBudget?.committedMicros ?? 0;
    const totalCeiling = ceiling + priorCommitted;
    if (!Number.isSafeInteger(totalCeiling)) throw new StateConflict("view_changed");
    const originalBudget = newStudioCallBudget(address, budgetId, totalCeiling);
    const budget = { ...originalBudget, value: { ...originalBudget.value, committedMicros: priorCommitted } };
    const confirmation = newStudioEditorialMakeConfirmation(address, held, input.person, input.expectedEpoch, choice, ceiling, new Date(now).toISOString(), priorCommitted);
    const entry = index.open.find((item) => item.workId === held.workId);
    if (!entry || entry.stageId !== held.stageId || entry.kind !== "make" || entry.state !== "held" || entry.executor !== held.executor
      || open.items.some((item) => item.productionId === address.productionId && item.workId === held.workId)) throw new StateConflict("view_changed");
    const release = input.expectedEpoch === null ? null : await readStudioReviewedRelease(tx, address, input.expectedEpoch);
    const { releaseHoldId: _releaseHoldId, ...confirmedWork } = held;
    const next = checkedWork({ ...confirmedWork, authorizedEpoch: input.expectedEpoch, budgetId, state: "queued", hold: null, executor: null, lease: null, updatedAt: new Date(now).toISOString() });
    if (agentWorkAuthority(next, input.expectedEpoch, choice.choice, release) === null) throw new StateConflict("view_changed");
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((item) => item.workId === held.workId ? workEntry(next) : item) });
    const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: [...open.items, { productionId: address.productionId, workId: held.workId }] });
    if (!agentWorkOpenFits(nextOpen)) throw new StateConflict("view_changed");
    const markOpen = await prepareStudioOpenWork(tx, address, now);
    assertStateMutationBudget([next, nextIndex, nextOpen, budget.value, confirmation.value, ...markOpen.documents]);
    tx.set(agentWorkPath(address, held.workId), next);
    tx.set(agentWorkIndexPath(address), nextIndex);
    tx.set(agentWorkOpenPath(address.accountId), nextOpen);
    if (existingBudget === null) tx.create(budget.path, budget.value);
    else tx.set(budget.path, budget.value);
    if (existingConfirmation === null) tx.create(confirmation.path, confirmation.value);
    else tx.set(confirmation.path, confirmation.value);
    markOpen();
    return held.workId;
  });
}


/** Persist the served manifest under the current work claim. */
export async function recordAgentWorkSend(rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition & { readonly instructionsDigest: string; readonly context: StudioAgentContext; readonly fence?: StudioAgentInputFence }): Promise<StudioAgentWorkRecord> {
  return rt.db.transaction(async (tx) => {
    if (input.authority !== undefined) await input.authority(tx);
    await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);
    if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
    if (input.context.items.some((item) => item.kind === "media" || item.kind === "media-audio" || item.kind === "words" || item.kind === "no-speech" || item.kind === "no-sound" || /^strip-(?:[1-9]|1[0-9]|2[0-4])$/.test(item.kind)) && input.fence?.reviewMedia === undefined) throw new StateConflict("binding_moved");
    if (input.fence !== undefined) {
      if (input.fence.workId !== input.workId) throw new StateConflict("binding_moved");
      await assertAgentWorkFenceInTransaction(tx, rt, address, input.fence, input.lease, input.runner);
    }
    const now = nowOf(rt);
    const [work, index] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), activeProduction(tx, address)]);
    if (!work) throw new StateConflict("work not found");
    assertLease(work, input.lease, now, rt.maxClockSkewMs);
    if (work.executor === "studio") assertRunner(index, input.runner, now, rt.maxClockSkewMs);
    if (!index.open.some((item) => item.workId === work.workId)) throw new StateValueIntegrityError("work is not indexed");
    const next = checkedWork({ ...work, instructionsDigest: input.instructionsDigest, contextDigest: input.context.digest, context: input.context, updatedAt: new Date(now).toISOString() });
    assertStateMutationBudget([next]);
    tx.set(agentWorkPath(address, work.workId), next);
    return next;
  });
}

/** Record an observed operation against its already-served manifest, even if the source later moves. */
export async function recordAgentWorkOperation(rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition & { readonly operationId: string; readonly instructionsDigest: string; readonly contextDigest: string }): Promise<StudioAgentWorkRecord> {
  return rt.db.transaction(async (tx) => {
    await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);
    if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
    const now = nowOf(rt);
    const [work, index] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), activeProduction(tx, address)]);
    if (!work) throw new StateConflict("work not found");
    assertLease(work, input.lease, now, rt.maxClockSkewMs);
    if (work.executor === "studio") assertRunner(index, input.runner, now, rt.maxClockSkewMs);
    if (!index.open.some((item) => item.workId === work.workId)) throw new StateValueIntegrityError("work is not indexed");
    if (work.context === null || work.instructionsDigest !== input.instructionsDigest || work.contextDigest !== input.contextDigest) throw new StateValueIntegrityError("operation does not belong to the served manifest");
    if (work.operationIds.includes(input.operationId)) return work;
    const next = checkedWork({ ...work, operationIds: [...work.operationIds, input.operationId], updatedAt: new Date(now).toISOString() });
    assertStateMutationBudget([next]);
    tx.set(agentWorkPath(address, work.workId), next);
    return next;
  });
}

/** Release without retiring work: the account's open entry remains available to the next claimant. */
export async function releaseAgentWorkClaim(rt: StudioRuntime, address: StudioAddress, input: AgentWorkTransition): Promise<StudioAgentWorkRecord> {
  return rt.db.transaction(async (tx) => {
    if (input.authority !== undefined) await input.authority(tx);
    await assertStudioWorkActive(tx, address, input.lease.workEpoch ?? null);
    if (input.runner !== undefined && (input.runner.workEpoch ?? null) !== (input.lease.workEpoch ?? null)) throw new StateConflict("stale or expired runner lease");
    const now = nowOf(rt);
    const [work, index, open, choice] = await Promise.all([readAgentWork(tx, address, input.workId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readAgentExecutor(tx, address.accountId), activeProduction(tx, address)]);
    if (!work) throw new StateConflict("work not found");
    assertLease(work, input.lease, now, rt.maxClockSkewMs);
    if (work.executor === "studio") assertRunner(index, input.runner, now, rt.maxClockSkewMs);
    if (!index.open.some((item) => item.workId === work.workId)) throw new StateValueIntegrityError("work is not indexed");
    const priceHeld = !await hasStudioEditorialMakeConfirmation(tx, address, work, choice.choice)
      || (choice.choice === "studio" && isStudioEditorialStage(work.stageId) && !await hasFiniteStudioWorkBudget(tx, address, work));
    const next = checkedWork({
      ...work, state: priceHeld ? "held" : "queued", executor: null, lease: null,
      hold: priceHeld ? { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE } : null, updatedAt: new Date(now).toISOString()
    });
    const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((item) => item.workId === work.workId ? workEntry(next) : item) });
    const nextOpen = priceHeld ? studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || item.workId !== work.workId) }) : null;
    const markOpen = priceHeld ? null : await prepareStudioOpenWork(tx, address, now);
    assertStateMutationBudget([next, nextIndex, ...(nextOpen === null ? [] : [nextOpen]), ...(markOpen?.documents ?? [])]);
    markOpen?.();
    tx.set(agentWorkPath(address, work.workId), next);
    tx.set(agentWorkIndexPath(address), nextIndex);
    if (nextOpen !== null) tx.set(agentWorkOpenPath(address.accountId), nextOpen);
    return next;
  });
}
