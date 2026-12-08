import type { StateDatabase, StateTransaction } from "../../production-state.ts";
import type { StudioGateRelease } from "../../../../../core/src/studio/gate-release.ts";
import { animaticGreenlightDecisionId, StudioGreenlightGone } from "../animatic-greenlight.ts";
import { studioDigest, type StudioListeningRoughAuthorization, type StudioRuntime } from "../contract.ts";
import { loadStudioBindingState } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { readStageBinding, readStageCalls, readStageCallsHead, stageCallState } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";

export const STUDIO_LISTENING_ACCEPTANCE_HELD_DETAIL = "The transcript or transitions are no longer accepted. Nothing was sent, and nothing stays reserved.";

export class StudioListeningAcceptanceGone extends Error {
  constructor() {
    super("the listening rough sources are no longer accepted");
    this.name = "StudioListeningAcceptanceGone";
  }
}

type Acceptance = StudioListeningRoughAuthorization["stages"][number];

/** Read each current call together with the exact artifact revisions it accepted. */
export async function readStudioListeningRoughAcceptance(rt: Pick<StudioRuntime, "db" | "release">, address: StudioAddress): Promise<readonly Acceptance[] | null> {
  const accepted: Acceptance[] = [];
  for (const id of ["pages", "bridges"] as const) {
    const stage = loadStudioStageRegistry().byId[id];
    if (!stage) return null;
    const head = await readStageCallsHead(rt.db, address, id);
    const { binding } = await readStageBinding(rt.db, address, stage, rt.release ?? STUDIO_GATE_RELEASE());
    const call = stageCallState(await readStageCalls(rt.db, address, id, head), binding.digest);
    if (call?.call !== "accept" || studioDigest(call.binding.artifacts) !== studioDigest(binding.artifacts) || studioDigest(await readStageCallsHead(rt.db, address, id)) !== studioDigest(head)) return null;
    accepted.push({ id, callId: call.id, bindingDigest: binding.digest, headDigest: studioDigest(head), artifacts: binding.artifacts });
  }
  return accepted;
}

/** Call heads do not move the studio artifact or review fences, so compare them in every spending transaction. */
export async function assertStudioListeningCallsCurrent(reader: Pick<StateTransaction, "get">, address: StudioAddress, authorization: StudioListeningRoughAuthorization): Promise<void> {
  if (authorization.stages.length !== 2 || authorization.stages[0]?.id !== "pages" || authorization.stages[1]?.id !== "bridges") throw new StudioListeningAcceptanceGone();
  for (const stage of authorization.stages) {
    const head = await readStageCallsHead(reader, address, stage.id);
    if (studioDigest(head) !== stage.headDigest) throw new StudioListeningAcceptanceGone();
    const call = stageCallState(await readStageCalls(reader, address, stage.id, head), stage.bindingDigest);
    if (call?.call !== "accept" || call.id !== stage.callId || studioDigest(call.binding.artifacts) !== studioDigest(stage.artifacts)) throw new StudioListeningAcceptanceGone();
  }
}

/** Recheck the recorded greenlight and both accepted bindings against current documents. */
export async function assertStudioListeningAuthorization(db: StateDatabase, address: StudioAddress, release: StudioGateRelease | null | undefined, authorization: StudioListeningRoughAuthorization): Promise<void> {
  const state = await loadStudioBindingState(db, address, release ?? STUDIO_GATE_RELEASE());
  if (state.medium !== "audio" || await animaticGreenlightDecisionId(db, address, state) !== authorization.greenlightDecisionId) throw new StudioGreenlightGone();
  const stages = await readStudioListeningRoughAcceptance({ db, ...(release == null ? {} : { release }) }, address);
  if (stages === null || studioDigest(stages) !== studioDigest(authorization.stages)) throw new StudioListeningAcceptanceGone();
}
