import { randomBytes } from "node:crypto";
import {
  STUDIO_AGENT_CANDIDATE_FORMAT, STUDIO_AGENT_CANDIDATE_HEAD_FORMAT,
  studioAgentCandidateHeadSchema, studioAgentCandidateSchema,
  type StudioAgentCandidate, type StudioAgentWorkRecord,
} from "../../../../core/src/studio/agent-work.ts";
import { artifactTypeSchema, digestSchema, type ArtifactRef, type CreativeStation, type StudioMedium } from "../../../../core/src/studio/common.ts";
import { validateConstraints } from "../../../../core/src/studio/documents/constraints.ts";
import { validateShotContract, type ShotContract } from "../../../../core/src/studio/documents/shot-contract.ts";
import { checkShotDesign, studioShotDesignForecast, studioShotElementOffer } from "./shot-elements.ts";
import { loadStudioShotElementRegistry } from "./shot-element-registry.ts";
import { studioShotCandidateQuote, studioShotQuoteCurrent, type StudioShotCandidateQuote } from "./shot-plan-quote.ts";
import { readStudioShotAcceptanceReadFence, STUDIO_SHOT_ACCEPTANCE_FORMAT, studioShotAcceptancePath, studioShotAcceptanceReadFencePath, studioShotAcceptanceSchema } from "./shot-acceptance.ts";
import { assertStudioPriceFence } from "./price-fence.ts";
import { validateStageCall } from "../../../../core/src/studio/stage-call.ts";
import { hostedOperationPath, type ProviderOperation } from "../operation-state.ts";
import { StateConflict, type Json, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, bufferedTransaction, canonicalStateJson, loadJsonValue, publishJsonValue, verifyPublishedJsonValue } from "../state-values.ts";
import { assembleAgentContext, effectiveSources, loadAgentBaseDocuments, type StudioAgentContextResult } from "./agent-context.ts";
import { instructionsFor, type StudioAgentInstructions } from "./agent-instructions.ts";
import type { StudioAgentOutput } from "./agent-ports.ts";
import { agentCandidateHeadPath, agentCandidatePath, readAgentWork, studioCandidateTargetDigest } from "./agent-records.ts";
import { validateAgentGeneration, validateAgentMade } from "./agent-validate.ts";
import { agentWorkChallenge, agentWorkFinishedOrigin, assertAgentWorkFenceInTransaction, fenceAgentReviewMedia, finishAgentWorkInTransaction, prepareAgentWorkFence, type AgentWorkLease, type AgentRunnerLease, type StudioAgentInputFence, type StudioAgentWorkPorts } from "./agent-work.ts";
import { studioProductionRevise } from "./production-revise.ts";
import { prepareStudioArtifactRevision, prepareStudioArtifactWrite, StudioArtifactConflict, writePreparedStudioArtifactRevisions, type StudioArtifactWrite } from "./artifact-store.ts";
import { studioContentLineage } from "./audio/lineage.ts";
import type { StudioArtifactLineage } from "./audio/lineage-classes.ts";
import { studioAudioReviewSourceScope, type StudioAudioConsentScope } from "./audio/consent.ts";
import { assertStudioConsentFence, prepareStudioConsentFence, prepareStudioDecisionConsent, studioConsentStageHeldLine, withStudioConsentClearance, writeStudioDecision, type StudioDecisionSubject } from "./audio/consent-fence.ts";
import { studioRecordingsThrough } from "./audio/recording-gate.ts";
import { applyOperations, studioAfterChange, studioStaleOf } from "./change.ts";
import { productionMedium, readStudioCommission } from "./commission-store.ts";
import { isStudioEditorialStage, newStudioCallBudget, STUDIO_EDITORIAL_PRICE_LINE, studioCallBudgetId } from "./call-budget.ts";
import type { StudioPricedItem } from "./ceiling-types.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { studioDigest, studioProductionScope, type StudioBindingState, type StudioPerson, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { resolveStudioSelector, studioRecordedInputDigest } from "./graph.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "./kind.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { prepareStudioActJournal, studioWorkOrigin, type StudioActToken } from "./act-journal-store.ts";
import { asJson, type StudioAddress, type StudioReader } from "./controller-core.ts";
import { assertStudioLayerRefusalsCurrent, prepareStudioLayerRefusals, type StudioLayerWrite } from "./scope-store.ts";
import { answerStageNote, assertStageNotesCanAccept, assertStageNotesCanSendBack, loadStageBindingSource, noteStates, openNoteBodies, prepareStudioCallExecutor, readStageBinding, readStageCalls, readStageCallsHead, readStageNotes, readStageNotesHead, readStageNoteSends, readStageSourceFence, studioStageCallPath, studioStageCallsHeadPath, studioStageNotesHeadPath, StudioStageCallRefused, type StudioNoteState, type StudioStageBinding, type StudioStageCallsHead, type StudioStageNotesHead, type StudioStageNoteRecord, type StudioStageSourceFence } from "./stage-calls.ts";
import { studioDecisionConsentError, studioDecisionReviewSource } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { readStudioReviewChallenge, type StudioDecisionWritePreparation } from "./review.ts";

export interface StudioAgentCompletionInput {
  readonly output: StudioAgentOutput;
  readonly lease: AgentWorkLease;
  readonly runner?: AgentRunnerLease;
  readonly ports?: StudioAgentWorkPorts;
  readonly authority?: (tx: StateTransaction) => Promise<void>;
}

export interface PreparedAgentCompletion {
  readonly work: StudioAgentWorkRecord;
  readonly fence: StudioAgentInputFence;
  readonly instructions: StudioAgentInstructions;
  readonly operations: readonly ProviderOperation[];
}

/** Prepare the exact served material again; the transaction subsequently fences every source read. */
export async function prepareAgentCompletion(rt: StudioRuntime, address: StudioAddress, input: StudioAgentCompletionInput): Promise<PreparedAgentCompletion> {
  if (input.authority !== undefined) await rt.db.transaction(input.authority);
  await assertStudioWorkActive(rt.db, address, input.lease.workEpoch ?? null);
  if (!digestSchema.safeParse(input.output.answerDigest).success) throw new StateConflict("the received answer digest is missing or invalid");
  const work = await readAgentWork(rt.db, address, input.output.workId);
  if (!work || work.state !== "running" || work.lease === null || work.context === null || work.contextDigest === null || work.instructionsDigest === null) throw new StateConflict("work has no served context");
  if (work.startedBy.person.kind !== "person") throw new StateConflict("agent work has no human act");
  await agentWorkFinishedOrigin(rt.db, rt, address, { workId: work.workId, lease: input.lease, ...(input.runner === undefined ? {} : { runner: input.runner }) });
  if (work.contextDigest !== work.context.digest || work.context.digest !== studioDigest(work.context.items)) throw new StateConflict("invalid served context");
  const executor = input.output.executor;
  if (work.executor === "studio") {
    if (executor.kind !== "hosted" || input.lease.owner !== "studio-work" || !executor.provider || !executor.model || executor.clientId !== null || work.operationIds.length === 0) throw new StateConflict("executor does not match the work claim");
  } else if (work.executor === "assistant") {
    if (executor.kind !== "connected" || !executor.clientId || input.lease.owner !== `assistant:${executor.clientId}` || executor.promptDigest !== agentWorkChallenge(work)) throw new StateConflict("executor does not match the work claim");
  } else throw new StateConflict("work has no executor");
  if (new Set(work.operationIds).size !== work.operationIds.length) throw new StateConflict("invalid operation membership");
  const storedOperations = await Promise.all(work.operationIds.map((id) => rt.db.get<ProviderOperation>(hostedOperationPath(address.accountId, id))));
  if (storedOperations.some((operation, index) => !operation || operation.id !== work.operationIds[index] || operation.productionId !== address.productionId || (operation.state !== "settled" && operation.state !== "not_submitted"))) throw new StateConflict("work operation is unresolved");
  const operations = storedOperations as ProviderOperation[];
  if (work.executor === "studio") {
    const last = operations.filter((operation) => operation.state === "settled").at(-1);
    if (!last || last.provider !== executor.provider || last.model !== executor.model || `sha256:${last.requestDigest}` !== executor.promptDigest || last.stationId !== work.stageId || last.operationClass !== (work.kind === "read" ? "model-review" : "agent-authoring")) throw new StateConflict("executor provenance does not match the settled operation");
  }
  const instructions = instructionsFor(work, { subjectMaker: { kind: "person" }, medium: await productionMedium(rt.db, address) });
  if (instructions.digest !== work.instructionsDigest) throw new StateConflict("instructions moved");
  const fence = await prepareAgentWorkFence(rt, address, work.workId);
  const served = await assembleAgentContext(rt, address, work, input.ports, { expectedEpoch: input.lease.workEpoch ?? null, ...(input.runner === undefined ? {} : { runner: input.runner }) });
  if (served.kind === "held" && served.refusal !== undefined) throw served.refusal;
  if (served.kind !== "ready" || canonicalStateJson(served.context) !== canonicalStateJson(work.context) || studioDigest(served.sourceFence) !== studioDigest(fence.source)) throw new StateConflict("binding_moved");
  return { work, fence: await fenceAgentReviewMedia(rt, address, fence, served.parts, served.evidence, served.items, served.consent), instructions, operations };
}

export async function assertAgentCompletion(tx: StateTransaction, rt: StudioRuntime, address: StudioAddress, input: StudioAgentCompletionInput, prepared: PreparedAgentCompletion): Promise<void> {
  if (input.authority !== undefined) await input.authority(tx);
  await assertAgentWorkFenceInTransaction(tx, rt, address, prepared.fence, input.lease, input.runner);
  const current = await readAgentWork(tx, address, prepared.work.workId);
  if (canonicalStateJson(current) !== canonicalStateJson(prepared.work)) throw new StateConflict("work changed after its result was prepared");
  const operations = await Promise.all(prepared.work.operationIds.map((id) => tx.get<ProviderOperation>(hostedOperationPath(address.accountId, id))));
  if (canonicalStateJson(operations) !== canonicalStateJson(prepared.operations)) throw new StateConflict("work operations changed after preparation");
}

/** Fence every publication transaction, including immutable pages staged before the result commit. */
export function fencedAgentResultDatabase(db: StateDatabase, address: StudioAddress, epoch: string | null, authority?: (tx: StateTransaction) => Promise<void>): StateDatabase {
  return studioRecordingsThrough<StateDatabase>({
    get: db.get.bind(db),
    listActions: db.listActions.bind(db),
    transaction: (body) => db.transaction(async (tx) => {
      if (authority !== undefined) await authority(tx);
      await assertStudioWorkActive(tx, address, epoch);
      return body(tx);
    }),
  }, db);
}
function transactionRuntime(rt: StudioRuntime, tx: StateTransaction): StudioRuntime {
  const db: StateDatabase = {
    get: <T>(path: string): Promise<T | null> => tx.get<T>(path),
    transaction: <T>(body: (transaction: StateTransaction) => Promise<T>): Promise<T> => body(tx),
    listActions: () => { throw new StateConflict("action listing is unavailable inside this transaction"); },
  };
  studioRecordingsThrough(db, rt.db);
  return { ...rt, db };
}
function answerVersion(work: StudioAgentWorkRecord, medium: StudioMedium): number {
  const registry = loadStudioStageRegistry();
  const primary = medium === "audio"
    ? effectiveStageDefinition(registry, work.stageId, { medium, form: null, story: null }).definition.artifacts.primary
    : registry.byId[work.stageId].artifacts.primary;
  const revision = work.bases.find((item) => item.artifactId === primary)?.revision ?? Math.max(0, ...work.bases.map((item) => item.revision));
  return revision + 1;
}
function wireMade(output: StudioAgentOutput): unknown {
  if (!output.made) throw new StateConflict("made output is missing");
  return { ...output.made, documents: output.made.documents.map((doc) => ({ ...doc, operations: doc.operations.map((operation) => ({ ...operation, from: operation.from ?? null })) })), answers: output.answers };
}

export async function readStudioAgentCandidate(db: StudioReader, address: StudioAddress, candidateId: string): Promise<StudioAgentCandidate | null> {
  const raw = await db.get<unknown>(agentCandidatePath(address, candidateId));
  if (raw === null) return null;
  const parsed = studioAgentCandidateSchema.safeParse(raw);
  if (!parsed.success || parsed.data.candidateId !== candidateId || parsed.data.productionId !== address.productionId) throw new StateConflict("invalid candidate record");
  return parsed.data;
}

/** Produces a candidate, answers its notes, and finishes the work together. No artifact revision is accepted here. */
export async function completeAgentCandidate(rt: StudioRuntime, address: StudioAddress, input: StudioAgentCompletionInput): Promise<StudioAgentCandidate> {
  const prepared = await prepareAgentCompletion(rt, address, input);
  const { work } = prepared;
  if (input.output.kind !== "made" && input.output.kind !== "generation_request") throw new StateConflict("not candidate output");
  if ((input.output.kind === "made") !== (prepared.instructions.answerSchemaName === "agent_made")) throw new StateConflict("output does not match task");
  const checked = input.output.kind === "made"
    ? await validateAgentMade(rt, address, work, wireMade(input.output), work.context!)
    : validateAgentGeneration(work, { ...input.output.generation, answers: input.output.answers }, work.context!, await productionMedium(rt.db, address));
  if (!checked.valid) throw new StateConflict(`invalid agent output: ${checked.failures.map((failure) => `${failure.field}: ${failure.reason}`).join("; ")}`);
  const consentFence = await prepareStudioConsentFence(rt, address, prepared.fence.consent?.scope ?? { refs: [], digests: [] });
  const candidateId = `cand_${randomBytes(16).toString("hex")}`;
  const scope = studioProductionScope(address.accountId, address.productionId);
  const resultDb = fencedAgentResultDatabase(rt.db, address, input.lease.workEpoch ?? null, input.authority);
  const documents: StudioAgentCandidate["documents"] = [];
  let expectedEffects: string[] = [];
  let generation: NonNullable<StudioAgentOutput["generation"]> | null = null;
  let goesOutOfDate: string[] = [];
  if ("made" in checked.value) {
    const bases = await loadAgentBaseDocuments(rt, address, work);
    const replacements = [];
    for (const doc of checked.value.made.documents) {
      const base = bases.find((item) => item.artifactId === doc.artifactId);
      const first = doc.operations[0];
      const content = doc.operations.length === 1 && first?.op === "set" && first.path === "" && first.value !== undefined
        ? first.value as Json : applyOperations(base?.content ?? null, doc.operations);
      const contentRef = await publishJsonValue(resultDb, scope, "studio-document", content);
      const storedBase = work.bases.find((item) => item.artifactId === doc.artifactId);
      const type = artifactTypeSchema.parse(doc.artifactId.split("/", 1)[0]);
      documents.push({ artifactId: doc.artifactId, base: storedBase ? { revision: storedBase.revision, digest: storedBase.digest } : null, content: { ...contentRef, kind: "studio-document" } });
      replacements.push({ artifactId: doc.artifactId, type, revision: (storedBase?.revision ?? 0) + 1, digest: contentRef.digest, content, inputDigest: null });
    }
    expectedEffects = [...checked.value.made.expectedEffects];
    const before = await loadStudioBindingState(rt.db, address, rt.release ?? null);
    goesOutOfDate = (await studioStaleOf(rt.db, address, before, studioAfterChange(before, replacements))).map((item) => item.name);
  } else generation = checked.value.generation;
  const answers = [...checked.value.answers];
  const createdAt = new Date((rt.clock ?? Date.now)()).toISOString();
  const candidate = studioAgentCandidateSchema.parse({
    schemaVersion: 1, format: STUDIO_AGENT_CANDIDATE_FORMAT, candidateId, workId: work.workId,
    productionId: address.productionId, stageId: work.stageId, role: work.role, kind: input.output.kind,
    documents, generation, expectedEffects, answers,
    executor: { ...input.output.executor, parametersDigest: null }, instructionsDigest: work.instructionsDigest,
    context: work.context, answerDigest: input.output.answerDigest, preview: { goesOutOfDate }, operationIds: work.operationIds, state: "current", createdAt,
  });
  const headPath = agentCandidateHeadPath(address, work.stageId);
  const token = await rt.db.transaction((raw) => withStudioConsentClearance(raw, address, createdAt, consentFence, async (clearance, cleared) => {
    const staged = bufferedTransaction(cleared); const tx = staged.tx;
    await assertAgentCompletion(tx, rt, address, input, prepared);
    for (const document of candidate.documents) await verifyPublishedJsonValue(tx, scope, document.content);
    const rawHead = await tx.get<unknown>(headPath);
    const head = rawHead === null ? null : studioAgentCandidateHeadSchema.parse(rawHead);
    const old = head?.candidateId ? studioAgentCandidateSchema.parse(await tx.get(agentCandidatePath(address, head.candidateId))) : null;
    if (old && (old.productionId !== address.productionId || old.stageId !== work.stageId)) throw new StateConflict("invalid candidate head");
    if (work.from !== null && (!old || old.candidateId !== work.from.candidateId || old.state !== "sent_back")) throw new StateConflict("binding_moved");
    const completion = await agentWorkFinishedOrigin(tx, rt, address, { workId: work.workId, lease: input.lease, ...(input.runner === undefined ? {} : { runner: input.runner }) });
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), input.lease.workEpoch ?? null, studioWorkOrigin(completion.work));
    const journalToken = journal.append({ kind: "work_finished", workId: work.workId });
    const author = { kind: "agent" as const, clientId: input.output.executor.kind === "hosted" ? "studio-hosted" : input.output.executor.clientId!, onBehalfOf: address.accountId };
    const medium = answers.length === 0 ? "picture" : (await readStudioCommission(tx, address))?.medium ?? "picture";
    for (const answer of answers) await answerStageNote(transactionRuntime(rt, tx), address, { stageId: work.notesStageId!, noteId: answer.noteId, author, body: answer.body, version: answerVersion(work, medium), expectedEpoch: input.lease.workEpoch ?? null });
    await finishAgentWorkInTransaction(tx, rt, address, { workId: work.workId, lease: input.lease, ...(input.runner === undefined ? {} : { runner: input.runner }), resultId: candidateId });
    if (old?.state === "current") tx.set(agentCandidatePath(address, old.candidateId), { ...old, state: "superseded" });
    tx.create(agentCandidatePath(address, candidateId), candidate);
    tx.set(headPath, { schemaVersion: 1, format: STUDIO_AGENT_CANDIDATE_HEAD_FORMAT, candidateId });
    journal.write();
    writeStudioDecision(cleared, address, clearance, staged.flush);
    return journalToken;
  }));
  const continuation = input.authority === undefined ? rt : { ...rt, db: resultDb };
  // Stage continuations are loaded only after a candidate is recorded, outside the front-door import closure.
  if (input.authority !== undefined) await rt.db.transaction(input.authority);
  try {
    const { STUDIO_STAGE_MODULES } = await import("./stages/index.ts");
    await STUDIO_STAGE_MODULES[work.stageId].candidateRecorded?.(continuation, address, { candidateId, expectedEpoch: input.lease.workEpoch ?? null });
  }
  catch (error) { console.error("Candidate render continuation failed", failureLabel(error)); }
  if (input.authority !== undefined) await rt.db.transaction(input.authority);
  try { await deliverStudioJournalAct(continuation, address, token, input.lease.workEpoch ?? null); }
  catch (error) { console.error("Agent result continuation failed", failureLabel(error)); }
  // A request to make something again goes to the production, which checks it against what the stage makes and wakes the driver with it.
  if (candidate.kind === "generation_request" && candidate.generation !== null) {
    if (input.authority !== undefined) await rt.db.transaction(input.authority);
    try { await studioProductionRevise(continuation, address, { stageId: candidate.stageId, candidateId, generation: candidate.generation, noteIds: work.noteIds }); }
    catch (error) { console.error("Generation request refused", error instanceof Error ? error.message : typeof error); }
  }
  return candidate;
}

export interface StudioCandidateView {
  readonly candidate: StudioAgentCandidate;
  readonly viewDigest: string;
  /** Allows the decision to refresh its own review sequence without changing candidate material. */
  readonly decisionDigest: string;
  readonly targetDigest: string;
  readonly notes: readonly StudioNoteState[];
  readonly unresolvedWorkNotes: boolean;
  readonly shotQuote?: StudioShotCandidateQuote;
}

interface CandidateViewState {
  readonly candidate: StudioAgentCandidate;
  readonly work: StudioAgentWorkRecord;
  readonly head: unknown;
  readonly callsHead: StudioStageCallsHead | null;
  readonly notesHead: StudioStageNotesHead | null;
  readonly notesSourceHead: StudioStageNotesHead | null;
  readonly notesSourceRecords: readonly StudioStageNoteRecord[];
  readonly previousCandidate: unknown;
  readonly stageIds: readonly CreativeStation[];
  readonly inputHeads: readonly (StudioStageCallsHead | null)[];
  readonly source: StudioStageSourceFence;
  readonly binding: StudioStageBinding;
  readonly notes: readonly StudioNoteState[];
  readonly viewDigest: string;
  readonly workEpoch: string | null;
  readonly medium: StudioMedium;
  readonly sent: StudioAudioConsentScope;
  readonly consentHeld: boolean;
  readonly shotQuote: StudioShotCandidateQuote | null;
}

export function candidateNotes(records: readonly StudioStageNoteRecord[], candidate: StudioAgentCandidate): readonly StudioStageNoteRecord[] {
  const digest = studioCandidateTargetDigest(candidate);
  return records.filter(({ note }) => note.target?.kind === "candidate"
    && note.target.candidateId === candidate.candidateId && note.target.digest === digest);
}

function requirePerson(address: StudioAddress, person: StudioPerson): void {
  if (person.kind !== "person" || person.accountId !== address.accountId) throw new StudioStageCallRefused("not_found", "studio production not found");
}
async function candidateViewState(rt: StudioRuntime, address: StudioAddress, candidateId: string, ports?: StudioAgentWorkPorts, expectedEpoch?: string | null, allowHeld = false): Promise<CandidateViewState> {
  const db = rt.db;
  const workEpoch = (expectedEpoch === undefined ? await readStudioWorkFence(db, address) : await assertStudioWorkActive(db, address, expectedEpoch)).epoch;
  const candidate = await readStudioAgentCandidate(db, address, candidateId);
  if (!candidate || candidate.state !== "current") throw new StudioStageCallRefused("view_changed", "the candidate is no longer current");
  const work = await readAgentWork(db, address, candidate.workId);
  if (!work || work.state !== "done" || work.resultId !== candidateId || work.role !== candidate.role || work.context === null || work.instructionsDigest !== candidate.instructionsDigest || canonicalStateJson(work.context) !== canonicalStateJson(candidate.context) || canonicalStateJson(work.operationIds) !== canonicalStateJson(candidate.operationIds)) throw new StateConflict("candidate provenance is unavailable");
  const [head, callsHead, notesHead, notesSourceHead, bindingRead, effective, commission] = await Promise.all([
    db.get(agentCandidateHeadPath(address, candidate.stageId)), readStageCallsHead(db, address, candidate.stageId),
    readStageNotesHead(db, address, candidate.stageId), work.notesStageId === null ? null : readStageNotesHead(db, address, work.notesStageId),
    readStageBinding(db, address, loadStudioStageRegistry().byId[candidate.stageId], rt.release),
    loadStageBindingSource(db, address, rt.release), readStudioCommission(db, address),
  ]);
  const medium = commission?.medium ?? "picture";
  allowHeld = allowHeld && medium === "audio";
  const parsedHead = studioAgentCandidateHeadSchema.safeParse(head);
  if (!parsedHead.success || parsedHead.data.candidateId !== candidateId) throw new StudioStageCallRefused("view_changed", "the candidate is no longer current");
  if (studioDigest(effective.source) !== studioDigest(bindingRead.source)) throw new StudioStageCallRefused("view_changed", "the candidate base moved");
  for (const document of candidate.documents) {
    const current = effective.snapshots.find((item) => item.artifactId === document.artifactId);
    if ((current?.revision ?? null) !== (document.base?.revision ?? null) || (current?.digest ?? null) !== (document.base?.digest ?? null)) {
      throw new StudioStageCallRefused("view_changed", "the candidate base moved");
    }
    if (current !== undefined) await effectiveSources(rt, address, effective, current);
  }
  const notesSourceRecords = work.notesStageId === null ? [] : await readStageNotes(db, address, work.notesStageId, notesSourceHead);
  for (const answer of candidate.answers) {
    const record = notesSourceRecords.find((item) => item.note.id === answer.noteId);
    if (!record || record.withdrawal !== null || record.answer?.body !== answer.body || record.answer.version !== answerVersion(work, medium)) throw new StudioStageCallRefused("view_changed", "the candidate's note answers moved");
  }
  const previousCandidate = work.from === null ? null : await db.get(agentCandidatePath(address, work.from.candidateId));
  // The call heads the candidate was made on are those of the stages its context reads: its inputs. A call on any other stage, such as
  // the one the studio records for the Mix a moment after it is accepted, is not part of what this candidate was made from, and must
  // not make a person who loaded the page before it land read "the candidate view moved" when they accept.
  const registry = loadStudioStageRegistry();
  const definition = medium === "audio" && commission !== null
    ? effectiveStageDefinition(registry, candidate.stageId, { medium: "audio", form: commission.form, story: commission.story }).definition
    : registry.byId[candidate.stageId];
  const stageIds = definition.inputs[0] === "*"
    ? registry.inPhaseOrder.filter((stage) => stage.id !== candidate.stageId).map((stage) => stage.id)
    : definition.inputs.filter((id): id is CreativeStation => id !== "*");
  const inputHeads = await Promise.all(stageIds.map((stage) => readStageCallsHead(db, address, stage)));
  // Reconstruct the material before this candidate's own note answers and head replacement.
  // No content is invented: these overlays only hide the two writes completion itself made.
  const replay: StateDatabase = {
    get: async <T>(path: string): Promise<T | null> => {
      if (work.from !== null && path === agentCandidateHeadPath(address, work.stageId)) return { schemaVersion: 1, format: STUDIO_AGENT_CANDIDATE_HEAD_FORMAT, candidateId: work.from.candidateId } as T;
      if (work.notesStageId !== null && path === studioStageNotesHeadPath(address, work.notesStageId) && notesSourceHead !== null) {
        return { ...notesSourceHead, notes: notesSourceHead.notes.map((entry) => work.noteIds.includes(entry.id) ? { ...entry, answer: false, withdrawal: false } : entry) } as T;
      }
      return db.get<T>(path);
    },
    transaction: db.transaction.bind(db),
    listActions: db.listActions.bind(db),
  };
  studioRecordingsThrough(replay, db);
  let material: StudioAgentContextResult | null = null;
  try { material = await assembleAgentContext({ ...rt, db: replay }, address, work, ports, expectedEpoch === undefined ? undefined : { expectedEpoch }); }
  catch (error) {
    if (error instanceof StudioWorkStopped) throw error;
    if (!allowHeld) throw new StudioStageCallRefused("view_changed", "the candidate's inputs moved");
    if (!(error instanceof StateConflict) && !(error instanceof StudioStageCallRefused)) throw error;
  }
  const freshContext = material?.kind === "ready" ? material.context : null;
  const matches = freshContext !== null && (() => {
    if (canonicalStateJson(freshContext) === canonicalStateJson(candidate.context)) return true;
    if (candidate.stageId !== "shot-plan" || medium !== "picture" || candidate.kind !== "made") return false;
    const isOffer = (item: { readonly kind: string; readonly id: string }) => item.kind === "elements" && item.id === "shot-design";
    const previous = candidate.context.items.filter(isOffer), current = freshContext.items.filter(isOffer);
    // Only the price-bearing offer may move. Acceptance revalidates every selected element against the fresh offer and quote.
    return previous.length === 1 && current.length === 1
      && canonicalStateJson(candidate.context.items.filter((item) => !isOffer(item))) === canonicalStateJson(freshContext.items.filter((item) => !isOffer(item)));
  })();
  const held = !matches;
  if (!allowHeld && held) {
    if (material?.kind === "held" && material.refusal !== undefined) {
      const line = studioConsentStageHeldLine(material.refusal.reason);
      throw new StudioStageCallRefused("not_ready", line, line);
    }
    throw new StudioStageCallRefused("view_changed", "the candidate's inputs moved");
  }
  const source = material?.sourceFence ?? bindingRead.source;
  const sent = material?.kind === "ready" ? material.consent.scope : material?.consentScope ?? { refs: [], digests: [] };
  if (studioDigest(bindingRead.source) !== studioDigest(source) || studioDigest(await readStageSourceFence(db, address, source.series?.id ?? null)) !== studioDigest(source)) throw new StudioStageCallRefused("view_changed", "the candidate view moved");
  const calls = await readStageCalls(db, address, candidate.stageId, callsHead);
  const records = await readStageNotes(db, address, candidate.stageId, notesHead);
  const notes = noteStates(candidateNotes(records, candidate), await readStageNoteSends(db, address, candidate.stageId, calls));
  const binding = bindingRead.binding;
  const shotQuote = candidate.stageId === "shot-plan" && medium === "picture" && candidate.kind === "made"
    && work.context.items.some((item) => item.kind === "elements" && item.id === "shot-design")
    ? await studioShotCandidateQuote(rt, address, candidate) : null;
  const viewDigest = studioDigest({ candidate, work, head, callsHead, notesHead, notesSourceHead, notesSourceRecords, previousCandidate, inputHeads, source, binding, ...(shotQuote === null ? {} : { shotQuote: shotQuote.digest }) });
  return { candidate, work, head, callsHead, notesHead, notesSourceHead, notesSourceRecords, previousCandidate, stageIds, inputHeads, source, binding, notes, viewDigest, workEpoch, medium, sent, consentHeld: held, shotQuote };
}

async function activeCandidateViewState(rt: StudioRuntime, address: StudioAddress, candidateId: string, ports?: StudioAgentWorkPorts, expectedEpoch?: string | null, allowHeld = false): Promise<CandidateViewState> {
  const fence = await assertStudioWorkActive(rt.db, address, expectedEpoch);
  return candidateViewState(rt, address, candidateId, ports, fence.epoch, allowHeld);
}

async function assertCandidateFence(reader: StudioReader, address: StudioAddress, state: CandidateViewState): Promise<void> {
  await assertStudioWorkActive(reader, address, state.workEpoch);
  const [head, candidate, work, callsHead, notesHead, notesSourceHead, source, previousCandidate, inputHeads, commission] = await Promise.all([
    reader.get(agentCandidateHeadPath(address, state.candidate.stageId)), reader.get(agentCandidatePath(address, state.candidate.candidateId)),
    readAgentWork(reader, address, state.work.workId), readStageCallsHead(reader, address, state.candidate.stageId),
    readStageNotesHead(reader, address, state.candidate.stageId),
    state.work.notesStageId === null ? null : readStageNotesHead(reader, address, state.work.notesStageId),
    readStageSourceFence(reader, address, state.source.series?.id ?? null),
    state.work.from === null ? null : reader.get(agentCandidatePath(address, state.work.from.candidateId)),
    Promise.all(state.stageIds.map((stage) => readStageCallsHead(reader, address, stage))), readStudioCommission(reader, address),
  ]);
  const notesSourceRecords = state.work.notesStageId === null ? [] : await readStageNotes(reader, address, state.work.notesStageId, notesSourceHead);
  if ((commission?.medium ?? "picture") !== state.medium) throw new StudioStageCallRefused("view_changed", "the candidate's medium moved");
  if (studioDigest({ candidate, work, head, callsHead, notesHead, notesSourceHead, notesSourceRecords, previousCandidate, inputHeads, source, binding: state.binding, ...(state.shotQuote === null ? {} : { shotQuote: state.shotQuote.digest }) }) !== state.viewDigest) {
    throw new StudioStageCallRefused("view_changed", "the candidate view moved");
  }
}
export async function readStudioAgentCandidateView(rt: StudioRuntime, address: StudioAddress, input: { readonly person: StudioPerson; readonly candidateId: string; readonly ports?: StudioAgentWorkPorts }): Promise<StudioCandidateView> {
  requirePerson(address, input.person);
  const state = await candidateViewState(rt, address, input.candidateId, input.ports, undefined, true);
  const { viewDigest, source, shotQuote, medium: _medium, sent: _sent, consentHeld: _consentHeld, ...material } = state;
  return {
    candidate: state.candidate, viewDigest, targetDigest: studioCandidateTargetDigest(state.candidate), notes: state.notes,
    unresolvedWorkNotes: state.work.kind === "revise" && state.work.noteIds.some((id) => {
      const record = state.notesSourceRecords.find((item) => item.note.id === id);
      return !record || (record.answer === null && record.withdrawal === null);
    }),
    ...(shotQuote === null ? {} : { shotQuote }),
    decisionDigest: studioDigest({ ...material, source: { ...source, reviewSequence: null }, ...(shotQuote === null ? {} : { shotQuote: shotQuote.digest }) })
  };
}

/** A note request is checked against the displayed candidate and fenced again with its insertion. */
export async function prepareStudioCandidateNoteTarget(rt: StudioRuntime, address: StudioAddress, input: {
  readonly person: StudioPerson; readonly stageId: CreativeStation; readonly candidateId: string;
  readonly viewDigest: string; readonly ports?: StudioAgentWorkPorts;
}): Promise<{ readonly target: NonNullable<StudioStageNoteRecord["note"]["target"]>; readonly guard: (tx: StateTransaction) => Promise<void> }> {
  requirePerson(address, input.person);
  const state = await activeCandidateViewState(rt, address, input.candidateId, input.ports);
  if (state.candidate.stageId !== input.stageId || state.viewDigest !== input.viewDigest) {
    throw new StudioStageCallRefused("view_changed", "the candidate view moved");
  }
  return {
    target: { kind: "candidate", candidateId: state.candidate.candidateId, digest: studioCandidateTargetDigest(state.candidate) },
    guard: (tx) => assertCandidateFence(tx, address, state),
  };
}

type CandidateActInput = { readonly person: StudioPerson; readonly candidateId: string; readonly viewDigest: string; readonly ports?: StudioAgentWorkPorts; readonly expectedEpoch?: string | null; readonly ceilingMicros?: number | null; readonly pricedItems?: readonly StudioPricedItem[]; readonly confirmedStartsDigest?: string; readonly guard?: (reader: StudioReader) => Promise<void> };

/** A candidate's document before its lineage, which is declared once the writer knows what the document was made from. */
type CandidateWrite = Omit<StudioArtifactWrite, "lineage">;

type ShotDesignFence = { readonly digest: string; readonly shots: readonly ShotContract[]; readonly prohibitions: readonly { readonly kind: string }[]; readonly fps: number; readonly forecastDigest: string; readonly priceFence: string };
async function assertShotDesignFence(rt: StudioRuntime, address: StudioAddress, reader: StudioReader, fence: ShotDesignFence): Promise<void> {
  const offer = await studioShotElementOffer(rt, address, reader);
  await assertStudioPriceFence(reader, address, fence.priceFence);
  const forecast = await studioShotDesignForecast(rt, address, fence.shots, fence.fps, fence.prohibitions, reader);
  if (forecast.digest !== fence.forecastDigest) throw new StudioStageCallRefused("view_changed", "the shot forecast changed");
  if (offer.digest !== fence.digest) throw new StudioStageCallRefused("view_changed", "the shot design offer changed");
  const registry = loadStudioShotElementRegistry();
  for (const shot of fence.shots) {
    const failure = checkShotDesign(shot, registry, offer, fence.prohibitions)[0];
    if (failure) throw new StudioStageCallRefused("view_changed", failure.line, failure.line);
  }
}

/**Bind a candidate's whole document set against one evaluated input snapshot. */
export function bindCandidateInputDigests(bindingState: StudioBindingState, writes: readonly CandidateWrite[]): CandidateWrite[] {
  const after = studioAfterChange(bindingState, writes.map((write) => ({
    artifactId: write.artifactId, type: write.type, revision: (write.baseRevision ?? 0) + 1,
    digest: studioDigest(write.content), content: write.content, inputDigest: null,
  })));
  return writes.map((write) => {
    const inputBinding = studioRecordedInputDigest(after, write.artifactId);
    if (!inputBinding.ok) throw new StudioStageCallRefused("not_ready", `the candidate's graph inputs are unavailable: ${inputBinding.reasons.join("; ")}`,
      "The inputs for this candidate are not ready.");
    // A type with no graph inputs records no digest, as a revision the owner writes does; otherwise the stage would read Out of date.
    const digest = inputBinding.digest === null ? {} : { inputDigest: inputBinding.digest };
    if (write.artifactId === "mix" || write.artifactId === "titles") {
      const locked = resolveStudioSelector(after, "edit-decision@locked", {});
      const entry = "unavailable" in locked ? undefined : locked.entries[0];
      const edit = entry === undefined ? undefined : after.artifacts.get(entry.id);
      if (edit === undefined || entry?.digest !== edit.digest) throw new StudioStageCallRefused("not_ready", "the locked edit revision is unavailable");
      return { ...write, ...digest, inputs: [{ artifactId: edit.artifactId, revision: edit.revision, digest: edit.digest }] };
    }
    return { ...write, ...digest };
  });
}

/** The candidate's documents, binder inputs and replayed sent material, never the binding it replaces. */
export async function studioCandidateLineage(rt: StudioRuntime, address: StudioAddress, candidateId: string): Promise<StudioAudioConsentScope & { readonly held?: true }> {
  const ports = rt.agentReviewSource ? { reviewSource: rt.agentReviewSource } : undefined;
  const replay = await candidateViewState(rt, address, candidateId, ports, undefined, true);
  const candidate = replay.candidate;
  const state = (await (await loadStageBindingSource(rt.db, address, rt.release)).productionView()).state;
  const writes: CandidateWrite[] = await Promise.all(candidate.documents.map(async (doc) => ({
    ...address, artifactId: doc.artifactId, type: artifactTypeSchema.parse(doc.artifactId.split("/", 1)[0]),
    baseRevision: doc.base?.revision ?? null,
    content: await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), doc.content),
    author: { kind: "system" as const, component: "studio.candidate-lineage" }, origin: "agent_proposal" as const,
    proposalId: candidate.candidateId, summary: candidate.expectedEffects[0] ?? "Agent proposal accepted",
  })));
  const refs = new Map<string, StudioAudioConsentScope["refs"][number]>();
  for (const ref of replay.sent.refs) refs.set(`${ref.artifactId}@${ref.revision}:${ref.digest}`, ref);
  for (const write of bindCandidateInputDigests(state, writes)) {
    for (const ref of [...await studioContentLineage(rt.db, address, write.type, write.content), ...(write.inputs ?? [])]) {
      refs.set(`${ref.artifactId}@${ref.revision}:${ref.digest}`, ref);
    }
  }
  const source = replay.medium === "audio" ? await studioDecisionReviewSource(rt, address, candidate.stageId, answerVersion(replay.work, replay.medium)) : null;
  const copy = source ? studioAudioReviewSourceScope(source) : { refs: [], digests: [] };
  for (const ref of copy.refs) refs.set(`${ref.artifactId}@${ref.revision}:${ref.digest}`, ref);
  return { refs: [...refs.values()], digests: [...new Set([...replay.sent.digests, ...copy.digests])], ...(replay.consentHeld ? { held: true as const } : {}) };
}

/** Revision work carries the sent notes, even when they belong to a different stage. */
function assertRevisionNotesResolved(work: StudioAgentWorkRecord, records: readonly StudioStageNoteRecord[]): void {
  if (work.kind !== "revise") return;
  if (work.noteIds.some((id) => {
    const record = records.find((item) => item.note.id === id);
    return !record || (record.answer === null && record.withdrawal === null);
  })) throw new StudioStageCallRefused("notes_open", "Each open note needs an answer, or withdraw it, before you accept.");
}

async function assertRevisionNotesResolvedIn(reader: StudioReader, address: StudioAddress, work: StudioAgentWorkRecord): Promise<void> {
  const records = work.notesStageId === null ? [] : await readStageNotes(reader, address, work.notesStageId);
  assertRevisionNotesResolved(work, records);
}

/** Ordinary Shot list notes gate the same acceptance as candidate and revision notes. */
async function assertShotPlanNotesResolved(reader: StudioReader, address: StudioAddress, state: CandidateViewState): Promise<void> {
  if (state.candidate.stageId !== "shot-plan" || state.medium !== "picture") return;
  const calls = await readStageCalls(reader, address, "shot-plan");
  const records = await readStageNotes(reader, address, "shot-plan");
  const sends = await readStageNoteSends(reader, address, "shot-plan", calls);
  assertStageNotesCanAccept(noteStates(records.filter(({ note }) => note.target === undefined), sends));
}

/** Record the material sent to an audio candidate, including revisions whose inputs lead to a recording. */
async function candidateLineage(rt: StudioRuntime, address: StudioAddress, state: CandidateViewState, write: CandidateWrite): Promise<StudioArtifactLineage> {
  const sent = state.medium === "audio" ? state.sent.refs : state.sent.refs.filter((ref) => /^(recording|transcript)\//.test(ref.artifactId));
  const refs: ArtifactRef[] = [...(write.inputs ?? []), ...sent, ...(await studioContentLineage(rt.db, address, write.type, write.content))];
  return refs.length > 0 ? { from: "sources", refs } : { from: "no_recording_content" };
} async function prepareCandidateAcceptance(rt: StudioRuntime, address: StudioAddress, input: CandidateActInput) {
  requirePerson(address, input.person);
  const state = await activeCandidateViewState(rt, address, input.candidateId, input.ports, input.expectedEpoch);
  await assertStudioWorkActive(rt.db, address, state.workEpoch);
  if (state.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the candidate view moved");
  assertStageNotesCanAccept(state.notes);
  assertRevisionNotesResolved(state.work, state.notesSourceRecords);
  await assertShotPlanNotesResolved(rt.db, address, state);
  if (state.candidate.kind !== "made") throw new StudioStageCallRefused("not_ready", "a generation request is not a document to accept");
  const source = await loadStageBindingSource(rt.db, address, rt.release);
  if (studioDigest(source.source) !== studioDigest(state.source)) throw new StudioStageCallRefused("view_changed", "the candidate's inputs moved");
  const bindingState = (await source.productionView()).state;
  const writes: CandidateWrite[] = [];
  for (const doc of state.candidate.documents) {
    if (bindingState.layers?.sources.get(doc.artifactId)?.some((source) => source.layer.kind === "project")) {
      const line = "This candidate includes project-held content. Change it through a shared proposal instead.";
      throw new StudioStageCallRefused("not_ready", line, line);
    }
    // A planned match cut keeps its picture and its transition is set by the plan, so no working intent stands for the pair. Nothing is written.
    if (state.candidate.stageId === "bridges" && doc.artifactId.startsWith("transition-intent/") && bindingState.plan.ok
      && bindingState.plan.plan.transitions.some((transition) => transition.method === "match" && doc.artifactId === `transition-intent/${transition.id}`)) {
      const line = "This pair is a planned match cut, and its transition is set by the plan. A Transitions note cannot change it.";
      throw new StudioStageCallRefused("not_eligible", line, line);
    }
    const content = await loadJsonValue(rt.db, studioProductionScope(address.accountId, address.productionId), doc.content);
    writes.push({
      ...address, artifactId: doc.artifactId,
      type: artifactTypeSchema.parse(doc.artifactId.split("/", 1)[0]), baseRevision: doc.base?.revision ?? null,
      content, author: input.person, origin: "agent_proposal", proposalId: state.candidate.candidateId,
      summary: state.candidate.expectedEffects[0] ?? "Agent proposal accepted",
    });
  }
  const boundWrites = bindCandidateInputDigests(bindingState, writes);
  const documentWrites: StudioArtifactWrite[] = await Promise.all(boundWrites.map(async (write) => ({ ...write, lineage: await candidateLineage(rt, address, state, write) })));
  let shotDesign: ShotDesignFence | null = null;
  if (state.candidate.stageId === "shot-plan" && state.medium === "picture") {
    const changed = documentWrites.filter((write) => write.type === "shot-contract").map((write) => validateShotContract(write.content));
    if (changed.some((item) => !item.valid)) throw new StudioStageCallRefused("view_changed", "a shot contract is invalid");
    const material = state.work.context?.items.find((item) => item.kind === "elements" && item.id === "shot-design");
    if (!material && changed.some((item) => item.valid && item.value.design !== undefined)) throw new StudioStageCallRefused("view_changed", "the shot design offer was not shown");
    if (material) {
      const quote = state.shotQuote;
      if (quote === null) throw new StudioStageCallRefused("view_changed", "the candidate quote is unavailable");
      if (quote.hold !== undefined || quote.forecast === null || quote.offerDigest === null) throw new StudioStageCallRefused("not_ready", quote.hold?.line ?? "The shot list cannot be priced.", quote.hold?.line);
      if (typeof quote.starts?.ceilings.accept === "number" && input.confirmedStartsDigest !== quote.startsDigest) throw new StudioStageCallRefused("price_unconfirmed", "Confirm the price shown before accepting.");
      const constraints = validateConstraints(source.snapshots.find((item) => item.artifactId === "constraints")?.content);
      if (!constraints.valid || constraints.value.timebase.kind !== "picture") throw new StateConflict("picture constraints are unavailable");
      const after = studioAfterChange(bindingState, documentWrites.map((write) => ({ artifactId: write.artifactId, type: write.type, revision: (write.baseRevision ?? 0) + 1, digest: studioDigest(write.content), content: write.content!, inputDigest: null })));
      const checked = [...after.artifacts.values()].filter((item) => item.type === "shot-contract").map((item) => validateShotContract(item.content));
      if (checked.some((item) => !item.valid)) throw new StudioStageCallRefused("view_changed", "a shot contract is invalid");
      const shots = checked.flatMap((item) => item.valid ? [item.value] : []).sort((a, b) => a.ordinal - b.ordinal || a.id.localeCompare(b.id));
      shotDesign = { digest: quote.offerDigest, shots, prohibitions: constraints.value.prohibitions, fps: constraints.value.timebase.fps, forecastDigest: quote.forecast.digest, priceFence: quote.priceFence };
      await assertShotDesignFence(rt, address, rt.db, shotDesign);
    }
  }
  const layerWrites: StudioLayerWrite[] = documentWrites.map(({ accountId: _accountId, productionId, ...write }) => ({
    ...write, content: write.content!, layer: { kind: "production" as const, productionId },
  }));
  const [published, layerFence] = await Promise.all([
    Promise.all(documentWrites.map((write) => prepareStudioArtifactWrite(fencedAgentResultDatabase(rt.db, address, state.workEpoch), write))),
    prepareStudioLayerRefusals(rt.db, address.accountId, layerWrites),
  ]);
  return { state, published, layerFence, shotDesign, documents: documentWrites.map((write) => ({ type: write.type, content: write.content!, ...(write.inputs ? { inputs: write.inputs } : {}) })) };
}

async function candidateDecisionConsent(rt: StudioRuntime, address: StudioAddress, prepared: { readonly state: CandidateViewState; readonly documents: NonNullable<StudioDecisionSubject["documents"]> }) {
  const { state, documents } = prepared;
  const reviewSource = state.medium === "audio"
    ? await studioDecisionReviewSource(rt, address, state.candidate.stageId, answerVersion(state.work, state.medium))
    : null;
  return prepareStudioDecisionConsent(rt, address, { refs: [], documents, sent: state.sent, reviewSource });
}

/** Accept is a distinct person act. The batch revision writer retains the layer and mutation guards. */
export async function acceptStudioAgentCandidate(rt: StudioRuntime, address: StudioAddress, input: CandidateActInput): Promise<{ readonly revisions: readonly { readonly artifactId: string; readonly revision: number; readonly digest: string }[]; readonly token: StudioActToken; readonly epoch: string | null }> {
  requirePerson(address, input.person);
  const candidate = await readStudioAgentCandidate(rt.db, address, input.candidateId);
  if (candidate?.state === "current" && await productionMedium(rt.db, address) === "audio"
    && await candidateDecisionStage(rt.db, address, candidate.stageId) !== null) throw new StudioStageCallRefused("passkey_required", "this stage needs its human decision");
  const prepared = await prepareCandidateAcceptance(rt, address, input);
  const { state, published, layerFence } = prepared;
  const consentFence = await candidateDecisionConsent(rt, address, prepared);
  const committed = await rt.db.transaction(async (raw) => {
    // The quote needs transactional action queries. The cleared handle only exposes get.
    if (state.shotQuote !== null && !await studioShotQuoteCurrent(raw, state.shotQuote)) throw new StudioStageCallRefused("view_changed", "the confirmed Shot list checks or their price changed");
    return withStudioConsentClearance(raw, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentFence, async (clearance, cleared) => {
      const staged = bufferedTransaction(cleared); const tx = staged.tx;
      await assertCandidateFence(tx, address, state);
      if (prepared.shotDesign !== null) await assertShotDesignFence(rt, address, tx, prepared.shotDesign);
      await input.guard?.(tx);
      await assertRevisionNotesResolvedIn(tx, address, state.work);
      await assertShotPlanNotesResolved(tx, address, state);
      const preparedRevisions = await Promise.all(published.map((item) => prepareStudioArtifactRevision(tx, item, new Date((rt.clock ?? Date.now)()).toISOString(), state.workEpoch)));
      await assertStudioLayerRefusalsCurrent(tx, layerFence);
      const first = preparedRevisions[0]?.record;
      if (first === undefined) throw new StateConflict("candidate acceptance returned no revisions");
      const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), state.workEpoch);
      const token = journal.append({ kind: "version", stageId: state.candidate.stageId, artifactId: first.artifactId, revision: first.revision });
      const callId = `call_${studioDigest({ stageId: state.candidate.stageId, candidateId: state.candidate.candidateId }).slice(7, 39)}`;
      const quote = state.shotQuote;
      if (quote !== null && (quote.hold !== undefined || quote.forecast === null || quote.offerDigest === null)) throw new StudioStageCallRefused("not_ready", quote.hold?.line ?? "The shot list cannot be priced.", quote.hold?.line);
      if (quote !== null && quote.callId !== callId) throw new StateConflict("the accepted Shot list call identity changed");
      const preCall = quote?.slots.some((slot) => slot.kind === "gate_instrument") === true;
      const ceiling = quote === null ? input.ceilingMicros : preCall ? quote.starts?.ceilings.accept : null;
      const pricedItems = quote === null ? input.pricedItems ?? [] : quote.starts?.pricedWork?.accept.items ?? [];
      if (preCall && (typeof ceiling !== "number" || quote?.starts?.pricedWork === undefined)) throw new StateConflict("the accepted Shot list has no finite check budget");
      // Required pre-call checks draw on this same budget before the canonical call exists.
      const budget = typeof ceiling === "number" ? newStudioCallBudget(address, studioCallBudgetId("stage_call", callId), ceiling, pricedItems) : null;
      if (budget && await tx.get(budget.path) !== null) throw new StateConflict("candidate call budget already exists");
      const priorAcceptance = quote === null ? null : await readStudioShotAcceptanceReadFence(tx, address);
      if (priorAcceptance !== null && priorAcceptance.candidateId !== state.candidate.candidateId && priorAcceptance.state !== "obsolete" && priorAcceptance.readSlotsComplete !== true) throw new StudioStageCallRefused("not_ready", "The earlier Shot list is waiting for its confirmed checks.");
      if (quote !== null && preparedRevisions.some(({ record }) => !quote.shotRefs.some((ref) => ref.artifactId === record.artifactId && ref.revision === record.revision && ref.digest === record.digest))) throw new StudioStageCallRefused("view_changed", "the published shot list differs from the quote");
      const pending = quote === null ? null : studioShotAcceptanceSchema.parse({
        format: STUDIO_SHOT_ACCEPTANCE_FORMAT, state: "pending", productionId: address.productionId, candidateId: state.candidate.candidateId, callId: quote.callId,
        owner: input.person, authorizedEpoch: state.workEpoch, acceptedAt: new Date((rt.clock ?? Date.now)()).toISOString(), shotRefs: quote.shotRefs,
        studies: quote.studies, studiesReady: quote.studiesReady, offerDigest: prepared.shotDesign!.digest, forecastDigest: prepared.shotDesign!.forecastDigest,
        quoteDigest: quote.digest, startsDigest: quote.startsDigest, ceilingMicros: typeof quote.starts?.ceilings.accept === "number" ? quote.starts.ceilings.accept : null,
        items: quote.starts?.pricedWork?.accept.items ?? [], slots: quote.slots, executor: quote.executor, readSlotsComplete: !preCall,
      });
      writePreparedStudioArtifactRevisions(tx, preparedRevisions, [
        { path: agentCandidatePath(address, state.candidate.candidateId), value: { ...state.candidate, state: "accepted" }, create: false },
        ...(pending === null ? [] : [{ path: studioShotAcceptancePath(address, state.candidate.candidateId), value: pending, create: true }]),
        ...(pending === null ? [] : [{ path: studioShotAcceptanceReadFencePath(address), value: { format: "studio-shot-acceptance-read-fence-v1", candidateId: pending.candidateId }, create: false }]),
        ...(budget === null ? [] : [{ path: budget.path, value: budget.value, create: true }]),
      ], journal.mutationDocuments());
      journal.write();
      writeStudioDecision(cleared, address, clearance, staged.flush);
      return { revisions: preparedRevisions.map((item) => item.record), token };
    });
  }).catch((error: unknown) => {
    if (error instanceof StudioArtifactConflict) throw new StudioStageCallRefused("view_changed", "the candidate base moved");
    return studioDecisionConsentError(error);
  });
  return { revisions: committed.revisions.map(({ artifactId, revision, digest }) => ({ artifactId, revision, digest })), token: committed.token, epoch: state.workEpoch };
}

async function candidateDecisionStage(reader: StudioReader, address: StudioAddress, stageId: CreativeStation) {
  const commission = await readStudioCommission(reader, address);
  const registry = loadStudioStageRegistry();
  return commission?.medium === "audio"
    ? effectiveStageDefinition(registry, stageId, { medium: "audio", form: commission.form, story: commission.story }).definition.decision
    : registry.byId[stageId].decision;
}

/** Prepare the same artifact mutations for the review decision's own transaction. */
export async function prepareStudioAgentCandidateAccept(rt: StudioRuntime, address: StudioAddress, input: CandidateActInput): Promise<StudioDecisionWritePreparation> {
  const prepared = await prepareCandidateAcceptance(rt, address, input);
  const { state, published, layerFence } = prepared;
  if (state.shotQuote !== null) throw new StudioStageCallRefused("not_ready", "The Shot list must be accepted from its priced stage call.");
  const decisionStage = await candidateDecisionStage(rt.db, address, state.candidate.stageId);
  if (decisionStage === null) throw new StudioStageCallRefused("not_a_decision", "this stage does not use a passkey decision");
  const consentFence = await candidateDecisionConsent(rt, address, prepared);
  return async (reader, decisions) => {
    try { await assertStudioConsentFence(reader, address, new Date((rt.clock ?? Date.now)()).toISOString(), consentFence); }
    catch (error) { studioDecisionConsentError(error); }
    if (studioDigest(await candidateDecisionStage(reader, address, state.candidate.stageId)) !== studioDigest(decisionStage)) throw new StudioStageCallRefused("view_changed", "the candidate's decision stage moved");
    if (decisions.length === 0 || decisions.some((decision) => decision.stage !== decisionStage.humanStage || decision.decision !== "approve" || canonicalStateJson(decision.actor) !== canonicalStateJson(input.person))) {
      throw new StudioStageCallRefused("not_eligible", "the candidate requires this person's approval");
    }
    const challenge = await readStudioReviewChallenge(reader, address, decisions[0]!.challengeId);
    if (!challenge || challenge.candidateBinding?.candidateId !== input.candidateId || challenge.candidateBinding?.stageId !== state.candidate.stageId || challenge.candidateBinding?.viewDigest !== input.viewDigest ||
      challenge.challenge.stage !== decisionStage.humanStage || canonicalStateJson(challenge.actor) !== canonicalStateJson(input.person) ||
      (challenge.challenge.decision !== "approve" && !(challenge.challenge.vector?.length && challenge.challenge.vector.every((item) => item.decision === "approve")))) {
      throw new StudioStageCallRefused("view_changed", "the decision was prepared for a different candidate");
    }
    await assertCandidateFence(reader, address, state);
    if (prepared.shotDesign !== null) await assertShotDesignFence(rt, address, reader, prepared.shotDesign);
    await assertRevisionNotesResolvedIn(reader, address, state.work);
    const writes: { path: string; value: Json; create: boolean }[] = [];
    const tx: StateTransaction = {
      get: reader.get.bind(reader),
      create: (path, value) => { writes.push({ path, value: asJson(value), create: true }); },
      set: (path, value) => { writes.push({ path, value: asJson(value), create: false }); },
      delete: () => { throw new StateConflict("candidate acceptance cannot delete records"); },
    };
    const revisions = await Promise.all(published.map((item) => prepareStudioArtifactRevision(tx, item, new Date((rt.clock ?? Date.now)()).toISOString(), state.workEpoch)));
    await assertStudioLayerRefusalsCurrent(tx, layerFence);
    writePreparedStudioArtifactRevisions(tx, revisions, [{ path: agentCandidatePath(address, state.candidate.candidateId), value: { ...state.candidate, state: "accepted" }, create: false }]);
    return writes;
  };
}


/** Prepares the candidate companion to a verified passkey rejection without writing in the preparation. */
export async function prepareStudioAgentCandidateSendBack(rt: StudioRuntime, address: StudioAddress, input: {
  readonly person: StudioPerson; readonly candidateId: string; readonly viewDigest: string; readonly ports?: StudioAgentWorkPorts;
}): Promise<StudioDecisionWritePreparation> {
  requirePerson(address, input.person);
  const state = await activeCandidateViewState(rt, address, input.candidateId, input.ports, undefined, true);
  if (state.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the candidate view moved");
  const decisionStage = await candidateDecisionStage(rt.db, address, state.candidate.stageId);
  if (decisionStage === null) throw new StudioStageCallRefused("not_a_decision", "this stage does not use a passkey decision");
  return async (reader, decisions) => {
    if (studioDigest(await candidateDecisionStage(reader, address, state.candidate.stageId)) !== studioDigest(decisionStage)) throw new StudioStageCallRefused("view_changed", "the candidate's decision stage moved");
    await assertCandidateFence(reader, address, state);
    const decision = decisions[0];
    if (decisions.length !== 1 || !decision || decision.stage !== decisionStage.humanStage || decision.decision !== "reject"
      || canonicalStateJson(decision.actor) !== canonicalStateJson(input.person)) {
      throw new StudioStageCallRefused("not_eligible", "the candidate requires this person's reject decision");
    }
    const challenge = await readStudioReviewChallenge(reader, address, decision.challengeId);
    if (!challenge || challenge.challenge.decision !== "reject" || challenge.challenge.vector !== undefined || challenge.challenge.outcome !== undefined
      || challenge.challenge.stage !== decisionStage.humanStage || canonicalStateJson(challenge.actor) !== canonicalStateJson(input.person)
      || challenge.candidateBinding?.stageId !== state.candidate.stageId || challenge.candidateBinding?.candidateId !== input.candidateId
      || challenge.candidateBinding?.viewDigest !== input.viewDigest) {
      throw new StudioStageCallRefused("not_eligible", "the candidate requires a scalar reject");
    }
    const [callsHead, notesHead] = await Promise.all([
      readStageCallsHead(reader, address, state.candidate.stageId), readStageNotesHead(reader, address, state.candidate.stageId),
    ]);
    const [calls, records] = await Promise.all([
      readStageCalls(reader, address, state.candidate.stageId, callsHead), readStageNotes(reader, address, state.candidate.stageId, notesHead),
    ]);
    const notes = noteStates(candidateNotes(records, state.candidate), await readStageNoteSends(reader, address, state.candidate.stageId, calls));
    const noteIds = assertStageNotesCanSendBack(notes);
    const reason = openNoteBodies(notes).join("\n\n");
    if (decision.reason !== reason || challenge.reason !== reason) throw new StudioStageCallRefused("view_changed", "the notes changed after the decision was prepared");
    if (notes.some((note) => noteIds.includes(note.note.id) && Date.parse(decision.createdAt) <= Date.parse(note.note.createdAt))) {
      throw new StudioStageCallRefused("view_changed", "the decision must follow the notes it sends back");
    }
    const next = studioAgentCandidateSchema.parse({ ...state.candidate, state: "sent_back" });
    return [{ path: agentCandidatePath(address, state.candidate.candidateId), value: next as unknown as Json, create: false }];
  };
}
/** The person's send-back and the candidate state change are one stage-call transaction. */
export async function sendBackStudioAgentCandidate(rt: StudioRuntime, address: StudioAddress, input: CandidateActInput): Promise<{ readonly callId: string; readonly token: StudioActToken; readonly epoch: string | null }> {
  requirePerson(address, input.person);
  const state = await activeCandidateViewState(rt, address, input.candidateId, input.ports, input.expectedEpoch, true);
  if (state.viewDigest !== input.viewDigest) throw new StudioStageCallRefused("view_changed", "the candidate view moved");
  if (await candidateDecisionStage(rt.db, address, state.candidate.stageId) !== null) throw new StudioStageCallRefused("passkey_required", "this stage needs its human decision");
  const noteIds = assertStageNotesCanSendBack(state.notes, studioCandidateTargetDigest(state.candidate));
  const callId = `call_${randomBytes(16).toString("hex")}`;
  const checked = validateStageCall({
    schemaVersion: 1, id: callId, productionId: address.productionId, stageId: state.candidate.stageId,
    call: "send_back", binding: state.binding, version: answerVersion(state.work, state.medium), noteIds, actor: input.person, createdAt: new Date((rt.clock ?? Date.now)()).toISOString()
  });
  if (!checked.valid) throw new StateConflict("invalid candidate stage call");
  const token = await rt.db.transaction(async (tx) => {
    await assertCandidateFence(tx, address, state);
    await input.guard?.(tx);
    const editorial = isStudioEditorialStage(state.candidate.stageId);
    if (editorial && (await readAgentExecutor(tx, address.accountId)).choice === "studio" && typeof input.ceilingMicros !== "number")
      throw new StudioStageCallRefused("price_unconfirmed", STUDIO_EDITORIAL_PRICE_LINE, STUDIO_EDITORIAL_PRICE_LINE);
    const budget = editorial && typeof input.ceilingMicros === "number"
      ? newStudioCallBudget(address, studioCallBudgetId("stage_call", callId), input.ceilingMicros, input.pricedItems ?? []) : null;
    const callExecutor = state.candidate.stageId === "shot-plan"
      ? await prepareStudioCallExecutor(tx, address, callId, state.candidate.stageId) : null;
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), state.workEpoch);
    const journalToken = journal.append({ kind: "stage_call", stageId: state.candidate.stageId, callId });
    const next = { ...state.candidate, state: "sent_back" as const };
    const nextHead = { format: STUDIO_STAGE_CALL_HEAD_FORMAT, productionId: address.productionId, stageId: state.candidate.stageId, callIds: [...(state.callsHead?.callIds ?? []), callId] };
    assertStateMutationBudget([next, nextHead, checked.value, ...journal.mutationDocuments(), ...(budget === null ? [] : [budget.value]), ...(callExecutor === null ? [] : [callExecutor.value])]);
    tx.create(studioStageCallPath(address, state.candidate.stageId, callId), checked.value);
    if (budget !== null) tx.create(budget.path, budget.value);
    callExecutor?.write(tx);
    tx.set(studioStageCallsHeadPath(address, state.candidate.stageId), nextHead);
    tx.set(agentCandidatePath(address, input.candidateId), next);
    journal.write();
    return journalToken;
  });
  return { callId, token, epoch: state.workEpoch };
}

/**
 * What a failed continuation is logged as: the error's class name, and for a storage refusal the step it came from and the class and code of what was
 * thrown there (`StudioMediaRefused phase=persist thrown=Error/ENOSPC`). Never a message, a path or a value: each part is checked against a short pattern.
 */
export function failureLabel(error: unknown): string {
  if (!(error instanceof Error)) return typeof error;
  const detail = error as { readonly phase?: unknown; readonly thrown?: { readonly name?: unknown; readonly code?: unknown } | null };
  const part = (value: unknown, pattern: RegExp): string | null => typeof value === "string" && pattern.test(value) ? value : null;
  const phase = part(detail.phase, /^[a-z_]{1,40}$/);
  const thrownName = typeof detail.thrown === "object" && detail.thrown !== null ? part(detail.thrown.name, /^[A-Za-z0-9_]{1,64}$/) : null;
  const thrownCode = typeof detail.thrown === "object" && detail.thrown !== null ? part(detail.thrown.code, /^(?:[A-Z0-9_]{1,40}|other)$/) : null;
  return [error.name, phase === null ? null : `phase=${phase}`, thrownName === null ? null : `thrown=${thrownName}${thrownCode === null ? "" : `/${thrownCode}`}`].filter((item) => item !== null).join(" ");
}
