import type { ProductionPlanV3 } from "../../../../../core/src/production-plan-v3.ts";
import { planTransitionOf } from "../../../../../core/src/studio/documents/index.ts";
import { validateStoredTransition, type Transition } from "../../../../../core/src/studio/documents/transition.ts";
import { validateStoredTransitionIntent, type StoredTransitionIntent } from "../../../../../core/src/studio/documents/transition-intent.ts";
import { studioDigest, type StudioArtifactSnapshot } from "../contract.ts";

/**
 * The joins of a production (L-IJ 3.1): the hand-over between each two neighbouring shots, as the editor's working intent or the
 * contract transition (a match or a generated bridge) says. A pair inside a passage has no join of its own: the passage says how its
 * segments meet. A match replaces a working intent unless the owner accepted that intent to replace that exact match. An intent also
 * replaces a held generated bridge.
 */
export type StudioJoin =
  | { readonly kind: "intent"; readonly from: string; readonly to: string; readonly document: StoredTransitionIntent }
  | {
    readonly kind: "contract"; readonly from: string; readonly to: string; readonly document: Transition;
    readonly fallback?: { readonly relation: "j_cut" | "l_cut"; readonly shotId: string }
  };

/** Contract sound overlap falls back to a straight cut when its length or required voice line is absent. */
export function studioLegacyContractWithoutOverlap(join: StudioJoin): boolean {
  return join.kind === "contract" && ((join.document.audioRelation === "j_cut" || join.document.audioRelation === "l_cut")
    && join.document.audioOverlapFrames === undefined || join.fallback !== undefined);
}

export type StudioJoinList = {
  readonly joins: readonly StudioJoin[];
  /** Working intents or contract matches superseded on the same pair. */
  readonly replaced: readonly (StoredTransitionIntent | Transition)[];
};

const EFFECT_WORDS: Readonly<Record<string, string>> = {
  fade_black: "fade through black", fade_white: "fade through white", slide_left: "slide to the left",
  slide_right: "slide to the right", zoom_in: "zoom in",
};
const CORRESPONDENCE_WORDS: Readonly<Record<string, string>> = { graphic: "shape", action: "action", gaze: "look", motion: "movement" };

/** The shot pairs inside a passage: its segments are adjacent in the plan's shot order. */
function insidePassage(plan: ProductionPlanV3, from: string, to: string): boolean {
  return plan.passages.some((passage) => passage.segments.some((segment, index) => segment === from && passage.segments[index + 1] === to));
}

/** Every join of the plan in plan order. A pair with neither an intent nor a transition has no join yet and is not listed. */
export function studioJoinsOf(plan: ProductionPlanV3, artifacts: ReadonlyMap<string, StudioArtifactSnapshot>): StudioJoinList {
  const joins: StudioJoin[] = [];
  const replaced: (StoredTransitionIntent | Transition)[] = [];
  for (let index = 0; index + 1 < plan.shots.length; index++) {
    const from = plan.shots[index]!.id;
    const to = plan.shots[index + 1]!.id;
    if (insidePassage(plan, from, to)) continue;
    const id = `${from}~${to}`;
    const contract = plan.transitions.find((transition) => transition.id === id);
    const intent = validateStoredTransitionIntent(artifacts.get(`transition-intent/${id}`)?.content);
    if (contract !== undefined) {
      const checked = validateStoredTransition(contract);
      const relation = checked.valid ? checked.value.audioRelation : "none";
      const shotId = relation === "j_cut" ? to : relation === "l_cut" ? from : null;
      // A contract match whose J-cut or L-cut has no line to carry it plays as a plain cut (L-IJ 4.3); it is not a repair.
      const fallback = checked.valid && checked.value.method === "match" && shotId !== null && checked.value.audioOverlapFrames !== undefined
        && !plan.narration.some((cue) => cue.placement.shotId === shotId)
        ? { relation: relation as "j_cut" | "l_cut", shotId } : undefined;
      let replacesMatch = false;
      if (checked.valid && checked.value.method === "match" && intent.valid && intent.value.replacesContractDigest !== undefined) {
        const source = artifacts.get(`transition/${id}`);
        if (source?.digest === intent.value.replacesContractDigest) {
          const sourceContract = validateStoredTransition(source.content);
          replacesMatch = sourceContract.valid && studioDigest(planTransitionOf(sourceContract.value)) === studioDigest(checked.value);
        }
      }
      if (checked.valid && intent.valid && intent.value.id === id && (checked.value.method === "generated_bridge" || replacesMatch)) {
        if (replacesMatch) replaced.push(checked.value);
        joins.push({ kind: "intent", from, to, document: intent.value });
      } else {
        if (checked.valid) joins.push({ kind: "contract", from, to, document: checked.value, ...(fallback === undefined ? {} : { fallback }) });
        if (intent.valid) replaced.push(intent.value);
      }
    } else if (intent.valid) {
      joins.push({ kind: "intent", from, to, document: intent.value });
    }
  }
  return { joins, replaced };
}

/** The last outgoing and first incoming plan lines, ordered by their placement on the shot. */
export function studioJoinLines(plan: ProductionPlanV3, from: string, to: string): {
  readonly before: ProductionPlanV3["narration"][number] | null;
  readonly after: ProductionPlanV3["narration"][number] | null;
} {
  let before: ProductionPlanV3["narration"][number] | null = null;
  let after: ProductionPlanV3["narration"][number] | null = null;
  for (const cue of plan.narration) {
    if (cue.placement.shotId === from && (before === null || cue.placement.offsetFrames >= before.placement.offsetFrames)) before = cue;
    if (cue.placement.shotId === to && (after === null || cue.placement.offsetFrames < after.placement.offsetFrames)) after = cue;
  }
  return { before, after };
}

/** OTIO's cut point is inside the transition; the incoming picture starts at its in-offset. */
export function studioJoinIncomingStart(cutPoint: number, inOffset: number): number {
  return cutPoint - inOffset;
}

/**
 * How a join hands over, in words (3.1): the method, the frames, the sound across it, and each neighbour that has too little footage to
 * spare. With no plan to read the neighbours' handles from, no shortfall is claimed.
 */
export function studioJoinHow(join: StudioJoin, plan: ProductionPlanV3 | null, bridgeArmed = false): string {
  if (join.kind === "contract" && join.fallback !== undefined) {
    return `the plan asks for a ${join.fallback.relation === "j_cut" ? "J-cut" : "L-cut"} but no line is placed on ${join.fallback.shotId}: it plays as a straight cut`;
  }
  const document = join.document;
  let how: string;
  if (document.method === "cut") how = "cut";
  else if (document.method === "dissolve") how = `dissolve over ${document.frames} frames`;
  else if (document.method === "effect") {
    const kind = "effect" in document && document.effect !== undefined ? document.effect.kind : "";
    how = `${EFFECT_WORDS[kind] ?? kind} over ${document.frames} frames`;
  } else if (document.method === "match") {
    const correspondence = "correspondence" in document && document.correspondence !== undefined ? document.correspondence : "graphic";
    how = `match cut on the ${CORRESPONDENCE_WORDS[correspondence] ?? correspondence}`;
  } else how = `generated bridge over ${document.frames} frames${bridgeArmed ? "" : ", held"}`;
  if (document.audioRelation === "j_cut") how += document.audioOverlapFrames === undefined ? ", sound starts before the picture (overlap not specified)" : `, sound starts ${document.audioOverlapFrames} frames before the picture`;
  if (document.audioRelation === "l_cut") how += document.audioOverlapFrames === undefined ? ", sound carries past the cut (overlap not specified)" : `, sound carries ${document.audioOverlapFrames} frames past the cut`;
  if (document.audioRelation === "continuous_bed") how += ", the music runs under it";
  if (plan !== null && document.method !== "cut" && document.frames > 0) {
    for (const shotId of [join.from, join.to]) {
      const handle = plan.shots.find((shot) => shot.id === shotId)?.handleFrames ?? 0;
      if (handle < document.frames) how += ` (${shotId} has ${handle} frames to spare; this needs ${document.frames})`;
    }
  }
  return how;
}

/** The player's label for a join: `{from} to {to}: {how}` without the reason. */
export function studioPlanJoinLabel(join: StudioJoin, plan: ProductionPlanV3 | null, bridgeArmed = false): string {
  return `${join.from} to ${join.to}: ${studioJoinHow(join, plan, bridgeArmed)}`;
}

/** The list line for a join: `{from} to {to}: {how}. {intent}` (3.1). */
export function studioJoinLine(join: StudioJoin, plan: ProductionPlanV3, bridgeArmed = false): string {
  return join.kind === "contract" && join.fallback !== undefined
    ? studioPlanJoinLabel(join, plan, bridgeArmed) : `${studioPlanJoinLabel(join, plan, bridgeArmed)}. ${join.document.intent}`;
}

/** The line for a passage: `{id}: {segments joined with ", then "}, {construction}. {intent}` (3.1). */
export function studioPassageLine(passage: ProductionPlanV3["passages"][number], bridgeArmed = false): string {
  const construction = passage.construction === "whole" ? "one take"
    : passage.construction === "stitched" ? "made shot by shot, each starting on the last frame of the one before"
      : bridgeArmed ? "joined by generated bridges" : "joined by generated bridges, held";
  return `${passage.id}: ${passage.segments.join(", then ")}, ${construction}. ${passage.intent}`;
}

/**
 * The join whose window holds a frame of the review source: a note pinned to that frame is a note on that join (L-IJ 3.2). A join is at the
 * frame the next shot starts on, and its window is `window` frames either side. The nearest join wins when two windows overlap.
 */
export function joinAtFrame<T extends { readonly at: number }>(joins: readonly T[], frame: number, window: number): T | null {
  let best: T | null = null;
  for (const join of joins) {
    const distance = Math.abs(frame - join.at);
    if (distance <= window && (best === null || distance < Math.abs(frame - best.at))) best = join;
  }
  return best;
}
