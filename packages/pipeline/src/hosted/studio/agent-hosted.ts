import type { ModelRef } from "../../../../core/src/provider-vocabulary.ts";
import { validateStudioPointer, type StudioPointer } from "../../../../core/src/studio/revision.ts";
import { studioReviewRenditionFile } from "../../../../core/src/studio/review-media.ts";
import type { StatusReasonCode } from "../../../../core/src/studio/common.ts";
import type { StudioAgentHoldMedia } from "../../../../core/src/studio/agent-work.ts";
import { emptyActionOperationIndex, hostedActionOperationIndexPath, hostedOperationPath, prepareActionOperationMembership, type ProviderOperation } from "../operation-state.ts";
import { hostedActionPath, ProductionRepository, StateConflict, type Action, type Lease, type StateDatabase, type StateTransaction } from "../production-state.ts";
import { StudioAdmissionHeld } from "./admission.ts";
import { AGENT_WORK_ATTEMPT_LIMIT } from "./agent-answers.ts";
import { assembleAgentContext, STUDIO_AGENT_REVIEW_NOT_READY } from "./agent-context.ts";
import { StudioConsentHeld, STUDIO_RECORDING_WORK_HELD_DETAIL } from "./audio/consent-fence.ts";
import { instructionsFor, type StudioAgentSubjectMaker } from "./agent-instructions.ts";
import { agentRowMakers } from "./agent-makers.ts";
import type { StudioAgentOutput, StudioAgentReviewSourcePort, StudioAgentWorkRecord, StudioHostedExecutor } from "./agent-ports.ts";
import { readAgentWork, readStageAgentState } from "./agent-records.ts";
import { AGENT_STUDIO_LEASE_MS, assertAgentWorkFenceInTransaction, fenceAgentReviewMedia, holdAgentWork, prepareAgentWorkFence, recordAgentWorkOperation, recordAgentWorkSend, releaseAgentWorkClaim, studioAgentWorkActionId, supersedeAgentWork, type AgentWorkLease, type AgentRunnerLease, type StudioAgentInputFence } from "./agent-work.ts";
import { validateAgentGeneration, validateAgentMade, validateAgentRead } from "./agent-validate.ts";
import { productionMedium } from "./commission-store.ts";
import { studioArtifactPointerPath, studioDigest, type StudioGateActionPayload, type StudioRuntime } from "./contract.ts";
import { asJson, assertStudioLease, outstandingStudioActions, studioProduction, type StudioAddress } from "./controller-core.ts";
import { STUDIO_AGENT_WORK_ACTION_FORMAT, STUDIO_AGENT_WORK_ACTION_KIND, STUDIO_GATE_ACTION_FORMAT, STUDIO_GATE_ACTION_KIND } from "./kind.ts";
import { callStudioModel, StudioModelCallRefused, type StudioModelCallOptions, type StudioModelCallRequest, type StudioModelCallResult, type StudioModelPort } from "./model-call.ts";
import { readStudioPolicy } from "./production.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, studioReleaseScope, StudioWorkStopped, type StudioReviewedResumeAct } from "./resume-hold.ts";
import { loadStudioReviewItems, studioReviewMediaFor } from "./review-media.ts";
import { markStudioOpenWork } from "./open-work-index.ts";

export interface StudioHostedAgentExecutorOptions {
  readonly port: StudioModelPort;
  readonly keys: StudioModelCallOptions["keys"];
  readonly readInput: StudioModelCallOptions["readInput"];
  readonly reviewSource?: StudioAgentReviewSourcePort;
  readonly catalog?: StudioModelCallOptions["catalog"];
  readonly gateReadPin?: (rt: StudioRuntime, address: StudioAddress, payload: StudioGateActionPayload) => Promise<null | ModelRef | { readonly identity: string }>;
}

interface AgentActionPayload {
  readonly format: typeof STUDIO_AGENT_WORK_ACTION_FORMAT;
  readonly workId: string;
  readonly logicalStepId: string;
  readonly operationClass: "agent-authoring" | "model-review";
  readonly stationId: StudioAgentWorkRecord["stageId"];
}

type Transition = { readonly workId: string; readonly lease: AgentWorkLease; readonly runner: AgentRunnerLease };
class AgentMediaUnavailable extends Error { }
/** Only a never-claimed, unlinked instrument omitted from this release is inert. */
function unreviewedHeldInstrument(action: Action, address: StudioAddress, epoch: string, release: StudioReviewedResumeAct): boolean {
  const payload = action.payload as Partial<StudioGateActionPayload> | null;
  return action.productionId === address.productionId && action.kind === STUDIO_GATE_ACTION_KIND && action.paid === false
    && action.status === "pending" && action.epoch === 0 && action.owner === null && action.claimId === null && action.expiresAtMs === null
    && (action.workEpoch ?? null) === null && action.result === null && action.studioWorkId === undefined && action.studioWorkHandoff === undefined
    && action.authorizedEpoch === epoch && action.releaseHoldId === epoch
    && payload !== null && payload.format === STUDIO_GATE_ACTION_FORMAT && payload.authority === "instrument"
    && (payload.cost === "free" || payload.cost === "judged")
    && !release.instrumentGates.some((item) => item.actionId === action.id)
    && !(release.approvalReads?.some((item) => item.actionId === action.id) ?? false);
}

class HeldFollowOnChanged extends StateConflict {
  constructor() { super("held follow-on changed"); }
}
const stepOf = (work: StudioAgentWorkRecord, attempt: number): string => `agent/${work.stageId}/${work.kind}/${work.role}/${work.workId}/${work.attempt}/${attempt}`;

/** Only a new, finished and granted copy permits a free pre-admission retry. */
async function replacementReviewReady(rt: StudioRuntime, address: StudioAddress, fence: StudioAgentInputFence, transition: Transition): Promise<boolean> {
  if (rt.media === undefined || !fence.reviewMedia?.length) return false;
  // The old rendition can have moved; its remaining source and both leases must still be current.
  const { reviewMedia: _reviewMedia, ...sourceFence } = fence;
  let replaced = false;
  for (const { ref } of fence.reviewMedia) {
    let current;
    try { current = await studioReviewMediaFor(rt.db, address, ref.stageId, ref.version); }
    catch (error) { if (error instanceof StudioWorkStopped) throw error; if (error instanceof StateConflict) return false; throw error; }
    if (!current || current.state.state !== "finished" || !current.state.outputs) return false;
    const outputs = current.state.outputs, selected = ref.rendition;
    const items = selected.role === "item" || selected.role === "item-strip"
      ? await loadStudioReviewItems(rt.db, address, outputs) : null;
    const file = studioReviewRenditionFile(outputs, selected, items);
    if (!file || !Number.isSafeInteger(file.bytes) || file.bytes < 1 || file.mediaType !== ref.mediaType) return false;
    await rt.db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, rt, address, sourceFence, transition.lease, transition.runner));
    let stored;
    try { stored = await rt.media.store.stat(address, file.digest); }
    catch (error) { if (error instanceof StudioWorkStopped) throw error; return false; }
    if (!stored || stored.digest !== file.digest || stored.bytes !== file.bytes || stored.mediaType !== file.mediaType) return false;
    // readRange verifies the stored object's generation and digest before returning even one byte.
    await rt.db.transaction((tx) => assertAgentWorkFenceInTransaction(tx, rt, address, sourceFence, transition.lease, transition.runner));
    try {
      const firstByte = await rt.media.store.readRange(address, file.digest, { start: 0, end: 0 });
      if (!firstByte || firstByte.byteLength !== 1) return false;
    } catch (error) { if (error instanceof StudioWorkStopped) throw error; return false; }
    if (current.record.id === ref.reviewMediaId) {
      if (file.digest !== ref.digest || file.bytes !== ref.bytes) return false;
    } else replaced = true;
  }
  return replaced;
}

/** Read subject provenance again at admission and dispatch, not only when it was queued. */
async function subjectMaker(reader: Pick<StateTransaction, "get">, address: StudioAddress, work: StudioAgentWorkRecord): Promise<StudioAgentSubjectMaker | undefined> {
  if (work.kind !== "read") return undefined;
  const subject = work.subject;
  if (subject === null) throw new StateConflict("binding_moved");
  if (subject.kind === "gate") {
    // prepareAgentWorkFence has checked every bound gate input and its maker fences.
    return { kind: "person" };
  }
  if (subject.kind === "candidate") {
    const state = await readStageAgentState(reader, address, work.stageId);
    const candidate = state.candidate;
    if (!candidate || candidate.candidateId !== subject.candidateId || candidate.state !== "current") throw new StateConflict("binding_moved");
    const maker = await readAgentWork(reader, address, candidate.workId);
    if (!maker || maker.state !== "done" || maker.resultId !== candidate.candidateId || maker.role !== candidate.role || maker.kind === "read") throw new StateConflict("binding_moved");
    if (candidate.role === work.role) throw new StateConflict("binding_moved");
    return { kind: "agent", role: candidate.role };
  }
  const pointer = await reader.get<StudioPointer>(studioArtifactPointerPath(address.accountId, address.productionId, subject.artifactId));
  if (!pointer || !validateStudioPointer(pointer).valid || pointer.artifactId !== subject.artifactId || pointer.revision !== subject.revision || pointer.digest !== subject.digest) throw new StateConflict("binding_moved");
  const makers = await agentRowMakers(reader, address.accountId, { layer: { kind: "production", productionId: address.productionId }, artifactId: subject.artifactId, revision: subject.revision, digest: subject.digest });
  if (makers.unknown !== null || makers.roles.has(work.role)) throw new StateConflict("binding_moved");
  const role = makers.roles.values().next().value;
  return role === undefined ? { kind: "person" } : { kind: "agent", role };
}

/** Release or finish the short-lived action without restoring an older production state. */
async function closeAction(rt: StudioRuntime, address: StudioAddress, repo: ProductionRepository, lease: Lease, gate: boolean, outcome: string): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const production = await studioProduction(rt.db, address);
    try {
      if (gate) await repo.release(address.productionId, production.revision, lease);
      else await repo.finish({ productionId: address.productionId, expectedRevision: production.revision, lease, outcome: "succeeded", result: { outcome }, nextStatus: "active", nextState: production.state });
      return;
    } catch (error) {
      if (error instanceof StateConflict && error.message === "stale or expired lease") return;
      if (!(error instanceof StateConflict) || error.message !== "production revision conflict" || attempt === 2) throw error;
    }
  }
}

async function operationsOf(rt: StudioRuntime, address: StudioAddress, actionId: string, work: StudioAgentWorkRecord): Promise<ProviderOperation[]> {
  const membership = await prepareActionOperationMembership(rt.db, address.accountId, address.productionId, actionId);
  const prefix = `agent/${work.stageId}/${work.kind}/${work.role}/${work.workId}/${work.attempt}/`;
  const steps = new Set(Array.from({ length: AGENT_WORK_ATTEMPT_LIMIT }, (_, i) => stepOf(work, i + 1)));
  const operations: ProviderOperation[] = [];
  for (const id of membership.operationIds) {
    const operation = await rt.db.get<ProviderOperation>(hostedOperationPath(address.accountId, id));
    if (!operation || operation.id !== id || operation.parentActionId !== actionId || operation.productionId !== address.productionId) throw new StateConflict("agent operation membership is invalid");
    if (operation.logicalStepId.startsWith(prefix) && !steps.has(operation.logicalStepId)) throw new StateConflict("agent operation exceeds the attempt limit");
    if (steps.has(operation.logicalStepId)) operations.push(operation);
  }
  return operations;
}

function submitted(operation: ProviderOperation): boolean {
  return operation.state !== "not_submitted" && operation.state !== "reserved"
    && !(operation.state === "dispatching" && operation.dispatchConsumed === false);
}

/** P8 owns model selection, quotation, admission, dispatch and settlement. */
export function createHostedAgentExecutor(options: StudioHostedAgentExecutorOptions): StudioHostedExecutor {
  return {
    async run(rt, address, work, context) {
      const output = await context.withWorkLease(async (lease): Promise<StudioAgentOutput | null> => {
        await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
        if (work.startedBy.person.kind !== "person") throw new StateConflict("agent work was not started by a person");
        const transition: Transition = { workId: work.workId, lease, runner: context.runner };
        const gate = work.kind === "read" && work.subject?.kind === "gate";
        const gateId = gate && work.subject?.kind === "gate" ? work.subject.actionId : null;
        let actionId = gateId ?? studioAgentWorkActionId(address, work, 0);
        const repository = new ProductionRepository(rt.db, address.accountId, { ...(rt.clock ? { clock: rt.clock } : {}), maxClockSkewMs: rt.maxClockSkewMs });
        const operationClass = work.kind === "read" ? "model-review" : "agent-authoring";
        let actionLease: Lease | null = null;
        let actionClosed = false;
        let createdAction = false;
        let ignoredHeld: { readonly epoch: string; readonly releaseDigest: string; readonly actions: readonly Action[] } | null = null;
        const assertIgnoredHeld = async (tx: StateTransaction): Promise<void> => {
          if (ignoredHeld === null) return;
          const release = await readStudioReviewedRelease(tx, address, ignoredHeld.epoch);
          if (release === null || studioDigest(release) !== ignoredHeld.releaseDigest) throw new HeldFollowOnChanged();
          for (const prior of ignoredHeld.actions) {
            const current = await tx.get<Action>(hostedActionPath(address.accountId, prior.id));
            if (!current || current.id !== prior.id || studioDigest(current) !== studioDigest(prior)
              || !unreviewedHeldInstrument(current, address, ignoredHeld.epoch, release)) throw new HeldFollowOnChanged();
          }
        };
        const close = async (outcome: string, release = false): Promise<void> => {
          if (createdAction && actionLease === null) {
            const production = await studioProduction(rt.db, address);
            actionLease = await repository.claim(address.productionId, actionId, production.revision, lease.owner, lease.claimId, AGENT_STUDIO_LEASE_MS, lease.workEpoch ?? null);
            if (actionLease === null) throw new StateConflict("agent action claim was lost");
          }
          if (actionLease !== null && !actionClosed) {
            await closeAction(rt, address, repository, actionLease, gate || release, outcome);
            actionClosed = true;
          }
        };
        const hold = async (reason: StatusReasonCode, detail: string, fields: { media?: StudioAgentHoldMedia; unusable?: boolean } = {}): Promise<null> => {
          await close(reason);
          await holdAgentWork(rt, address, { ...transition, reason, detail, ...fields });
          return null;
        };
        const moved = async (finishFreeAction = false): Promise<null> => {
          let subjectMoved = false;
          try {
            await prepareAgentWorkFence(rt, address, work.workId);
            await subjectMaker(rt.db, address, work);
          } catch (error) {
            if (!(error instanceof StateConflict) || error.message !== "binding_moved") throw error;
            subjectMoved = true;
          }
          await close("binding_moved", !subjectMoved && !finishFreeAction);
          if (subjectMoved) await supersedeAgentWork(rt, address, transition);
          else await releaseAgentWorkClaim(rt, address, transition);
          return null;
        };
        try {
          let action = await rt.db.get<Action>(hostedActionPath(address.accountId, actionId));
          if (!gate) {
            let ordinal = 0;
            while (action !== null && (action.status === "succeeded" || action.status === "failed")) {
              const payload = action.payload as unknown as AgentActionPayload;
              if (action.kind !== STUDIO_AGENT_WORK_ACTION_KIND || action.productionId !== address.productionId || payload?.format !== STUDIO_AGENT_WORK_ACTION_FORMAT || payload.workId !== work.workId) throw new StateConflict("agent action identity conflict");
              const index = await rt.db.get(hostedActionOperationIndexPath(address.accountId, actionId));
              const members = index === null ? [] : await operationsOf(rt, address, actionId, work);
              if (members.some((operation) => operation.state !== "not_submitted")) return hold("submission_unknown", "The earlier result is unavailable and will not be sent again.");
              actionId = studioAgentWorkActionId(address, work, ++ordinal);
              action = await rt.db.get<Action>(hostedActionPath(address.accountId, actionId));
            }
          }
          let production = await studioProduction(rt.db, address);
          const outstanding = await outstandingStudioActions(rt.db, address);
          const others = outstanding.filter((item) => item.id !== actionId);
          if (others.length > 0) {
            const epoch = lease.workEpoch ?? null;
            const directRetry = gate && epoch !== null && work.startedBy.kind === "make_again"
              && work.authorizedEpoch === epoch && work.releaseHoldId === undefined;
            const release = directRetry && epoch !== null ? await readStudioReviewedRelease(rt.db, address, epoch) : null;
            if (!release || epoch === null || !others.every((item) => unreviewedHeldInstrument(item, address, epoch, release))) {
              await releaseAgentWorkClaim(rt, address, transition);
              return null;
            }
            ignoredHeld = { epoch, releaseDigest: studioDigest(release), actions: others };
          }
          if ((await studioProduction(rt.db, address)).revision !== production.revision) {
            await releaseAgentWorkClaim(rt, address, transition);
            return null;
          }
          if (!gate && action === null) {
            const preEnqueueFence = await prepareAgentWorkFence(rt, address, work.workId);
            const releaseScope = studioReleaseScope(work, lease.workEpoch ?? null);
            const payload: AgentActionPayload = { format: STUDIO_AGENT_WORK_ACTION_FORMAT, workId: work.workId, logicalStepId: stepOf(work, 1), operationClass, stationId: work.stageId };
            const enqueued = await repository.enqueue({
              productionId: address.productionId, expectedRevision: production.revision,
              expectedWorkEpoch: lease.workEpoch ?? null,
              nextStatus: "active", nextState: production.state,
              guard: async (tx) => {
                await assertAgentWorkFenceInTransaction(tx, rt, address, preEnqueueFence, lease, context.runner);
                const current = await readAgentWork(tx, address, work.workId);
                if (!current || current.executor !== "studio" || current.inputBindingDigest !== work.inputBindingDigest
                  || current.authorizedEpoch !== work.authorizedEpoch || current.releaseHoldId !== work.releaseHoldId) throw new StateConflict("agent work identity changed");
                if (studioReleaseScope(current, lease.workEpoch ?? null) !== releaseScope) throw new StateConflict("agent work release provenance changed");
                if (releaseScope !== null) {
                  const release = await readStudioReviewedRelease(tx, address, lease.workEpoch ?? null);
                  if (release?.holdId !== releaseScope || !release.agentWork.some((entry) => entry.workId === current.workId
                    && entry.inputBindingDigest === current.inputBindingDigest && entry.executor === "studio")) {
                    throw new StateConflict("reviewed agent work binding changed");
                  }
                }
                await subjectMaker(tx, address, current);
                await markStudioOpenWork(tx, address, (rt.clock ?? Date.now)());
              },
              action: { id: actionId, kind: STUDIO_AGENT_WORK_ACTION_KIND, paid: false, payload: asJson(payload), studioWorkId: work.workId, ...(releaseScope === null ? {} : { releaseHoldId: releaseScope }) },
            });
            createdAction = true;
            production = enqueued.production;
            action = enqueued.action;
          }
          if (!action || action.productionId !== address.productionId || action.paid) throw new StateConflict("agent action is unavailable");
          if (gate) {
            const payload = action.payload as unknown as StudioGateActionPayload;
            if (action.kind !== STUDIO_GATE_ACTION_KIND || payload?.format !== STUDIO_GATE_ACTION_FORMAT || payload.authority !== "agent") throw new StateConflict("binding_moved");
          } else {
            const payload = action.payload as unknown as AgentActionPayload;
            if (action.kind !== STUDIO_AGENT_WORK_ACTION_KIND || payload?.format !== STUDIO_AGENT_WORK_ACTION_FORMAT || payload.workId !== work.workId || payload.logicalStepId !== stepOf(work, 1) || payload.operationClass !== operationClass || payload.stationId !== work.stageId) throw new StateConflict("agent action identity conflict");
          }
          if (action.status === "succeeded" || action.status === "failed") return moved();
          if (gate) {
            const gateFence = await prepareAgentWorkFence(rt, address, work.workId);
            const expectedFingerprint = action.fingerprint;
            const expectedPayloadDigest = studioDigest(action.payload);
            await rt.db.transaction(async (tx) => {
              const path = hostedActionPath(address.accountId, actionId);
              const currentAction = await tx.get<Action>(path);
              await assertAgentWorkFenceInTransaction(tx, rt, address, gateFence, lease, context.runner);
              const currentWork = await readAgentWork(tx, address, work.workId);
              if (!currentAction || currentAction.id !== actionId || currentAction.productionId !== address.productionId
                || currentAction.kind !== STUDIO_GATE_ACTION_KIND || currentAction.paid || currentAction.fingerprint !== expectedFingerprint
                || studioDigest(currentAction.payload) !== expectedPayloadDigest || (currentAction.status !== "pending" && currentAction.status !== "running")
                || !currentWork || currentWork.executor !== "studio" || currentWork.inputBindingDigest !== work.inputBindingDigest
                || currentWork.authorizedEpoch !== work.authorizedEpoch || currentWork.releaseHoldId !== work.releaseHoldId
                || currentWork.subject?.kind !== "gate" || currentWork.subject.actionId !== actionId
                || (currentAction.studioWorkId !== undefined && currentAction.studioWorkId !== currentWork.workId)) {
                throw new StateConflict("agent work action binding changed");
              }
              if (currentAction.studioWorkId === undefined) tx.set(path, { ...currentAction, studioWorkId: currentWork.workId });
            });
          }
          const claimDb: StateDatabase = ignoredHeld === null ? rt.db : {
            get: rt.db.get.bind(rt.db),
            listActions: rt.db.listActions.bind(rt.db),
            transaction: <T>(body: (tx: StateTransaction) => Promise<T>) => rt.db.transaction(async (tx) => {
              await assertIgnoredHeld(tx);
              return body(tx);
            }),
          };
          const claimRepository = ignoredHeld === null ? repository : new ProductionRepository(claimDb, address.accountId, {
            ...(rt.clock ? { clock: rt.clock } : {}), maxClockSkewMs: rt.maxClockSkewMs,
          });
          actionLease = await claimRepository.claim(address.productionId, actionId, production.revision, lease.owner, lease.claimId, AGENT_STUDIO_LEASE_MS, lease.workEpoch ?? null);
          if (actionLease === null) {
            await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
            await releaseAgentWorkClaim(rt, address, transition);
            return null;
          }
          const bindingFence = await prepareAgentWorkFence(rt, address, work.workId);
          await rt.db.transaction(async (tx) => {
            const path = hostedActionOperationIndexPath(address.accountId, actionId);
            const index = await tx.get(path);
            const actionPath = hostedActionPath(address.accountId, actionId);
            const currentAction = await tx.get<Action>(actionPath);
            assertStudioLease(currentAction, actionLease!, address.productionId, (rt.clock ?? Date.now)(), rt.maxClockSkewMs);
            await assertAgentWorkFenceInTransaction(tx, rt, address, bindingFence, lease, context.runner);
            const currentWork = await readAgentWork(tx, address, work.workId);
            if (!currentWork || currentWork.executor !== "studio" || currentWork.inputBindingDigest !== work.inputBindingDigest
              || currentWork.authorizedEpoch !== work.authorizedEpoch || currentWork.releaseHoldId !== work.releaseHoldId
              || (currentAction.studioWorkId !== undefined && currentAction.studioWorkId !== currentWork.workId)
              || (gate && (currentWork.subject?.kind !== "gate" || currentWork.subject.actionId !== currentAction.id))) {
              throw new StateConflict("agent work action binding changed");
            }
            if (gate) await markStudioOpenWork(tx, address, (rt.clock ?? Date.now)());
            if (currentAction.studioWorkId === undefined) tx.set(actionPath, { ...currentAction, studioWorkId: currentWork.workId });
            if (index === null) tx.create(path, emptyActionOperationIndex(address.productionId, actionId));
          });
          const previous = await operationsOf(rt, address, actionId, work);
          const sent = previous.filter(submitted);
          if (sent.length > 0) {
            if (work.instructionsDigest !== null && work.context !== null) {
              for (const operation of previous) await recordAgentWorkOperation(rt, address, { ...transition, instructionsDigest: work.instructionsDigest, contextDigest: work.context.digest, operationId: operation.id });
            }
            return hold("submission_unknown", "The earlier result is unavailable and will not be sent again.");
          }
          const inputFence = await prepareAgentWorkFence(rt, address, work.workId);
          const maker = await subjectMaker(rt.db, address, work);
          const medium = await productionMedium(rt.db, address);
          const instructions = instructionsFor(work, maker === undefined ? { medium } : { subjectMaker: maker, medium });
          await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
          const assembled = await assembleAgentContext(rt, address, work, options.reviewSource === undefined ? {} : { reviewSource: options.reviewSource }, { expectedEpoch: lease.workEpoch ?? null, runner: context.runner });
          if (assembled.kind === "held") return hold(assembled.reason, assembled.detail, assembled.media ? { media: assembled.media } : {});
          if (studioDigest(assembled.sourceFence) !== studioDigest(inputFence.source)) return moved();
          const fence = await fenceAgentReviewMedia(rt, address, inputFence, assembled.parts, assembled.evidence, assembled.items, assembled.consent);
          await rt.db.transaction(async (tx) => { await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease, context.runner); await subjectMaker(tx, address, work); });
          await recordAgentWorkSend(rt, address, { ...transition, instructionsDigest: instructions.digest, context: assembled.context, fence });
          const policy = await readStudioPolicy(rt.db, address);
          await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
          const pin = gate && options.gateReadPin ? await options.gateReadPin(rt, address, action.payload as unknown as StudioGateActionPayload) : null;
          const baseRequest: StudioModelCallRequest = { operationClass, stationId: work.stageId, pin, instructions: instructions.text, parts: assembled.parts, schema: asJson(instructions.answerSchema), maxOutputTokens: instructions.maxOutputTokens };
          const readInput: StudioModelCallOptions["readInput"] = async (...args) => {
            try {
              await rt.db.transaction(async (tx) => { await assertIgnoredHeld(tx); await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease, context.runner); });
              return await options.readInput(...args);
            }
            catch (error) {
              if (error instanceof StudioWorkStopped || error instanceof HeldFollowOnChanged || error instanceof StudioConsentHeld) throw error;
              if (error instanceof StateConflict && (error.message.includes("lease") || error.message.includes("revision") || error.message === "binding_moved")) throw error;
              throw new AgentMediaUnavailable(STUDIO_AGENT_REVIEW_NOT_READY);
            }
          };
          let steering: string | null = null;
          let paidAttempts = 0;
          while (paidAttempts < AGENT_WORK_ATTEMPT_LIMIT) {
            const attempt = paidAttempts + 1;
            if (gate) actionLease = await repository.renew(address.productionId, production.revision, actionLease, AGENT_STUDIO_LEASE_MS);
            const request = steering === null ? baseRequest : { ...baseRequest, parts: [...baseRequest.parts, { kind: "text" as const, text: JSON.stringify({ validationFailure: steering }) }] };
            let answer: StudioModelCallResult | null = null;
            let answerDigest: string | null = null;
            let failure: string | null = null;
            await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
            try {
              answer = await callStudioModel(rt.db, address, { lease: actionLease, expectedRevision: production.revision }, request, options.port, {
                logicalStepId: stepOf(work, attempt), keys: options.keys, readInput, ...(options.catalog ? { catalog: options.catalog } : {}),
                commercial: policy.nonCommercial !== true, ...(rt.clock ? { clock: rt.clock } : {}), maxClockSkewMs: rt.maxClockSkewMs,
                callerGuard: async (tx) => { await assertIgnoredHeld(tx); await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease, context.runner); await subjectMaker(tx, address, work); },
              });
              answerDigest = studioDigest(answer.answer);
            } catch (error) {
              if (error instanceof StudioWorkStopped) throw error;
              await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
              const observed = await operationsOf(rt, address, actionId, work);
              for (const operation of observed) await recordAgentWorkOperation(rt, address, { ...transition, instructionsDigest: instructions.digest, contextDigest: assembled.context.digest, operationId: operation.id });
              if (error instanceof StudioModelCallRefused) {
                if (!observed.some((operation) => operation.id === error.operationId)) throw new StateConflict("the refused model operation is not in the action");
                if (error.code !== "invalid_answer") return hold("submission_unknown", error.message);
                const operation = await rt.db.get<ProviderOperation>(hostedOperationPath(address.accountId, error.operationId));
                if (!operation || operation.state !== "settled") return hold("submission_unknown", "The earlier result has not settled.");
                failure = error.failure?.kind === "parse" ? "The answer was not valid JSON."
                  : error.failure?.kind === "schema" ? `Schema ${error.failure.schemaPath} failed ${error.failure.keyword}.` : error.message;
              } else if (error instanceof StudioConsentHeld) return hold("binding_unavailable", STUDIO_RECORDING_WORK_HELD_DETAIL);
              else if (error instanceof StudioAdmissionHeld) return hold(error.reason, error.detail);
              else if (error instanceof StateConflict && error.message === "the review rendition is no longer current") {
                if (observed.length === 0 && work.operationIds.length === 0 && await replacementReviewReady(rt, address, fence, transition)) return moved(!gate);
                return hold("binding_unavailable", STUDIO_AGENT_REVIEW_NOT_READY);
              } else if (error instanceof AgentMediaUnavailable || (error instanceof StateConflict && error.message === "the model input is missing or does not match its digest")) {
                return hold("binding_unavailable", STUDIO_AGENT_REVIEW_NOT_READY);
              } else throw error;
            }
            const members = await operationsOf(rt, address, actionId, work);
            for (const operation of members) await recordAgentWorkOperation(rt, address, { ...transition, instructionsDigest: instructions.digest, contextDigest: assembled.context.digest, operationId: operation.id });
            const paid = members.filter(submitted);
            const paidSteps = new Set(paid.map((operation) => operation.logicalStepId));
            if (paid.length !== attempt || paidSteps.size !== paid.length || !paidSteps.has(stepOf(work, attempt))) throw new StateConflict("agent paid attempt membership changed");
            paidAttempts = paid.length;
            if (answer !== null) {
              if (answerDigest === null) throw new StateConflict("the agent answer digest is missing");
              const operation = members.find((item) => item.id === answer!.operationId);
              if (!operation || operation.state !== "settled" || operation.logicalStepId !== stepOf(work, attempt)) throw new StateConflict("the agent result is not settled");
              const checked = instructions.answerSchemaName === "agent_read" ? validateAgentRead(work, answer.answer, assembled.context, medium)
                : instructions.answerSchemaName === "agent_generation" ? validateAgentGeneration(work, answer.answer, assembled.context, medium)
                  : await validateAgentMade(rt, address, work, answer.answer, assembled.context);
              if (checked.valid) {
                await rt.db.transaction(async (tx) => { await assertAgentWorkFenceInTransaction(tx, rt, address, fence, lease, context.runner); await subjectMaker(tx, address, work); });
                const executor = { kind: "hosted" as const, provider: answer.provider, model: answer.model, clientId: null, promptDigest: `sha256:${operation.requestDigest}` };
                const result = { workId: work.workId, kind: instructions.answerSchemaName === "agent_read" ? "read" as const : instructions.answerSchemaName === "agent_generation" ? "generation_request" as const : "made" as const, ...checked.value, answerDigest, executor } satisfies StudioAgentOutput;
                if (gate) actionLease = await repository.renew(address.productionId, production.revision, actionLease, AGENT_STUDIO_LEASE_MS);
                else await close("completed");
                return result;
              }
              failure = checked.failures.map((item) => `${item.field}: ${item.reason}`).join("; ");
            }
            if (paidAttempts === AGENT_WORK_ATTEMPT_LIMIT) return hold("work_unusable", failure ?? "The answer could not be read.", { unusable: true });
            steering = failure ?? "The answer did not match the requested schema.";
          }
          throw new StateConflict("agent attempt limit is invalid");
        } catch (error) {
          if (error instanceof StudioWorkStopped) throw error;
          await assertStudioWorkActive(rt.db, address, lease.workEpoch ?? null);
          if (error instanceof StudioConsentHeld) return hold("binding_unavailable", STUDIO_RECORDING_WORK_HELD_DETAIL);
          if (error instanceof HeldFollowOnChanged) {
            await close("held_follow_on_changed", true);
            await releaseAgentWorkClaim(rt, address, transition);
            return null;
          }
          if (error instanceof StateConflict && (error.message === "binding_moved" || error.message === "production revision conflict" || error.message === "view_changed" || error.message === "production revision or status conflict" || error.message === "studio artifacts or reviews moved during admission" || error.message === "studio artifacts or reviews moved after admission")) return moved();
          await close("error");
          throw error;
        }
      });
      if (output !== null) await context.complete(output);
    },
  };
}
