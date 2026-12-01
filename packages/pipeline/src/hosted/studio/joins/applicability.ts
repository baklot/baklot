import type { CreativeStation as StageId } from "../../../../../core/src/studio/common.ts";
import { TRANSITION_EFFECT_KINDS } from "../../../../../core/src/studio/documents/transition-intent.ts";
import type { StudioBindingState } from "../contract.ts";
import { studioJoinsOf, studioLegacyContractWithoutOverlap } from "./joins.ts";

export type StudioTransitionsRole = "sound" | "not_applicable" | "no_joins" | "joins";

export function studioTransitionsRole(state: StudioBindingState): StudioTransitionsRole {
  if (state.medium === "audio") return "sound";
  if (!state.plan.ok) return "joins";
  const { plan } = state.plan;
  if (plan.shots.length === 1 && plan.passages.length === 0) return "not_applicable";
  if (plan.passages.length > 0 || studioJoinsOf(plan, state.artifacts).joins.length > 0) return "joins";
  return "no_joins";
}

export interface StudioJoinRepair {
  readonly joinId: string;
  readonly reason: "overlap_missing" | "frames_invalid" | "effect_unknown" | "line_missing";
  readonly words: string;
}

export function studioJoinRepairs(state: StudioBindingState): readonly StudioJoinRepair[] {
  if (!state.plan.ok || state.medium === "audio") return [];
  const { plan } = state.plan;
  const repairs: StudioJoinRepair[] = [];
  for (const join of studioJoinsOf(plan, state.artifacts).joins) {
    if (studioLegacyContractWithoutOverlap(join)) continue;
    const { document } = join;
    const id = `${join.from}~${join.to}`;
    const action = join.kind === "contract" ? "It is set in the shot plan: change it there." : "Write a note on it and Send back.";
    const add = (reason: StudioJoinRepair["reason"], detail: string) => {
      repairs.push({ joinId: id, reason, words: `${join.from} to ${join.to}: ${detail}. ${action}` });
    };
    const relation = document.audioRelation;
    if ((relation === "j_cut" || relation === "l_cut") && document.audioOverlapFrames === undefined) {
      add("overlap_missing", `a ${relation === "j_cut" ? "J-cut" : "L-cut"} with no length`);
    }
    if (join.kind === "intent") {
      const intent = join.document;
      if ((intent.method === "cut") !== (intent.frames === 0)) add("frames_invalid", "the picture join has an invalid length");
      if (intent.method === "effect" && intent.effect !== undefined
        && (!(TRANSITION_EFFECT_KINDS as readonly string[]).includes(intent.effect.kind) || Object.keys(intent.effect.parameters).length > 0)) {
        add("effect_unknown", "the effect is not supported");
      }
    }
    const shotId = relation === "j_cut" ? join.to : relation === "l_cut" ? join.from : null;
    if (shotId !== null && !plan.narration.some((cue) => cue.placement.shotId === shotId)) {
      add("line_missing", `a ${relation === "j_cut" ? "J-cut" : "L-cut"} with no voice line on ${shotId}`);
    }
  }
  return repairs;
}

export function studioStageInputsFor(stageId: StageId, inputs: readonly StageId[], state: StudioBindingState): readonly StageId[] {
  return stageId === "cut" && studioTransitionsRole(state) !== "joins" ? inputs.filter((id) => id !== "bridges") : inputs;
}
