import type { ProductionPlanV3 } from "../../../../../core/src/production-plan-v3.ts";
import type { AudioRelation } from "../../../../../core/src/studio/common.ts";
import type { SoundEdit } from "../../../../../core/src/studio/documents/sound-edit.ts";
import type { Timeline } from "../../../../../core/src/studio/documents/timeline.ts";
import { studioRenderableJoin, studioTransitionOverlap, type StudioRenderableJoin } from "../../../../../core/src/studio/joins.ts";
import { studioDigest, type StudioBindingState } from "../contract.ts";
import { checkJoinSoundTiming, JOIN_TIMING_TOLERANCE_FRAMES } from "../instruments/join-sound-timing.ts";
import { studioJoinRepairs } from "../joins/applicability.ts";
import { studioJoinLines, studioJoinsOf, studioLegacyContractWithoutOverlap, type StudioJoin } from "../joins/joins.ts";
import { clipCutSound } from "./cut-model.ts";

export interface StudioCutJoin {
  readonly id: string;
  readonly from: string;
  readonly to: string;
  readonly state: "ready" | "held" | "repair";
  readonly picture: StudioRenderableJoin | null;
  readonly effectParameters: Readonly<Record<string, unknown>> | null;
  readonly audioRelation: AudioRelation;
  readonly overlapFrames: number | null;
}

/** A match is always a zero-frame cut. A generated bridge is not drawable by the cut. */
export function studioCutJoinOf(join: StudioJoin): StudioCutJoin {
  const { document } = join;
  const legacyWithoutOverlap = studioLegacyContractWithoutOverlap(join);
  const audioRelation = legacyWithoutOverlap ? "none" : document.audioRelation;
  const overlapFrames = legacyWithoutOverlap ? 0 : audioRelation === "j_cut" || audioRelation === "l_cut" ? document.audioOverlapFrames ?? null : null;
  const effectParameters = join.kind === "intent" && document.method === "effect" ? document.effect?.parameters ?? null : null;
  const picture = join.kind === "contract" ? document.method === "match" ? { method: "cut" as const, frames: 0 as const } : null
    : studioRenderableJoin(document);
  const held = join.kind === "contract" && document.method === "generated_bridge";
  const repair = !held && (picture === null || ((audioRelation === "j_cut" || audioRelation === "l_cut") && overlapFrames === null)
    || effectParameters !== null && Object.keys(effectParameters).length !== 0);
  return { id: `${join.from}~${join.to}`, from: join.from, to: join.to, state: held ? "held" : repair ? "repair" : "ready",
    picture: held || repair ? null : picture, effectParameters, audioRelation, overlapFrames };
}

/** Joins within one placed passage are not boundaries in this cut. */
export function studioCutJoinsOf(state: StudioBindingState, segmentsOf: ReadonlyMap<string, readonly string[]>): readonly StudioCutJoin[] {
  if (!state.plan.ok) return [];
  const repairs = new Set(studioJoinRepairs(state).map((repair) => repair.joinId));
  return studioJoinsOf(state.plan.plan, state.artifacts).joins.flatMap((join) => {
    if ([...segmentsOf.values()].some((segments) => segments.includes(join.from) && segments.includes(join.to))) return [];
    const normalized = studioCutJoinOf(join);
    return [{ ...normalized, ...(normalized.state !== "held" && repairs.has(normalized.id) ? { state: "repair" as const, picture: null } : {}) }];
  });
}

/** The same overlap-aware starts used when the edit decision resolves its sound. */
export function studioCutStarts(timeline: Timeline, plan: ProductionPlanV3, segmentsOf: ReadonlyMap<string, readonly string[]>): ReadonlyMap<string, number> {
  const starts = new Map<string, number>();
  let position = 0;
  timeline.items.forEach((item, index) => {
    const id = item.kind === "passage" ? item.passageId : item.shotId;
    starts.set(id, position);
    let inside = position;
    for (const segment of item.kind === "passage" ? segmentsOf.get(item.passageId) ?? [] : []) {
      starts.set(segment, inside);
      inside += plan.shots.find((shot) => shot.id === segment)?.targetFrames ?? 0;
    }
    const transition = timeline.transitions[index];
    position += (item.kind === "take" ? item.outFrame - item.inFrame : item.durationInFrames)
      - (transition === undefined ? 0 : studioTransitionOverlap(transition));
  });
  return starts;
}

export function studioExpectedLineAnchors(plan: ProductionPlanV3, joins: readonly StudioCutJoin[]): ReadonlyMap<string, { readonly shotId: string; readonly offsetFrames: number }> {
  const anchors = new Map(plan.narration.map((cue) => [cue.id, { ...cue.placement }] as const));
  for (const join of joins) {
    if (join.state !== "ready" || join.overlapFrames === null) continue;
    const { after } = studioJoinLines(plan, join.from, join.to);
    if (after === null) continue;
    if (join.audioRelation === "j_cut") anchors.set(after.id, { shotId: join.to, offsetFrames: -join.overlapFrames });
    if (join.audioRelation === "l_cut") anchors.set(after.id, { shotId: join.to, offsetFrames: Math.max(after.placement.offsetFrames, join.overlapFrames) });
  }
  return anchors;
}

export function studioCutJoinFindings(input: {
  readonly plan: ProductionPlanV3; readonly timeline: Timeline; readonly soundEdit: SoundEdit;
  readonly joins: readonly StudioCutJoin[]; readonly segmentsOf: ReadonlyMap<string, readonly string[]>;
  readonly starts: ReadonlyMap<string, number>;
}): readonly string[] {
  const { plan, timeline, soundEdit, joins, segmentsOf, starts } = input;
  const findings = new Set<string>();
  const placements = Object.values(soundEdit.placements);
  const voice = (lineId: string | undefined) => {
    if (lineId === undefined) return null;
    const matches = placements.filter((placement) => placement.kind === "voice" && placement.artifact.artifactId.split("/")[1] === lineId);
    return matches.length === 1 ? matches[0]! : null;
  };
  for (const [lineId, anchor] of studioExpectedLineAnchors(plan, joins)) {
    const placement = voice(lineId);
    if (placement === null || placement.anchor.shotId !== anchor.shotId || placement.anchor.offsetFrames !== anchor.offsetFrames) findings.add("line_off_shot");
  }
  const itemSegments = timeline.items.map((item) => item.kind === "passage" ? segmentsOf.get(item.passageId) ?? [] : [item.shotId]);
  const last = timeline.items.at(-1);
  const lastStart = last === undefined ? undefined : starts.get(last.kind === "passage" ? last.passageId : last.shotId);
  const frames = last === undefined || lastStart === undefined ? 0 : lastStart + (last.kind === "take" ? last.outFrame - last.inFrame : last.durationInFrames);
  const clipped = (placement: SoundEdit["placements"][string] | null) => {
    if (placement === null) return null;
    const start = starts.get(placement.anchor.shotId);
    return start === undefined ? null : clipCutSound(start + placement.anchor.offsetFrames, placement.durationInFrames, frames);
  };
  for (const join of joins) {
    if (join.state === "held") { findings.add(`join_held:${join.id}`); continue; }
    if (join.state === "repair" || join.picture === null) { findings.add(`join_needs_repair:${join.id}`); continue; }
    const index = timeline.transitions.findIndex((_transition, i) => itemSegments[i]?.at(-1) === join.from && itemSegments[i + 1]?.[0] === join.to);
    const actual = timeline.transitions[index];
    if (actual === undefined) { findings.add(`join_missing:${join.id}`); continue; }
    const effect = join.picture.method === "effect" ? { kind: join.picture.effect, parameters: join.effectParameters } : null;
    if (studioDigest({ method: actual.method, frames: actual.frames, effect: actual.effect ?? null, audioRelation: actual.audioRelation })
      !== studioDigest({ method: join.picture.method, frames: join.picture.frames, effect, audioRelation: join.audioRelation })) findings.add(`join_differs:${join.id}`);
    const item = timeline.items[index + 1]!;
    const at = starts.get(item.kind === "passage" ? item.passageId : item.shotId);
    const lines = studioJoinLines(plan, join.from, join.to);
    const before = voice(lines.before?.id), after = voice(lines.after?.id);
    const beforeSpan = clipped(before), afterSpan = clipped(after);
    if (at === undefined || join.audioRelation === "j_cut" && afterSpan === null
      || join.audioRelation === "l_cut" && beforeSpan === null) {
      findings.add(`join_sound_unplaced:${join.id}`); continue;
    }
    const bed = placements.flatMap((placement) => {
      const span = placement.kind === "score" || placement.kind === "bed" ? clipped(placement) : null;
      return span === null ? [] : [{ start: span.start, end: span.start + span.duration }];
    });
    const result = checkJoinSoundTiming({
      unit: "frames", rate: timeline.fps, tolerance: JOIN_TIMING_TOLERANCE_FRAMES, bed,
      joins: [{
        from: join.from, to: join.to, at, relation: join.audioRelation, overlap: join.overlapFrames ?? 0,
        before: beforeSpan === null ? null : { lineId: lines.before!.id, end: beforeSpan.start + beforeSpan.duration },
        after: afterSpan === null ? null : { lineId: lines.after!.id, start: afterSpan.start }
      }]
    });
    if (result.result === "held") findings.add(`join_sound_unplaced:${join.id}`);
    if (result.result === "fail") for (const reason of result.checks.flatMap((check) => check.reasons)) {
      const code = /^gate_failed: timing: ([^:]+):/.exec(reason)?.[1];
      if (code !== undefined) findings.add(`join_sound:${join.id}:${code}`);
    }
  }
  return [...findings];
}
