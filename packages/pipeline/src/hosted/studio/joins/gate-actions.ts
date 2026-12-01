import type { EngineGate } from "../../../../../core/src/studio/common.ts";
import { CUT_UNIT, STUDIO_UNIT_GATES, studioDigest, studioPassageResolve, studioProduceRefs, type StudioBindingState, type StudioUnitRef } from "../contract.ts";
import { validateStageCall, type StageCall } from "../../../../../core/src/studio/stage-call.ts";
import type { WorkflowEvidence, WorkflowHumanReview } from "../../workflow-graph.ts";
import type { StudioProductionView } from "../controller.ts";
import { HUMAN_CURRENCY_KEYS } from "../human-currency.ts";
import type { StudioHumanAuthority } from "../review.ts";
import { studioAuthorityDecides, studioSubjectMedia } from "../control-standing.ts";
import { studioDecisionBinding, studioEvidenceNodes } from "../graph.ts";
import { graphStateOf } from "../evaluation.ts";
import { hostedProductionPath, StateConflict, type StateDatabase } from "../../production-state.ts";
import { StateValueIntegrityError } from "../../state-values.ts";
import { STUDIO_STAGE_CALL_HEAD_FORMAT } from "../kind.ts";
import type { StudioAddress } from "../controller-core.ts";
import { stageCallState } from "../stage-call-state.ts";

/**
 * The gate actions of passages and bridges (L-IJ 3.3). A passage is measured at its joins and then read by an agent; a generated bridge
 * is measured by its composite continuity check and then read. The loop calls `enqueueStudioJoinGateActions` on every pass, so the
 * instrument action of each such gate is enqueued as soon as its binding is available and no outcome stands on it, and the `review`
 * agent action follows once the measuring gate has passed, deciding, on the live binding. A bridge whose take does not exist has no
 * binding, so nothing is enqueued for it, and nothing is ever sent for a bridge.
 *
 * The steps are the loop's own (the ones its intent gates use, taken one unit at a time), handed in so this module imports nothing from
 * the loop. Each returns true when it wrote something.
 */
export interface StudioJoinGateSteps {
  /** Enqueues and runs the free and the judged instrument action of one gate of one unit, when the binding is available and holds no outcome. */
  readonly instrument: (unit: StudioUnitRef, gate: EngineGate) => Promise<boolean>;
  /** Enqueues the agent action of one gate of one unit once the instrument gate `after` has passed, deciding, on the live binding. */
  readonly agent: (unit: StudioUnitRef, gate: EngineGate, after: EngineGate) => Promise<boolean>;
}

/** The passage and bridge units a production's plan names, in the order the run holds them. */
export function studioJoinUnits(state: StudioBindingState): readonly StudioUnitRef[] {
  return studioProduceRefs(state).filter((unit) => unit.kind === "passage" || unit.kind === "bridge");
}

/** The gate that measures a passage or a bridge, then the gate that reads it: the unit's two required gates (`STUDIO_UNIT_GATES`), in order. */
export function studioJoinGates(unit: StudioUnitRef): { readonly measure: EngineGate; readonly review: EngineGate } {
  if (unit.kind !== "passage" && unit.kind !== "bridge") throw new Error(`${unit.id} is neither a passage nor a bridge`);
  const [measure, review] = STUDIO_UNIT_GATES[unit.kind];
  if (measure === undefined || review !== "review") throw new Error(`${unit.kind} gates are not a measuring gate and a review`);
  return { measure, review };
}

export async function enqueueStudioJoinGateActions(steps: StudioJoinGateSteps, state: StudioBindingState): Promise<boolean> {
  let changed = false;
  for (const unit of studioJoinUnits(state)) {
    const { measure, review } = studioJoinGates(unit);
    if (await steps.instrument(unit, measure)) changed = true;
    if (await steps.agent(unit, review, measure)) changed = true;
  }
  return changed;
}

/** True when a measured join needs a person because its review agent cannot decide. */
export function studioJoinNeedsHuman(view: StudioProductionView): boolean {
  const nodes = studioEvidenceNodes(view.state);
  return (view.evaluation?.units ?? []).some(({ unit }) => {
    if (unit.kind !== "passage" && unit.kind !== "bridge") return false;
    const result = view.evaluation!.graph.stations.flatMap((station) => station.units).find((item) => item.id === unit.id);
    const { measure, review } = studioJoinGates(unit);
    if (result?.gates.find((gate) => gate.id === measure)?.status !== "passed" || result.gates.find((gate) => gate.id === review)?.status === "passed") return false;
    const matching = nodes.filter((node) => node.unitKind === unit.kind && node.gate === review && node.authority === "agent");
    return matching.length === 0 || !studioAuthorityDecides({
      nodes: matching, release: view.state.release, confirmed: view.checkCalls,
      catalog: view.checkCatalog, mediaOf: (node) => studioSubjectMedia({ state: view.state, unit, node })
    });
  });
}

/** Bind the current measured join and its resolved takes into the stage call. */
export function studioJoinReviewMarkers(view: StudioProductionView): readonly { readonly id: string; readonly inputDigest: string }[] {
  const nodes = studioEvidenceNodes(view.state);
  return (view.evaluation?.units ?? []).flatMap(({ unit, bindings }) => {
    if (unit.kind !== "passage" && unit.kind !== "bridge") return [];
    const { measure, review } = studioJoinGates(unit);
    const result = view.evaluation!.graph.stations.flatMap((station) => station.units).find((item) => item.id === unit.id);
    const matching = nodes.filter((node) => node.unitKind === unit.kind && node.gate === review && node.authority === "agent");
    if (result?.gates.find((gate) => gate.id === measure)?.status !== "passed" || bindings[measure] === undefined
      || bindings.review === undefined || (matching.length > 0 && studioAuthorityDecides({
        nodes: matching, release: view.state.release,
        confirmed: view.checkCalls, catalog: view.checkCatalog, mediaOf: (node) => studioSubjectMedia({ state: view.state, unit, node })
      }))) return [];
    const resolved = unit.kind === "passage" ? studioPassageResolve(view.state, unit.params["id"] ?? "")?.digest : null;
    if (unit.kind === "passage" && resolved === undefined) return [];
    return [{
      id: `join-review/${unit.id}`, inputDigest: studioDigest({ measure: bindings[measure], review: bindings.review, resolved })
    }];
  });
}
/** The exact reel and accepted takes on which the person reviewed a measured join. */
export function studioJoinReelMarker(state: StudioBindingState): { readonly id: string; readonly inputDigest: string } {
  const reel = state.artifacts.get("reel/takes");
  const takes = [...(state.qualified?.get("accepted") ?? new Map())]
    .filter(([key]) => key.startsWith("shot/")).sort(([a], [b]) => a.localeCompare(b));
  return { id: "transitions-takes-reel", inputDigest: studioDigest({
    reel: reel === undefined ? null : { revision: reel.revision, digest: reel.digest }, takes,
  }) };
}

/** Project a current Transitions call into the existing human gate authority for the joins it actually measured. */
export function studioJoinHumanAuthority(view: StudioProductionView, call: StageCall, accountId: string): StudioHumanAuthority {
  const reviews: WorkflowHumanReview[] = [...view.human.humanAuthority.reviews];
  const evidence: WorkflowEvidence[] = [...view.human.evidence];
  if (call.call !== "accept" || call.actor.kind !== "person" || call.stageId !== "bridges"
    || call.actor.accountId !== accountId || call.productionId !== view.production.id) return view.human;
  const policyVersion = String(view.state.policy.version);
  const markers = studioJoinReviewMarkers(view);
  const reel = studioJoinReelMarker(view.state);
  if (!call.binding.evidence.some((entry) => entry.id === reel.id && entry.inputDigest === reel.inputDigest)) return view.human;
  for (const unit of view.evaluation?.units ?? []) {
    if (unit.unit.kind !== "passage" && unit.unit.kind !== "bridge") continue;
    const marker = markers.find((item) => item.id === `join-review/${unit.unit.id}`);
    if (marker === undefined || !call.binding.evidence.some((entry) => entry.id === marker.id && entry.inputDigest === marker.inputDigest)) continue;
    const measure = unit.unit.kind === "passage" ? "technical" : "bridge_continuity";
    const instrument = unit.unit.kind === "passage" ? "passage-join-instruments" : "bridge-continuity-composite";
    const result = view.evaluation!.graph.stations.flatMap((station) => station.units).find((item) => item.id === unit.unit.id);
    const binding = unit.authorityBindings.review?.human;
    if (binding === undefined || result?.gates.find((gate) => gate.id === measure)?.status !== "passed") continue;
    const whole = unit.unit.kind === "passage" && view.state.plan.ok && view.state.plan.plan.passages.some((passage) =>
      passage.id === unit.unit.params["id"] && passage.construction === "whole" && passage.segments.length === 1);
    const measured = view.run?.evidence.some((item) => {
      const live = item.cost === undefined ? unit.bindings[measure] : unit.instrumentBindings[measure]?.[item.cost];
      return item.unitId === unit.unit.id && item.gate === measure && item.authority === "instrument"
        && item.result === "pass" && item.instrumentAvailable && item.decides !== false
        && (whole
          ? live !== undefined && studioDigest(item.binding) === studioDigest(live)
          : call.binding.evidence.some((entry) => entry.id.startsWith(`${item.evidenceId}/${instrument}/`) && entry.inputDigest === item.binding.inputDigest));
    });
    if (!measured) continue;
    const humanBinding = {
      stageId: "take", artifactDigest: binding.artifactDigest, inputDigest: binding.inputDigest,
      rubricDigest: binding.rubricDigest, configDigest: binding.configDigest, eligibleReviewers: [call.actor.accountId],
      ownerId: view.human.humanAuthority.production.ownerId, policyVersion
    };
    const common = {
      station: "produce" as const, unitId: unit.unit.id, gate: "review", productionId: view.production.id,
      productionRevision: view.production.revision, reviewVersion: call.id
    };
    reviews.push({ ...common, binding: humanBinding, currentReviewVersion: call.id });
    evidence.push({
      ...common, binding, evidenceId: call.id, instrumentAvailable: true, result: "pass", authority: "human",
      reviewerId: call.actor.accountId, policyVersion, recordedAt: call.createdAt
    });
  }
  return { humanAuthority: { ...view.human.humanAuthority, reviews }, evidence };
}

/**
 * The digest of the current Transitions binding, or null when the production moved while it was read. stage-calls.ts binds it when it
 * loads. This module must not import that file: stage-calls reaches release-data.ts, and gate-release.ts refuses a technique whose import
 * closure reaches it. Unbound, no Transitions call is current, so no join review is projected (fail closed).
 */
export type StudioJoinBindingDigest = (db: StateDatabase, address: StudioAddress, view: StudioProductionView) => Promise<string | null>;
let currentJoinBindingDigest: StudioJoinBindingDigest | null = null;
export function bindStudioJoinBindingDigest(reader: StudioJoinBindingDigest): void {
  currentJoinBindingDigest = reader;
}

/**
 * The join review's authority on the current Transitions binding: the call the stage shows on that binding (`stageCallState`), read from
 * the call head. Null for no current binding, so nothing is projected (fail closed).
 */
export async function readStudioJoinHumanAuthority(db: StateDatabase, address: StudioAddress, view: StudioProductionView): Promise<StudioHumanAuthority> {
  if (view.evaluation === null || !view.evaluation.units.some((item) => item.unit.kind === "passage" || item.unit.kind === "bridge")) return view.human;
  const path = `${hostedProductionPath(address.accountId, address.productionId)}/stageCalls/bridges`;
  const head = await db.get<{ format: string; productionId: string; stageId: string; callIds: string[] }>(path);
  if (head === null) return view.human;
  if (head.format !== STUDIO_STAGE_CALL_HEAD_FORMAT || head.productionId !== address.productionId || head.stageId !== "bridges"
    || !Array.isArray(head.callIds) || head.callIds.some((id) => typeof id !== "string" || !/^call_[A-Za-z0-9_-]{1,123}$/.test(id))
    || new Set(head.callIds).size !== head.callIds.length) throw new StateValueIntegrityError("invalid stage calls head");
  if (head.callIds.length === 0) return view.human;
  const digest = currentJoinBindingDigest === null ? null : await currentJoinBindingDigest(db, address, view);
  if (digest === null) return view.human;
  const calls: StageCall[] = [];
  for (const id of head.callIds) {
    const checked = validateStageCall(await db.get<unknown>(`${path}/records/${id}`));
    if (!checked.valid || checked.value.id !== id || checked.value.stageId !== "bridges" || checked.value.productionId !== address.productionId
      || checked.value.binding.digest !== studioDigest({ artifacts: checked.value.binding.artifacts, evidence: checked.value.binding.evidence })) {
      throw new StateValueIntegrityError(`stage call ${id} is missing or invalid`);
    }
    calls.push(checked.value);
  }
  if (studioDigest(head) !== studioDigest(await db.get(path))) throw new StateConflict("Transitions calls changed while the production was read");
  const approved = approvedJoinCall(calls, digest, studioCutIsLocked(view));
  return approved === null ? view.human : studioJoinHumanAuthority(view, approved, address.accountId);
}

/**
 * Whether the current edit revision has already been locked: a person's passing `cut_lock` decision is current on the cut decision's own
 * binding (the four digests that judge the edit decision and its inputs, `HUMAN_CURRENCY_KEYS`). That binding is read from the state, not
 * from the evaluation, which holds the cut's gates while a passage waits for its review. A new or different edit moves it, so a decision
 * recorded on an earlier edit is not a lock on it. The recorded lock (`@locked`, and the human `cut_lock` evidence) carries the edit
 * decision's content digest, not its revision: a kept lock follows the cut's content, so an edit that leaves and returns to the same
 * content with no new Cut review is the same locked cut.
 */
export function studioCutIsLocked(view: StudioProductionView): boolean {
  const live = studioDecisionBinding(graphStateOf(view.state), "cut", { kind: "production" });
  return live.ok && view.human.evidence.some((item) => item.unitId === CUT_UNIT.id && item.gate === "cut_lock"
    && item.authority === "human" && item.result === "pass" && HUMAN_CURRENCY_KEYS.every((key) => item.binding[key] === live.binding[key]));
}

/**
 * The accepted call whose review stands on this binding. An accept stands as the review of its own binding. A Send back on the binding opens
 * a revision of that accept; the accept it revised keeps its review ONLY for the edit revision that was already locked (`locked`), so the
 * lock stays while the revision is open. It is never a passage verdict for an unlocked or new edit: before the lock a Send back withdraws it,
 * and a new lock needs a fresh accept (`readCutLockCalls`, `cutLockReadiness`).
 */
function approvedJoinCall(calls: readonly StageCall[], digest: string, locked: boolean): StageCall | null {
  const current = stageCallState(calls, digest);
  if (current === null || current.call === "accept") return current;
  if (current.call !== "send_back" || !locked) return null;
  for (let index = calls.length - 1; index >= 0; index--) if (calls[index]!.call === "accept" && calls[index]!.binding.digest === digest) return calls[index]!;
  return null;
}
