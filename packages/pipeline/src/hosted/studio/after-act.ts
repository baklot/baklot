import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { validateReviewSource } from "../../../../core/src/studio/review-media.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production } from "../production-state.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "./controller-core.ts";
import { StudioRendererWaiting } from "./renderer-wait.ts";
import { requestAgentWorkDispatch } from "./agent-dispatch.ts";
import { assembleAgentContext, studioAgentStageScope } from "./agent-context.ts";
import { readAgentWork, readAgentWorkIndex } from "./agent-records.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { advanceAgentGateWork, advanceAgentWork, closeProductionAgentWork } from "./agent-work.ts";
import type { StudioAgentReviewSourcePort } from "./agent-ports.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { readStudioCommission, studioCommissionPath } from "./commission-store.ts";
import { requestStudioReviewMedia } from "./review-media.ts";
import { loadStageBindingSource, readStageSourceFence, stageBindingFrom } from "./stage-calls.ts";
import { effectiveStageDefinition, loadStudioStageRegistry } from "./stage-registry.ts";
import { STUDIO_STAGE_MODULES } from "./stages/index.ts";
import { STUDIO_GENERATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { recoverDeclinedStudioAssetGeneration } from "./asset-generation-request.ts";
import { advanceStudio } from "./loop.ts";
import { isStudioState } from "./kind.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { assertStudioWorkActive, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";

export type StudioAct =
  | { readonly kind: "commission" }
  | { readonly kind: "stage_call"; readonly stageId: CreativeStation; readonly callId: string }
  | { readonly kind: "decision"; readonly stageId: CreativeStation; readonly decisionIds: readonly string[] }
  | { readonly kind: "version"; readonly stageId: CreativeStation; readonly artifactId: string; readonly revision: number }
  | { readonly kind: "proposal_accepted"; readonly proposalId: string }
  | { readonly kind: "plan_assessed"; readonly actionId: string }
  | { readonly kind: "make_again"; readonly stageId: CreativeStation; readonly workId: string }
  | { readonly kind: "work_finished"; readonly workId: string }
  | { readonly kind: "action_finished"; readonly actionId: string }
  | { readonly kind: "media_ready"; readonly stageId: CreativeStation; readonly version: number };

export const STUDIO_AFTER_ACT_ORDER = ["intent", "agent", "production", "editorial", "delivery"] as const;
type StudioAdvancer = (rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null) => Promise<void>;

async function advanceIntent(rt: StudioRuntime, address: StudioAddress, _act: StudioAct, expectedEpoch: string | null): Promise<void> {
  await advanceStudio(rt.db, address, { isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, clock: rt.clock, release: rt.release ?? STUDIO_GATE_RELEASE, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch });
}

/** Request only the current source named by a real pending read, fenced inside the index write. */
async function requestCurrentCopy(rt: StudioRuntime, address: StudioAddress, input: Parameters<StudioAgentReviewSourcePort>[2], expectedEpoch: string | null): Promise<void> {
  const media = rt.media;
  if (media === undefined || input.subject.kind !== "revision") return;
  await assertStudioWorkActive(rt.db, address, expectedEpoch);
  const subject = input.subject;
  const [loaded, commission, commissionRaw] = await Promise.all([
    loadStageBindingSource(rt.db, address, rt.release), readStudioCommission(rt.db, address), rt.db.get(studioCommissionPath(address)),
  ]);
  const scope = studioAgentStageScope(loaded, (await loaded.productionView()).state, commission);
  const stage = effectiveStageDefinition(loadStudioStageRegistry(), input.stageId, scope).definition;
  const binding = await stageBindingFrom(rt.db, address, loaded, stage, scope);
  const primary = binding.artifacts.find((item) => item.artifactId === stage.artifacts.primary);
  if (!primary || (input.version !== null && input.version !== primary.revision) ||
    !binding.artifacts.some((item) => item.artifactId === subject.artifactId && item.revision === subject.revision && item.digest === subject.digest)) return;
  const hook = STUDIO_STAGE_MODULES[input.stageId].reviewSource;
  if (hook === undefined) return;
  const source = await hook(rt, address, primary.revision, input.stageId);
  const checked = validateReviewSource(source);
  if (!checked.valid || checked.value.productionId !== address.productionId || checked.value.stageId !== input.stageId ||
    checked.value.version !== primary.revision || !checked.value.programs.some((item) => item.digest === primary.digest)) return;
  if (subject.artifactId !== primary.artifactId) {
    const matching = checked.value.tracks.flatMap((track) => track.items).filter((item) => item.source?.artifactId === subject.artifactId &&
      item.source.revision === subject.revision && item.source.digest === subject.digest);
    const revision = await readStudioArtifact(rt.db, { ...address, artifactId: primary.artifactId, revision: primary.revision });
    if (matching.length !== 1 || revision?.revision.digest !== primary.digest ||
      revision.revision.inputs?.some((ref) => ref.artifactId === subject.artifactId && ref.revision === subject.revision && ref.digest === subject.digest) !== true) return;
  }
  await requestStudioReviewMedia({ ...rt, media }, address, checked.value, null, async (tx) => {
    await assertStudioWorkActive(tx, address, expectedEpoch);
    const [current, currentCommission] = await Promise.all([
      readStageSourceFence(tx, address, loaded.source.series?.id ?? null), tx.get(studioCommissionPath(address)),
    ]);
    if (studioDigest(current) !== studioDigest(loaded.source) || studioDigest(currentCommission) !== studioDigest(commissionRaw)) {
      throw new StateConflict("view_changed");
    }
  });
}

async function advanceAgents(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null): Promise<void> {
  if (act.kind === "proposal_accepted" || act.kind === "plan_assessed" || act.kind === "action_finished") return;
  const tasks = loadStudioAgentTasks();
  const taskFor = (stageId: CreativeStation) => tasks[stageId];
  const source = rt.agentReviewSource;
  let signalVerified = act.kind !== "media_ready";
  const reviewSource: StudioAgentReviewSourcePort | undefined = source === undefined ? undefined : async (runtime, target, input) => {
    await assertStudioWorkActive(runtime.db, target, expectedEpoch);
    const answer = await source(runtime, target, input);
    await assertStudioWorkActive(runtime.db, target, expectedEpoch);
    if (act.kind === "media_ready" && input.stageId === act.stageId && answer.kind === "ready" && answer.version === act.version) signalVerified = true;
    if (answer.kind === "waiting" && signalVerified) {
      try { await requestCurrentCopy(runtime, target, input, expectedEpoch); }
      catch (error) {
        if (error instanceof StudioWorkStopped) throw error;
        if (!(error instanceof StateConflict) || error.message !== "view_changed") console.error("Review copy request failed", error instanceof Error ? error.name : typeof error);
      }
    }
    return answer;
  };
  const ports = reviewSource === undefined ? {} : { reviewSource };
  const work = await advanceAgentWork(rt, address, act, taskFor, ports, expectedEpoch);
  const gates = await advanceAgentGateWork(rt, address, act, taskFor, ports, expectedEpoch);
  if (signalVerified && reviewSource !== undefined && rt.media !== undefined) {
    const index = await readAgentWorkIndex(rt.db, address);
    const reads = await Promise.all(index.open.filter((entry) => entry.kind === "read" && (entry.state === "queued" || entry.state === "held"))
      .map((entry) => readAgentWork(rt.db, address, entry.workId)));
    for (const read of reads) {
      if (read?.subject?.kind !== "gate") continue;
      try { await assembleAgentContext(rt, address, read, { reviewSource }, { expectedEpoch }); }
      catch (error) {
        if (error instanceof StudioWorkStopped) throw error;
        console.error("Agent read preparation failed", error instanceof Error ? error.name : typeof error);
      }
    }
  }
  if (work.dispatch || gates.dispatch) {
    const result = await requestAgentWorkDispatch(rt, address, expectedEpoch);
    if (!result.ok) throw result.error;
  }
}

/** Advance intent before agent work, so gate actions exist before the agent step. */
export const STUDIO_AFTER_ACT_STEPS: readonly { readonly name: (typeof STUDIO_AFTER_ACT_ORDER)[number]; readonly run: StudioAdvancer }[] = [
  { name: "intent", run: advanceIntent },
  { name: "agent", run: advanceAgents },
];

/** Advance each installed owner in order after the act's record has been written. */
export async function afterStudioAct(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch?: string | null): Promise<"delivered" | "stopped"> {
  let epoch: string | null | undefined = expectedEpoch;
  try {
    const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
    rt = { ...rt, db: fenced.db };
    epoch = fenced.epoch;
    const production = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
    if (production !== null && !isStudioState(production.state) && address.productionId !== STUDIO_LIBRARY_PRODUCTION_ID) {
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (production !== null && (production.status === "completed" || production.status === "cancelled")) {
      await closeProductionAgentWork(rt, address, { expectedEpoch: epoch });
      await assertStudioWorkActive(rt.db, address, epoch);
      return "delivered";
    }
    if (act.kind === "action_finished") {
      const action = await rt.db.get<Action>(hostedActionPath(address.accountId, act.actionId));
      if (!action || action.id !== act.actionId || action.productionId !== address.productionId ||
        (action.kind !== STUDIO_MEDIA_ACTION_KIND && action.kind !== STUDIO_GENERATE_ACTION_KIND && action.kind !== STUDIO_INTERPRET_ACTION_KIND) ||
        (action.status !== "succeeded" && action.status !== "failed")) throw new StateConflict("finished action unavailable");
      if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
        const library = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
        if (!isStudioLibrary(library) || action.kind !== STUDIO_MEDIA_ACTION_KIND) throw new StateConflict("finished library action unavailable");
        // Library jobs have no production intent. The sweep still settles their ledger and retains every open liability.
        await recoverDeclinedStudioAssetGeneration(rt.db, address.accountId, act.actionId, (rt.clock ?? Date.now)());
        await assertStudioWorkActive(rt.db, address, epoch);
        return "delivered";
      }
    }
    for (const step of STUDIO_AFTER_ACT_STEPS) {
      if (step.name === "agent" && (act.kind === "proposal_accepted" || act.kind === "plan_assessed" || act.kind === "action_finished")) continue;
      await assertStudioWorkActive(rt.db, address, epoch);
      try { await step.run(rt, address, act, epoch); }
      catch (error) {
        if (act.kind !== "action_finished" || !(error instanceof StudioRendererWaiting)) throw error;
      }
    }
    await assertStudioWorkActive(rt.db, address, epoch);
    return "delivered";
  } catch (error) {
    if (error instanceof StudioWorkStopped) return "stopped";
    const fence = await readStudioWorkFence(rt.db, address);
    if (fence.state !== "active" || (epoch !== undefined && fence.epoch !== epoch)) return "stopped";
    throw error;
  }
}
