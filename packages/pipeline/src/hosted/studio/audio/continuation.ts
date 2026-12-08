import type { StudioAgentWorkRecord } from "../../../../../core/src/studio/agent-work.ts";
import type { StudioAct } from "../act.ts";
import { animaticSpendStillAuthorized } from "../animatic-greenlight.ts";
import { readStudioCallBudget, readStudioFiniteCallBudgetId, studioCallBudgetId, studioDecisionBudgetId } from "../call-budget.ts";
import { INTENT_UNIT, studioDigest, studioReviewHeadPath, type StudioListeningRoughAuthorization, type StudioRuntime } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "../controller-core.ts";
import { studioArtifactCurrency, studioGateBinding } from "../graph.ts";
import { StudioProductionWaiting } from "../held-gates.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "../library.ts";
import { StudioListeningAttemptsExhausted, StudioMediaSlotBusy } from "../media-jobs.ts";
import { HUMAN_CURRENCY_KEYS } from "../human-currency.ts";
import { loadStudioReviewState, studioCurrentVersion } from "../review.ts";
import { readStudioPreparedPrice } from "../price-fence.ts";
import { readStageCalls, readStageCallsHead } from "../stage-calls.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { studioReviewMediaFor, studioViewingDigests } from "../review-media.ts";
import { StudioRoundRefused, studioRoundStanding } from "../rounds.ts";
import { openStudioScreening, SCREENING_ROUND } from "../screening.ts";
import { StudioStageCallRefused } from "../stage-calls.ts";
import { readStudioListeningAcceptance, type StudioListeningAcceptance } from "./acceptance-order.ts";
import { makeStudioListeningRough, readStudioListeningRoughAcceptance, StudioListeningRoughRefused, type StudioListeningRoughProgress } from "./listening-rough.ts";

/** Resolve the approval that authorizes this make, not the later act that happened to wake it. */
async function dueApproval(rt: StudioRuntime, address: StudioAddress): Promise<StudioAgentWorkRecord["startedBy"] | null> {
  if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) return null;
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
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

/** Only the acceptance committed last can have priced the missing listening sources. */
export async function listeningBudget(
  rt: StudioRuntime, address: StudioAddress, startedBy: Pick<StudioAgentWorkRecord["startedBy"], "id">,
  accepted: StudioListeningRoughAuthorization["stages"], latest: StudioListeningAcceptance | null,
): Promise<string | undefined> {
  if (latest === null || latest.budgetId === null) return undefined;
  if (latest.kind === "decision") {
    if (latest.stageId !== "shot-plan" || latest.id !== startedBy.id) return undefined;
    const decisionBudget = await studioDecisionBudgetId(rt.db, address, latest.id);
    if (decisionBudget !== latest.budgetId) return undefined;
    const prepared = await readStudioPreparedPrice(rt.db, address, decisionBudget.slice("decision:".length));
    const budget = await readStudioCallBudget(rt.db, address, latest.budgetId);
    if (budget === null || budget.allowance === undefined || prepared === null || typeof prepared.ceilingMicros !== "number" || prepared.ceilingMicros !== budget.ceilingMicros) return undefined;
  } else {
    const stage = accepted.find((item) => item.id === latest.stageId && item.callId === latest.id);
    if (!stage || latest.budgetId !== studioCallBudgetId("stage_call", stage.callId)) return undefined;
    const head = await readStageCallsHead(rt.db, address, stage.id);
    if (studioDigest(head) !== stage.headDigest) return undefined;
    const call = (await readStageCalls(rt.db, address, stage.id, head)).find((item) => item.id === stage.callId);
    if (!call || call.call !== "accept" || await readStudioFiniteCallBudgetId(rt.db, address, latest.budgetId) === null) return undefined;
  }
  return latest.budgetId;
}
/** A finished sound review opens for its current independent screeners, just as a picture animatic does. */
export async function advanceStudioListeningScreening(rt: StudioRuntime, address: StudioAddress, expectedEpoch?: string | null): Promise<void> {
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE());
  const rough = state.artifacts.get("animatic");
  if (state.medium !== "audio" || !rough?.animatic?.audio || !studioArtifactCurrency(state, "animatic").current) return;
  const media = await studioReviewMediaFor(rt.db, address, "screening", rough.revision);
  if (media === null || studioViewingDigests(media).length === 0) return;
  const reads = { release: rt.release ?? STUDIO_GATE_RELEASE(), agentGrants: [] };
  const owner = { kind: "person" as const, accountId: address.accountId };
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const { view, standing } = await studioRoundStanding(rt, address, owner, SCREENING_ROUND, reads);
      const named = standing.frozen !== null && standing.frozen.length === standing.live.length
        && standing.frozen.every((id, index) => id === standing.live[index]);
      if ((view.version !== null && (named || standing.current.decisions > 0)) || standing.live.length === 0) return;
      await openStudioScreening(rt, address, { ...(expectedEpoch === undefined ? {} : { expectedEpoch }), replaces: standing.current });
      return;
    } catch (error) {
      if (error instanceof StudioRoundRefused && error.code === "not_ready") return;
      if ((error instanceof StudioRoundRefused || error instanceof StudioStageCallRefused) && error.code === "view_changed" && attempt < 2) continue;
      throw error;
    }
  }
}


/** An act wakes at most the next source or render under that act's work epoch. */
export async function advanceStudioListeningRoughAfterAct(rt: StudioRuntime, address: StudioAddress, _act: StudioAct, expectedEpoch: string | null): Promise<StudioListeningRoughProgress | null> {
  if (rt.media?.tool?.listeningRough === undefined) return null;
  const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
  const runtime = { ...rt, db: fenced.db };
  await advanceStudioListeningScreening(runtime, address, fenced.epoch);
  const startedBy = await dueApproval(runtime, address);
  if (startedBy === null) return null;
  const accepted = await readStudioListeningRoughAcceptance(runtime, address);
  if (accepted === null) return null;
  const latest = await readStudioListeningAcceptance(runtime.db, address);
  const spendBudgetId = await listeningBudget(runtime, address, startedBy, accepted, latest);
  try {
    return await makeStudioListeningRough(runtime, address, { startedBy, expectedEpoch: fenced.epoch, expectedStages: accepted, expectedAcceptance: latest, ...(spendBudgetId === undefined ? {} : { spendBudgetId }) });
  } catch (error) {
    if (error instanceof StudioMediaSlotBusy) throw new StudioProductionWaiting();
    if (error instanceof StudioListeningAttemptsExhausted) return { kind: "held", detail: error.message };
    if (error instanceof StudioListeningRoughRefused) return { kind: "held", detail: error.message };
    throw error;
  }
}
