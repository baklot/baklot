/**
 * The words of the production stages (L-PROD 7.3): what a still card, a take row and a shot's aside say. Pure: each function
 * takes what the engine already decided and prints the sentence the person reads. The stage modules read the engine and call
 * these; nothing here reads state.
 */
import type { ProductionPlanShotV3, ProductionPlanV3 } from "../../../../core/src/production-plan-v3.ts";
import type { WorkflowStatus } from "../workflow-graph.ts";
import type { StageStamp } from "./stage-view.ts";

/** Only these server-owned route hold sentences can be carried from admission into a shot. */
export const STUDIO_ROUTE_HOLD_SENTENCES = {
 deferred: "This provider route is deferred by the owner. Nothing was sent or reserved.",
 result_route_unverified: "The provider's result route is not yet verified. Nothing was sent or reserved.",
} as const;
export type StudioVisibleRouteHold = keyof typeof STUDIO_ROUTE_HOLD_SENTENCES;

export function studioRouteHoldWords(kind: unknown): string | null {
 return kind === "deferred" || kind === "result_route_unverified" ? STUDIO_ROUTE_HOLD_SENTENCES[kind] : null;
}

const STILL_SOURCE_WORDS: Readonly<Record<ProductionPlanShotV3["stillSource"], string>> = {
 generated: "Made by a model from the shot's description.",
 composite: "Made from set type and shapes: no model is used.",
 source_excerpt: "The first frame of a source file.",
 ui_capture: "A screen capture.",
};

export function studioStillSourceWords(source: ProductionPlanShotV3["stillSource"]): string {
 return STILL_SOURCE_WORDS[source];
}

/** The rows of a shot's contract, in the mock's order and terms. A row whose field is absent is left out. */
export function studioShotContractRows(shot: ProductionPlanShotV3, plan: ProductionPlanV3): readonly (readonly [string, string])[] {
 const rows: (readonly [string, string])[] = [["What it is for", shot.narrativePurpose]];
 if (shot.cameraMotion !== undefined) rows.push(["Camera", shot.cameraMotion]);
 if (shot.subjectAction !== undefined) rows.push(["Action", shot.subjectAction]);
 if (shot.sound !== undefined) rows.push(["Sound", shot.sound]);
 if (shot.requiredVisible.length > 0) rows.push(["Must show", shot.requiredVisible.join("\n")]);
 const forbidden = plan.prohibitions.filter((item) => item.scope === "production" || item.shotId === shot.id);
 if (forbidden.length > 0) rows.push(["Must not show", forbidden.map((item) => item.detail).join("\n")]);
 return rows;
}

/** `${used} of ${budget} tries used`. */
export function studioTriesLine(used: number, budget: number): string {
 return `${used} of ${budget} tries used`;
}

function sentence(words: string): string {
 return words.replace(/\.$/, "");
}

export interface StudioStillCardState {
 /** The still gate's status, or null while the production has not started its produce gates. */
 readonly gate: WorkflowStatus | null;
 readonly stillMade: boolean;
 readonly approvedBy: string | null;
 readonly approvedOn: string | null;
 /** The still round the shot is waiting in. */
 readonly round: number | null;
 readonly exhausted: boolean;
 readonly heldLine: string | null;
 readonly failedWords: string | null;
 /** The step of this shot that ended held, which the person's Try again starts again. Absent or null while none is. */
 readonly heldStep?: "still" | "take" | null;
 /** The server-owned reason this step was held, or null for an unrelated hold. */
 readonly heldStepLine?: string | null;
}

/** What a step that was not started asks of the person. */
const HELD_STEP_ASK = "Check your keys and limits, then try again.";

/** The stamp, the word and the line of a still card. */
export function studioStillCardWords(state: StudioStillCardState): { readonly stamp: StageStamp; readonly word: string; readonly line: string } {
 const words = stillGateWords(state);
 // A step that ended held was not started. A still with no approval is held, and an approved shot says its take was not started beside the approval.
 if (state.heldStep === "still" && state.gate !== "passed") return { stamp: "held", word: "Held", line: `Its still was not started. ${state.heldStepLine ?? HELD_STEP_ASK}` };
 if (state.heldStep === "take") return { ...words, line: `${words.line} Its take was not started. ${state.heldStepLine ?? HELD_STEP_ASK}` };
 return words;
}

function stillGateWords(state: StudioStillCardState): { readonly stamp: StageStamp; readonly word: string; readonly line: string } {
 switch (state.gate) {
  case null: return { stamp: "pending", word: "Not started", line: "Waits for the screening." };
  case "passed": return {
   stamp: "passed", word: "Approved",
   line: state.approvedBy === null || state.approvedOn === null ? "Approved." : `Approved by ${state.approvedBy} on ${state.approvedOn}.`,
  };
  case "stale": return { stamp: "stale", word: "Out of date", line: "The shot list changed after this still was approved." };
  case "failed": return { stamp: "failed", word: "Failed", line: `${sentence(state.failedWords ?? "A check failed")}. A new still is being made.` };
  case "held": return {
   stamp: "held", word: "Held",
   line: state.exhausted ? "Its tries are used. The call is on Shot review." : state.heldLine ?? "A check could not run.",
  };
  case "waiting_human": return { stamp: "waiting_human", word: "Waiting for you", line: state.round === null ? "Checked." : `Checked. In round ${state.round}.` };
  default: return { stamp: "pending", word: "In progress", line: state.stillMade ? "Being checked." : "Being made." };
 }
}

export interface StudioStillsLineState {
 /** The open still round: its ordinal and the stills it holds. */
 readonly round: { readonly n: number; readonly count: number } | null;
 readonly done: number;
 readonly total: number;
 readonly allApproved: boolean;
}

/** The line over the still cards. */
export function studioStillsLine(state: StudioStillsLineState): string {
 if (state.round !== null) return `Round ${state.round.n}: ${state.round.count} stills. Pin a note to any still that is wrong, then send it back. The rest are approved.`;
 if (state.allApproved) return "Every still is approved.";
 return `The stills are being made: ${state.done} of ${state.total} ready.`;
}

export interface StudioTakeRowState {
 /** The shot's approved still is current. */
 readonly stillApproved: boolean;
 readonly takeMade: boolean;
 /** The technical gate of the shot's take. */
 readonly gate: WorkflowStatus | null;
 readonly exhausted: boolean;
 /** The ordinal of the current take. */
 readonly n: number | null;
 readonly failedReason: string | null;
 readonly heldLine: string | null;
 readonly heldStepLine?: string | null;
}

/** The State cell of a take's row. */
export function studioTakeStateWords(state: StudioTakeRowState): string {
 if (!state.stillApproved) return "Waits for its still to be approved";
 if (state.heldStepLine != null) return state.heldStepLine;
 if (state.gate === "failed") {
  return state.exhausted ? "Failed twice. The call is on Shot review." : `Failed: ${sentence(state.failedReason ?? "a check failed")}. Take ${(state.n ?? 0) + 1} is being made.`;
 }
 if (state.gate === "held") return `Held: ${state.heldLine ?? "a check could not run"}`;
 if (state.gate === "passed") return "Passed its checks";
 return state.takeMade ? "Being checked" : "Being made";
}

/** The Starts on the still cell: what the Frame match instrument found, or that it has not looked. */
export function studioStartsOnStillWords(frameMatch: { readonly result: "pass" | "fail" | "held"; readonly levels: number | null } | null): string {
 if (frameMatch === null || frameMatch.result === "held") return "Not checked yet";
 if (frameMatch.result === "pass") return "Yes";
 return frameMatch.levels === null ? "Frame 0 differs from the still" : `Frame 0 differs from the still by ${frameMatch.levels} levels`;
}

/** The Made with cell of a take's row. */
export function studioTakeMadeWithWords(made: {
 readonly transform: "still_frame" | "stock" | null;
 readonly generation: { readonly modelName: string; readonly providerName: string } | null;
 readonly fromTake: number | null;
}): string {
 if (made.transform === "still_frame") return "The approved still, held";
 if (made.transform === "stock") return "Licensed footage";
 const from = made.fromTake === null ? "" : `, from take ${made.fromTake}`;
 if (made.generation === null) return made.fromTake === null ? "The studio's own tools" : `A tool${from}`;
 return `${made.generation.modelName} on ${made.generation.providerName}${from}`;
}

/** What a shot's aside and its take row say once the person stopped the shot. */
export function studioStoppedLine(date: string): string {
 return `You stopped this shot on ${date}. Change it or remove it on Shot list to go on.`;
}

export interface StudioShotReviewState {
 /** The review gate of the shot's take, or null while the production has not started its produce gates. */
 readonly gate: WorkflowStatus | null;
 readonly takeMade: boolean;
 readonly exhausted: boolean;
 readonly heldLine: string | null;
 readonly failedWords: string | null;
 /** The day the person stopped the shot, when they did. */
 readonly stoppedOn: string | null;
}

/** The stamp, the word and the line of a shot in Shot review's aside. */
export function studioShotReviewWords(state: StudioShotReviewState): { readonly stamp: StageStamp; readonly word: string; readonly line: string } {
 if (state.stoppedOn !== null) return { stamp: "held", word: "Held", line: studioStoppedLine(state.stoppedOn) };
 switch (state.gate) {
  case null: return { stamp: "pending", word: "Not started", line: "Waits for its take." };
  case "passed": return { stamp: "passed", word: "Accepted", line: "Accepted." };
  case "stale": return { stamp: "stale", word: "Out of date", line: "The shot list changed after this take was accepted." };
  case "failed": return { stamp: "failed", word: "Failed", line: `${sentence(state.failedWords ?? "A check failed")}. A new take is being made.` };
  case "held": return {
   stamp: "held", word: "Held",
   line: state.exhausted ? "Its tries are used. The call is on Shot review." : state.heldLine ?? "A check could not run.",
  };
  case "waiting_human": return { stamp: "waiting_human", word: "Waiting for you", line: "Checked. In the round of takes." };
  default: return { stamp: "pending", word: "In progress", line: state.takeMade ? "Being checked." : "Being made." };
 }
}

export type ShotPhaseState = "proposed" | "planned" | "waiting_turn" | "making" | "waiting_human" | "approved" | "failed" | "held" | "stale" | "words_only";

const PHASE_STAMPS: Readonly<Record<ShotPhaseState, StageStamp>> = {
 proposed: "pending", planned: "passed", waiting_turn: "pending", making: "pending", waiting_human: "waiting_human",
 approved: "passed", failed: "failed", held: "held", stale: "stale", words_only: "passed",
};

/** The short word on the strip and the full line on the opened phase. */

export interface StudioShotPhaseWords {
 readonly state: ShotPhaseState;
 readonly stamp: StageStamp;
 readonly word: string;
 readonly line: string;
}
export function studioShotPhaseWords(state: ShotPhaseState, line: string, word?: string): StudioShotPhaseWords {
 return {
  state, stamp: PHASE_STAMPS[state], line,
  word: word ?? { proposed: "Proposed", planned: "Planned", waiting_turn: "Not started", making: "Being made", waiting_human: "Waiting for you",
   approved: "Approved", failed: "Failed", held: "Held", stale: "Out of date", words_only: "Words only" }[state],
 };
}
export function studioShotStudyHoldWords(reason: "board_unapproved" | "sketch_missing" | "sketch_stale" | "sketch_retired" | "sketch_text_only" | "sketch_wrong_shot"): string {
 switch (reason) {
  case "board_unapproved": return "The still waits for the current Board greenlight.";
  case "sketch_missing": return "The still needs a sketch of this shot in the approved Storyboard.";
  case "sketch_stale": return "The shot's sketch is out of date. The still waits for a current sketch to be approved on Storyboard.";
  case "sketch_retired": return "The shot's sketch was retired. The still waits for a current sketch to be approved on Storyboard.";
  case "sketch_text_only": return "This shot has words only. Its still waits for an approved sketch.";
  case "sketch_wrong_shot": return "The approved Storyboard does not carry a sketch of this shot. The still waits.";
 }
}
