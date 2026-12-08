import { randomBytes } from "node:crypto";
import { STUDIO_AGENT_READ_FORMAT, STUDIO_AGENT_READ_HEAD_FORMAT, studioAgentReadHeadSchema, studioAgentReadSchema, studioAgentReadSlot, studioAgentCandidateSchema, type StudioAgentRead, type StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { providerIdSchema } from "../../../../core/src/studio/common.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Lease, type Production, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, bufferedTransaction, canonicalStateJson } from "../state-values.ts";
import { prepareAgentCompletion, assertAgentCompletion, completeAgentCandidate, fencedAgentResultDatabase, type StudioAgentCompletionInput } from "./agent-candidates.ts";
import { studioAgentGateNodes, studioAgentReadWords, studioAgentStageScope } from "./agent-context.ts";
import { agentRowMakers } from "./agent-makers.ts";
import type { StudioAgentOutput, StudioAgentRunnerLease, StudioAgentWorkLease } from "./agent-ports.ts";
import { agentCandidateHeadPath, agentCandidatePath, agentReadHeadPath, agentReadPath, readAgentWork, readStageAgentReadHead } from "./agent-records.ts";
import { validateAgentRead } from "./agent-validate.ts";
import { agentWorkFinishedOrigin, finishAgentWorkInTransaction, type StudioAgentWorkPorts } from "./agent-work.ts";
import { readStudioCommission } from "./commission-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioGateActionPayload, type StudioGateOutcome, type StudioRuntime } from "./contract.ts";
import { loadStudioCheckCalls, studioCheckStanding, studioSubjectMedia } from "./control-standing.ts";
import { finishStudioGateAction } from "./controller.ts";
import type { StudioAddress } from "./controller-core.ts";
import { STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { loadStageBindingSource } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { studioReleaseScope } from "./resume-hold.ts";
import { deliverStudioJournalAct } from "./act-journal.ts";
import { prepareStudioActJournal, studioWorkOrigin, type StudioActToken } from "./act-journal-store.ts";

const RESULT = { no_concerns: "pass", concern: "fail", inconclusive: "env_blocked" } as const;
export function newAgentReadId(): string { return `read_${randomBytes(16).toString("hex")}`; }

export async function readStudioAgentRead(db: StateDatabase, address: StudioAddress, readId: string): Promise<StudioAgentRead | null> {
  const raw = await db.get<unknown>(agentReadPath(address, readId));
  if (raw === null) return null;
  const read = studioAgentReadSchema.parse(raw);
  if (read.readId !== readId || read.productionId !== address.productionId) throw new StateConflict("invalid agent read record");
  return read;
}

/** The served manifest lives on the completed work, not in the read's schema. */
export async function readStudioAgentReadDetails(db: StateDatabase, address: StudioAddress, readId: string): Promise<{ readonly read: StudioAgentRead; readonly work: StudioAgentWorkRecord | null } | null> {
  const read = await readStudioAgentRead(db, address, readId);
  if (!read) return null;
  const work = read.workId === null ? null : await readAgentWork(db, address, read.workId);
  if (read.workId !== null && (!work || work.state !== "done" || work.resultId !== readId || work.stageId !== read.stageId || work.role !== read.role || work.context === null || work.contextDigest !== work.context.digest || work.context.digest !== studioDigest(work.context.items) || work.instructionsDigest !== read.instructionsDigest || canonicalStateJson(work.operationIds) !== canonicalStateJson(read.operationIds))) throw new StateConflict("read provenance is unavailable");
  return { read, work };
}

/** Must be called after every other transaction read. */
export async function recordAgentReadInTransaction(tx: StateTransaction, address: StudioAddress, read: StudioAgentRead, finish?: () => Promise<void>): Promise<void> {
  const { reads: oldReads } = await readStageAgentReadHead(tx, address, read.stageId);
  const slot = studioAgentReadSlot(read);
  const retained = oldReads.filter((item) => studioAgentReadSlot(item) !== slot);
  const next = studioAgentReadHeadSchema.parse({ schemaVersion: 1, format: STUDIO_AGENT_READ_HEAD_FORMAT, current: [...retained.map(({ role, readId }) => ({ role, readId })), { role: read.role, readId: read.readId }] });
  assertStateMutationBudget([read, next]);
  if (finish) await finish();
  tx.create(agentReadPath(address, read.readId), read);
  tx.set(agentReadHeadPath(address, read.stageId), next);
}

async function assertIndependent(tx: StateTransaction, address: StudioAddress, work: StudioAgentWorkRecord): Promise<void> {
  const subject = work.subject;
  if (subject === null) throw new StateConflict("read has no subject");
  if (subject.kind === "candidate") {
    const [head, raw] = await Promise.all([tx.get<{ candidateId: string | null }>(agentCandidateHeadPath(address, work.stageId)), tx.get<unknown>(agentCandidatePath(address, subject.candidateId))]);
    const candidate = studioAgentCandidateSchema.parse(raw);
    if (head?.candidateId !== subject.candidateId || candidate.state !== "current" || candidate.productionId !== address.productionId || candidate.stageId !== work.stageId || candidate.role === work.role) throw new StateConflict("read subject moved or is self-made");
    const maker = await readAgentWork(tx, address, candidate.workId);
    if (!maker || maker.state !== "done" || maker.resultId !== candidate.candidateId || maker.role !== candidate.role) throw new StateConflict("read maker is unavailable");
  } else if (subject.kind === "revision") {
    const pointer = await tx.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, subject.artifactId));
    if (!pointer || !validateStudioPointer(pointer).valid || pointer.artifactId !== subject.artifactId || pointer.revision !== subject.revision || pointer.digest !== subject.digest) throw new StateConflict("read subject moved");
    const makers = await agentRowMakers(tx, address.accountId, { layer: { kind: "production", productionId: address.productionId }, artifactId: subject.artifactId, revision: subject.revision, digest: subject.digest });
    if (makers.unknown !== null || makers.roles.has(work.role)) throw new StateConflict("read maker is unavailable or is the reader");
  }
  // Gate makers and their provenance are covered by prepareAgentWorkFence and its transaction check.
}

function gateActionLease(action: Action | null, address: StudioAddress, work: StudioAgentWorkRecord, input: StudioAgentCompletionInput): { readonly lease: Lease; readonly payload: StudioGateActionPayload } {
  if (!action || work.subject?.kind !== "gate" || action.id !== work.subject.actionId || action.productionId !== address.productionId || action.kind !== STUDIO_GATE_ACTION_KIND || action.status !== "running" || action.paid || action.owner === null || action.claimId === null || action.owner !== input.lease.owner || action.claimId !== input.lease.claimId || (action.workEpoch ?? null) !== (input.lease.workEpoch ?? null) || action.expiresAtMs === null) throw new StateConflict("gate action claim is not held by this work");
  const payload = action.payload as unknown as StudioGateActionPayload;
  if (!payload || payload.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent") throw new StateConflict("invalid agent gate action");
  if (work.inputBindingDigest !== studioDigest({ actionId: action.id, binding: payload.binding })) throw new StateConflict("gate binding moved");
  return { payload, lease: { actionId: action.id, productionId: action.productionId, owner: action.owner, claimId: action.claimId, epoch: action.epoch, expiresAtMs: action.expiresAtMs, workEpoch: action.workEpoch ?? null } };
}

export async function completeAgentRead(rt: StudioRuntime, address: StudioAddress, input: StudioAgentCompletionInput): Promise<StudioAgentRead> {
  if (input.output.kind !== "read" || !input.output.read || input.output.answers.length !== 0) throw new StateConflict("not a read output");
  const prepared = await prepareAgentCompletion(rt, address, input);
  const { work } = prepared;
  const retained = studioReleaseScope(work, input.lease.workEpoch ?? null) !== null;
  const checked = validateAgentRead(work, input.output.read, work.context!, (await readStudioCommission(rt.db, address))?.medium ?? "picture");
  if (!checked.valid) throw new StateConflict(`invalid agent read: ${checked.failures.map((failure) => `${failure.field}: ${failure.reason}`).join("; ")}`);
  if (!work.subject) throw new StateConflict("read has no subject");
  const gate = work.subject.kind === "gate" ? gateActionLease(await rt.db.get<Action>(hostedActionPath(address.accountId, work.subject.actionId)), address, work, input) : null;
  const subject = gate && work.subject.kind === "gate" ? { kind: "gate" as const, actionId: work.subject.actionId, gate: gate.payload.gate, unitId: gate.payload.unitId } : work.subject;
  const actor = { kind: "agent" as const, clientId: input.output.executor.kind === "hosted" ? "studio-hosted" : input.output.executor.clientId!, onBehalfOf: address.accountId };
  const assessmentDigest = gate?.payload.gate === "plan" && gate.payload.unitKind === "intent"
    ? studioDigest({
      schema: "studio-plan-assessment-v1", actionId: gate.lease.actionId,
      challengeId: studioDigest({ actionId: gate.lease.actionId, binding: gate.payload.binding }),
      outcome: checked.value.read.outcome === "no_concerns" ? "pass" : checked.value.read.outcome === "concern" ? "reject" : "inconclusive",
      summary: input.output.read.text, evidence: input.output.read.evidence, principal: actor,
    }) : null;
  const readId = newAgentReadId();
  const read = studioAgentReadSchema.parse({
    schemaVersion: 1, format: STUDIO_AGENT_READ_FORMAT, readId, workId: work.workId, productionId: address.productionId,
    stageId: work.stageId, role: work.role, subject, ...checked.value.read,
    ...studioAgentReadWords(work.context!, checked.value.read.evidence),
    gate: gate === null ? null : { actionId: gate.lease.actionId, result: RESULT[checked.value.read.outcome] },
    instructionsDigest: work.instructionsDigest, assessmentDigest, executor: input.output.executor,
    answerDigest: input.output.answerDigest, operationIds: work.operationIds, createdAt: new Date((rt.clock ?? Date.now)()).toISOString(),
  });
  const release = rt.release ?? STUDIO_GATE_RELEASE();
  let confirmationDigest: string | null = null;
  let journalToken: StudioActToken | undefined;
  const within = async (tx: StateTransaction): Promise<void> => {
    await assertAgentCompletion(tx, rt, address, input, prepared);
    await assertIndependent(tx, address, work);
    if (gate !== null) {
      const current = gateActionLease(await tx.get<Action>(hostedActionPath(address.accountId, gate.lease.actionId)), address, work, input);
      if (canonicalStateJson(current) !== canonicalStateJson(gate)) throw new StateConflict("gate action changed after preparation");
      const confirmations = await loadStudioCheckCalls(tx, release, rt.catalog ?? []);
      const digest = studioDigest([...confirmations.entries()].sort(([a], [b]) => a.localeCompare(b)));
      if (confirmationDigest === null || digest !== confirmationDigest) throw new StateConflict("gate confirmations moved");
    }
    const completion = await agentWorkFinishedOrigin(tx, rt, address, { workId: work.workId, lease: input.lease, ...(input.runner === undefined ? {} : { runner: input.runner }) });
    if (completion.retained !== retained) throw new StateConflict("agent completion scope changed");
    const journal = await prepareStudioActJournal(tx, address, (rt.clock ?? Date.now)(), input.lease.workEpoch ?? null, studioWorkOrigin(completion.work));
    const token = journal.append({ kind: "work_finished", workId: work.workId });
    await recordAgentReadInTransaction(tx, address, read, () => finishAgentWorkInTransaction(tx, rt, address, { workId: work.workId, lease: input.lease, ...(input.runner === undefined ? {} : { runner: input.runner }), resultId: readId }).then(() => undefined));
    journal.write();
    journalToken = token;
  };
  if (gate === null) {
    await rt.db.transaction(async (tx) => {
      const buffered = bufferedTransaction(tx);
      await within(buffered.tx);
      buffered.flush(tx);
    });
  } else {
    const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (!production) throw new StateConflict("production not found");
    const [source, commission] = await Promise.all([loadStageBindingSource(rt.db, address, release), readStudioCommission(rt.db, address)]);
    if (studioDigest(source.source) !== studioDigest(prepared.fence.source)) throw new StateConflict("binding_moved");
    const view = await source.productionView();
    const scope = studioAgentStageScope(source, view.state, commission);
    const stage = effectiveStageDefinition(loadStudioStageRegistry(), work.stageId, scope).definition;
    const unit = view.evaluation?.units.find((entry) => entry.unit.id === gate.payload.unitId && entry.unit.kind === gate.payload.unitKind)?.unit;
    if (!unit) throw new StateConflict("gate unit moved");
    const nodes = studioAgentGateNodes(view.state, scope.medium, stage, gate.payload.gate, unit.kind);
    if (nodes.length === 0) throw new StateConflict("gate read is no longer registered");
    const confirmed = await loadStudioCheckCalls(rt.db, release, rt.catalog ?? []);
    confirmationDigest = studioDigest([...confirmed.entries()].sort(([a], [b]) => a.localeCompare(b)));
    const provider = providerIdSchema.safeParse(input.output.executor.provider);
    const judgeModel = input.output.executor.kind === "hosted" && provider.success && input.output.executor.model
      ? { model: { provider: provider.data, model: input.output.executor.model }, instructionsDigest: work.instructionsDigest! } : null;
    let unknownMedia = false;
    const standings = nodes.flatMap((node) => {
      const media = studioSubjectMedia({ state: view.state, unit, node });
      if (media === null || media.length === 0) { unknownMedia = true; return []; }
      return media.map((medium) => studioCheckStanding({ node, medium, release, confirmed, judgeModel, catalog: rt.catalog ?? [] }));
    });
    const outcome: StudioGateOutcome = {
      result: RESULT[read.outcome], evidenceId: gate.lease.actionId,
      instrumentAvailable: !unknownMedia && !standings.some((standing) => "holds" in standing),
      detail: `agent read ${readId}`,
      actor,
      ...(!unknownMedia && standings.length > 0 && standings.every((standing) => "decides" in standing && standing.decides) ? {} : { decides: false as const }),
    };
    await finishStudioGateAction(fencedAgentResultDatabase(rt.db, address, input.lease.workEpoch ?? null, input.authority), address, { lease: gate.lease, expectedRevision: production.revision, outcome }, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), maxClockSkewMs: rt.maxClockSkewMs, within, preservePlanOnFinish: retained });
  }
  if (journalToken === undefined) throw new StateConflict("agent completion journal missing");
  if (input.authority !== undefined) await rt.db.transaction(input.authority);
  const continuation = input.authority === undefined ? rt : { ...rt, db: fencedAgentResultDatabase(rt.db, address, input.lease.workEpoch ?? null, input.authority) };
  try { await deliverStudioJournalAct(continuation, address, journalToken, input.lease.workEpoch ?? null); }
  catch (error) { console.error("Agent read continuation failed", error instanceof Error ? error.name : typeof error); }
  return read;
}

/** Bind this directly to StudioWorkCompletion; the optional ports supply media source checks. */
export async function completeStudioAgentOutput(
  rt: StudioRuntime,
  address: StudioAddress,
  claimed: StudioAgentWorkRecord,
  output: StudioAgentOutput,
  leases: { readonly runner?: StudioAgentRunnerLease; readonly work: StudioAgentWorkLease },
  ports?: StudioAgentWorkPorts,
  authority?: (tx: StateTransaction) => Promise<void>,
): Promise<void> {
  if (output.workId !== claimed.workId) throw new StateConflict("output names different work");
  const input: StudioAgentCompletionInput = { output, lease: leases.work, ...(leases.runner === undefined ? {} : { runner: leases.runner }), ...(ports === undefined ? {} : { ports }), ...(authority === undefined ? {} : { authority }) };
  if (output.kind === "read") await completeAgentRead(rt, address, input);
  else await completeAgentCandidate(rt, address, input);
}
