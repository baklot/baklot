import type { EngineGate } from "../../../../../core/src/studio/common.ts";
import { STUDIO_UNIT_GATES, studioProduceRefs, type StudioBindingState, type StudioUnitRef } from "../contract.ts";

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
