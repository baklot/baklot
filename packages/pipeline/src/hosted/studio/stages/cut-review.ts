import { readStageAgentState } from "../agent-records.ts";
import { StudioAccessRefused, type StudioAccess } from "../access.ts";
import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import { memberRequestDatabase } from "../member-fence.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import type { StageCall } from "../../../../../core/src/studio/stage-call.ts";
import type { StateDatabase } from "../../production-state.ts";
import { readStudioArtifact } from "../artifact-store.ts";
import { isStudioConsentHeldLine } from "../audio/consent-fence.ts";
import { studioRecordingsThrough } from "../audio/recording-gate.ts";
import { studioDigest, studioReviewConsumedPath } from "../contract.ts";
import { openStudioCutReview, readStudioProductionView } from "../controller.ts";
import { nowOf } from "../controller-core.ts";
import { cutLockLine, cutLockReadiness } from "../editorial/readiness.ts";
import { editorialMeasurements } from "../editorial/measurements.ts";
import { studioTransitionsRole } from "../joins/applicability.ts";
import { readStudioReviewChallenge, type StudioDecisionWritePreparation } from "../review.ts";
import { openStudioRound, prepareStudioRoundCall, recordStudioRoundCall, studioRoundStanding, studioRoundView, type StudioRoundStage } from "../rounds.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, readStageSourceFence, stageCallState, type StudioStageCallsHead, type StudioStageSourceFence } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import type { StudioAddress, StudioReader } from "../controller-core.ts";
import type { StudioRuntime } from "../contract.ts";
import { StudioStageCallRefused, type StudioStageDecisionHandler } from "../stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { editorialMade, editorialReviewSource } from "./cut.ts";
import type { StudioStageModule } from "./generic.ts";

export const CUT_ROUND: StudioRoundStage = {
  stageId: "cut-review", humanStage: "cut", subject: { kind: "production" },
  open: openStudioCutReview, opensAtCall: true, reviewMedia: { stageId: "cut-review", artifactId: "edit-decision" },
};

const CUT_INPUTS = ["cut", "continuity", "sound-edit"] as const;
type CutInput = typeof CUT_INPUTS[number] | "bridges";
interface CutCallFence {
  readonly source: StudioStageSourceFence;
  readonly calls: readonly { readonly stageId: CutInput; readonly head: StudioStageCallsHead; readonly call: StageCall }[];
}
function stableSource(source: StudioStageSourceFence): string {
  return studioDigest({ ...source, reviewSequence: null });
}
function waitingFor(stageId: CutInput): StudioStageCallRefused {
  const label = loadStudioStageRegistry().byId[stageId].label;
  const line = `This stage starts when ${label} is accepted.`;
  return new StudioStageCallRefused("not_ready", line, line);
}

/** The current human calls and their exact heads are part of the cut-lock challenge. */
export async function readCutLockCalls(rt: StudioRuntime, address: StudioAddress): Promise<CutCallFence> {
  const edit = await readStudioArtifact(rt.db, { ...address, artifactId: "edit-decision" });
  if (edit === null) throw new StudioStageCallRefused("not_ready", "Nothing is open for your call here yet.");
  const before = await readStageSourceFence(rt.db, address, null);
  const view = await readStudioProductionView(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const inputs: readonly CutInput[] = studioTransitionsRole(view.state) === "joins" ? [...CUT_INPUTS, "bridges"] : CUT_INPUTS;
  const registry = loadStudioStageRegistry();
  const calls: { stageId: CutInput; head: StudioStageCallsHead; call: StageCall; source: StudioStageSourceFence }[] = [];
  for (const stageId of inputs) {
    const { binding, source } = await readStageBinding(rt.db, address, registry.byId[stageId], rt.release ?? STUDIO_GATE_RELEASE());
    const head = await readStageCallsHead(rt.db, address, stageId);
    const call = stageCallState(await readStageCalls(rt.db, address, stageId, head), binding.digest);
    const ref = binding.artifacts.find((item) => item.artifactId === "edit-decision");
    if (!head || !call || call.call !== "accept" || call.actor.kind !== "person"
      || stageId !== "bridges" && (call.version !== edit.revision.revision
        || !ref || ref.revision !== edit.revision.revision || ref.digest !== edit.revision.digest)) throw waitingFor(stageId);
    calls.push({ stageId, head, call, source });
  }
  const source = calls[0]!.source;
  if (before.artifacts !== source.artifacts || before.production !== source.production || before.controller !== source.controller
    || calls.some((item) => stableSource(item.source) !== stableSource(source))
    || stableSource(await readStageSourceFence(rt.db, address, source.series?.id ?? null)) !== stableSource(source))
    throw new StudioStageCallRefused("view_changed", "The cut changed while its calls were read.");
  return { source, calls: calls.map(({ stageId, head, call }) => ({ stageId, head, call })) };
}

export async function assertCutLockCalls(reader: StudioReader, address: StudioAddress, fence: CutCallFence): Promise<void> {
  const source = await readStageSourceFence(reader, address, fence.source.series?.id ?? null);
  if (stableSource(source) !== stableSource(fence.source)) throw new StudioStageCallRefused("view_changed", "The cut changed since the call was prepared.");
  for (const item of fence.calls) {
    const head = await readStageCallsHead(reader, address, item.stageId);
    if (studioDigest(head) !== studioDigest(item.head)) throw new StudioStageCallRefused("view_changed", "An input call changed since the cut lock was prepared.");
    const current = stageCallState(await readStageCalls(reader, address, item.stageId, head), item.call.binding.digest);
    if (studioDigest(current) !== studioDigest(item.call) || current?.call !== "accept" || current.actor.kind !== "person") throw waitingFor(item.stageId);
  }
}
async function assertNoCutCandidate(reader: StudioReader, address: StudioAddress, fence: CutCallFence): Promise<void> {
  const [cut, sound] = await Promise.all([readStageAgentState(reader, address, "cut"), readStageAgentState(reader, address, "sound-edit")]);
  const waiting = cut.candidate?.state === "current" ? "cut" : sound.candidate?.state === "current" ? "sound-edit" : null;
  if (waiting !== null) throw new StudioStageCallRefused("not_ready", cutLockLine({ version: fence.calls[0]!.call.version, waiting, mediaReady: true, validity: "pass" })!);
}
function cutRound(fence: CutCallFence): StudioRoundStage {
  return { ...CUT_ROUND, binds: studioDigest(fence.calls) };
}
export function fencedCutRuntime(rt: StudioRuntime, address: StudioAddress, fence: CutCallFence, purpose: "decision" | "opening" = "decision"): StudioRuntime {
  const db: StateDatabase = studioRecordingsThrough({
    get: rt.db.get.bind(rt.db), listActions: rt.db.listActions.bind(rt.db),
    transaction: (body) => rt.db.transaction(async (tx) => {
      await assertCutLockCalls(tx, address, fence);
      if (purpose === "opening") await assertNoCutCandidate(tx, address, fence);
      return body(tx);
    }),
  }, rt.db);
  return { ...rt, db };
}

/** Open only a ready cut on behalf of an eligible member, fenced by their current access. */
export async function openStudioCutReviewForMember(rt: StudioRuntime, address: StudioAddress, access: StudioAccess, release: StudioGateRelease) {
  if (access.viewer.kind !== "member" || access.viewer.role !== "approver"
    || access.authorization.kind !== "member" || access.address.accountId !== address.accountId
    || access.address.productionId !== address.productionId) return null;
  const { epoch } = await assertStudioWorkActive(rt.db, address);
  const reads = { release, agentGrants: [] };
  const readiness = await cutLockReadiness(rt, address, access.person, reads);
  if (!readiness.ready) return null;
  const fence = await readCutLockCalls({ ...rt, release }, address);
  const round = cutRound(fence);
  const { view, standing } = await studioRoundStanding(rt, address, access.person, round, reads);
  if (!view.ready || view.version !== null) return null;
  const fenced = fencedCutRuntime({ ...rt, db: memberRequestDatabase(rt.db, access), release }, address, fence, "opening");
  return openStudioRound(fenced, address, round, { expectedEpoch: epoch, replaces: standing.current, deliveryRuntime: rt });
}

export const decision: StudioStageDecisionHandler = {
  id: "cut-lock",
  async view(rt, address, person, reads) {
    const readiness = await cutLockReadiness(rt, address, person, reads);
    if (!readiness.ready) return { ready: false, why: readiness.why, viewDigest: studioDigest({ readiness, person }), current: null };
    try {
      const fence = await readCutLockCalls(rt, address);
      const view = await studioRoundView(rt, address, person, cutRound(fence), reads);
      return { ready: view.ready, why: view.why, viewDigest: view.viewDigest, current: view.current };
    } catch (error) {
      if (error instanceof StudioStageCallRefused && error.code === "not_ready") {
        return { ready: false, why: error.line ?? error.message, viewDigest: studioDigest({ person, why: error.message }), current: null };
      }
      if (!(error instanceof StudioAccessRefused)) throw error;
      return { ready: false, why: "You are not asked to make this call.", viewDigest: studioDigest({ person, stage: "cut-review" }), current: null };
    }
  },
  async prepare(rt, address, input) {
    const fence = await readCutLockCalls(rt, address);
    const readiness = await cutLockReadiness(rt, address, input.person, { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] });
    if (!readiness.ready && !(input.call === "send_back" && isStudioConsentHeldLine(readiness.why))) {
      const line = readiness.why ?? "The cut is not ready.";
      throw new StudioStageCallRefused("not_ready", line, line);
    }
    return prepareStudioRoundCall(fencedCutRuntime(rt, address, fence), address, cutRound(fence), { person: input.person, viewDigest: input.viewDigest, call: input.call, reason: input.reason });
  },
  async prepared(rt, address, challengeId) {
    const challenge = await readStudioReviewChallenge(rt.db, address, challengeId);
    const expires = challenge === null ? NaN : Date.parse(challenge.expiresAt);
    if (challenge === null || challenge.challenge.stage !== "cut"
      || (challenge.challenge.decision !== "approve" && challenge.challenge.decision !== "reject")
      || !Number.isFinite(expires) || nowOf(rt) >= expires
      || await rt.db.get(studioReviewConsumedPath(address.accountId, address.productionId, challengeId)) !== null) return null;
    return { call: challenge.challenge.decision === "approve" ? "accept" : "send_back" };
  },
  async record(rt, address, input, options) {
    const fence = await readCutLockCalls(rt, address);
    const readiness = await cutLockReadiness(rt, address, input.person, { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] });
    if (!readiness.ready) {
      const challenge = isStudioConsentHeldLine(readiness.why) ? await readStudioReviewChallenge(rt.db, address, input.challengeId) : null;
      if (challenge?.challenge.decision !== "reject") {
        const line = readiness.why ?? "The cut is not ready.";
        throw new StudioStageCallRefused("not_ready", line, line);
      }
    }
    const prepareWrites: StudioDecisionWritePreparation = Object.assign(async (reader: Parameters<StudioDecisionWritePreparation>[0], decisions: Parameters<StudioDecisionWritePreparation>[1]) => {
      await assertCutLockCalls(reader, address, fence);
      await assertNoCutCandidate(reader, address, fence);
      return options.prepareWrites ? options.prepareWrites(reader, decisions) : [];
    }, { stageId: options.prepareWrites?.stageId ?? "cut-review" as const });
    return recordStudioRoundCall(fencedCutRuntime(rt, address, fence), address, cutRound(fence), { person: input.person, challengeId: input.challengeId, response: input.response }, { verifier: options.verifier, prepareWrites });
  },
};

export const stage: StudioStageModule = {
  decision, made: editorialMade, reviewSource: editorialReviewSource, reviewSourceStateOnly: true, reviewSourceDeferred: true, measurements: editorialMeasurements,
};
