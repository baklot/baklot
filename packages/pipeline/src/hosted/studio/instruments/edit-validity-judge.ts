import { checkEditValidity, type EditFailure } from "../../../../../assembly/src/edit-validity.ts";
import type { EditJudge } from "../edit-judge.ts";

type CheckName = "builds" | "handles" | "placed";

function checkOf(failure: EditFailure): CheckName {
 switch (failure.kind) {
  case "unaccepted_take": case "shot_sequence": case "duration_mismatch": return "placed";
  case "insufficient_handle": return "handles";
  default: return "builds";
 }
}

function messageOf(failure: EditFailure): string {
 if ("message" in failure) return failure.message;
 switch (failure.kind) {
  case "invalid_fps": return `The frame rate ${failure.fps} cannot be built`;
  case "empty_shots": return "The cut places no shot";
  case "invalid_shot_duration": return `Shot ${failure.shotId} is ${failure.durationFrames} frames long`;
  case "unmatched_narration_cue": return `Narration ${failure.cueId} is anchored to shot ${failure.shotId}, which the cut does not place`;
  case "talk_over": return `Two voices overlap: ${failure.conflicts.map((conflict) => `${conflict.first} and ${conflict.second}`).join("; ")}`;
 }
}

export const assemblyEditJudge: EditJudge = (input) => {
 const outcome = checkEditValidity({ plan: input.plan, timeline: input.timeline, soundEdit: input.soundEdit, accepted: input.accepted, passages: input.passages, armed: true });
 const failures = outcome.status === "fail" ? outcome.failures : [];
 const passage = failures.find((failure) => failure.kind === "unsupported_item");
 const messages = (name: CheckName) => failures.filter((failure) => checkOf(failure) === name).map(messageOf);
 return {
  unsupported: passage === undefined ? null : messageOf(passage),
  builds: messages("builds"), handles: messages("handles"), placed: messages("placed"),
  unbuilt: failures.some((failure) => failure.kind === "shot_sequence" && failure.problem === "extra"),
 };
};
