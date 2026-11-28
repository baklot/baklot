import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import { hostedActionPath, type Action } from "../../production-state.ts";
import type { StudioAct } from "../act.ts";
import { animaticSpendStillAuthorized } from "../animatic-greenlight.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../call-budget.ts";
import { INTENT_UNIT, studioDigest, studioReviewHeadPath, type StudioMediaActionPayload, type StudioRuntime } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "../controller-core.ts";
import { studioArtifactCurrency, studioGateBinding } from "../graph.ts";
import { StudioProductionWaiting } from "../held-gates.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "../library.ts";
import { STUDIO_MEDIA_ACTION_KIND } from "../kind.ts";
import { StudioListeningAttemptsExhausted, StudioMediaSlotBusy } from "../media-jobs.ts";
import { HUMAN_CURRENCY_KEYS, loadStudioReviewState, studioCurrentVersion } from "../review.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { makeStudioListeningRough, readStudioListeningRoughAcceptance, StudioListeningRoughRefused, type StudioListeningRoughProgress } from "./listening-rough.ts";

/** Resolve the approval that authorizes this make, not the later act that happened to wake it. */
async function dueApproval(rt: StudioRuntime, address: StudioAddress): Promise<StudioAgentWorkRecord["startedBy"] | null> {
  if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) return null;
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  if (state.medium !== "audio" || !state.audioPlan?.ok) return null;
  if (state.artifacts.get("animatic")?.animatic?.audio && studioArtifactCurrency(state, "animatic").current) return null;
  if (!await animaticSpendStillAuthorized(rt.db, address, state)) return null;
  if (await readStudioListeningRoughAcceptance(rt, address) === null) return null;
  const review = await loadStudioReviewState(rt.db, address);
  const current = studioCurrentVersion(review, "plan", { kind: "production" });
  const binding = studioGateBinding(state, INTENT_UNIT, "greenlight");
  if (!current || !binding.ok || !HUMAN_CURRENCY_KEYS.every((key) => current.version.binding[key] === binding.binding[key])) return null;
  const latest = current.decisions.filter((decision) => decision.decision !== undefined).reduce<typeof current.decisions[number] | null>(
    (previous, decision) => previous === null || decision.committedSequence > previous.committedSequence ? decision : previous, null,
  );
  if (!latest || latest.decision !== "approve") return null;
  if (studioDigest(await rt.db.get(studioReviewHeadPath(address.accountId, address.productionId))) !== studioDigest(review.head)) return null;
  return { kind: "decision", stageId: "shot-plan", id: latest.id, at: latest.createdAt, person: latest.actor };
}

/** A rough starts only for an accepted, greenlit sound plan without a current rough. */
export async function studioListeningRoughDue(rt: StudioRuntime, address: StudioAddress): Promise<boolean> {
  return (await dueApproval(rt, address)) !== null;
}

/** An act wakes at most the next source or render under that act's work epoch. */
export async function advanceStudioListeningRoughAfterAct(rt: StudioRuntime, address: StudioAddress, act: StudioAct, expectedEpoch: string | null): Promise<StudioListeningRoughProgress | null> {
  if (rt.media?.tool?.listeningRough === undefined) return null;
  const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
  const runtime = { ...rt, db: fenced.db };
  const startedBy = await dueApproval(runtime, address);
  if (startedBy === null) return null;
  const accepted = await readStudioListeningRoughAcceptance(runtime, address);
  let spendBudgetId: string | undefined;
  if (act.kind === "stage_call" && accepted?.some((stage) => stage.id === act.stageId && stage.callId === act.callId)) {
    const id = studioCallBudgetId("stage_call", act.callId);
    if (await readStudioCallBudget(runtime.db, address, id) !== null) spendBudgetId = id;
  } else if (act.kind === "action_finished") {
    const action = await runtime.db.get<Action>(hostedActionPath(address.accountId, act.actionId));
    const payload = action?.payload as unknown as StudioMediaActionPayload | undefined;
    if (action?.kind === STUDIO_MEDIA_ACTION_KIND && action.spendBudgetId !== undefined && payload?.listeningAuthorization?.greenlightDecisionId === startedBy.id
      && studioDigest(payload.listeningAuthorization.stages) === studioDigest(accepted) && await readStudioCallBudget(runtime.db, address, action.spendBudgetId) !== null) {
      spendBudgetId = action.spendBudgetId;
    }
  }
  try {
    return await makeStudioListeningRough(runtime, address, { startedBy, expectedEpoch: fenced.epoch, ...(spendBudgetId === undefined ? {} : { spendBudgetId }) });
  } catch (error) {
    if (error instanceof StudioMediaSlotBusy) throw new StudioProductionWaiting();
    if (error instanceof StudioListeningAttemptsExhausted) return { kind: "held", detail: error.message };
    if (error instanceof StudioListeningRoughRefused) return { kind: "held", detail: error.message };
    throw error;
  }
}
