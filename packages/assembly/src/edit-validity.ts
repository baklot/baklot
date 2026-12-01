/**
 * Edit validity (decision L31, 03 section 5). A cut is valid when its timeline places every plan shot once, in plan
 * order, with the accepted take of each shot; when its sound placements anchor to placed shots; and when assembly's own
 * build accepts the timeline, sound edit and plan (handles, talk-over, narration alignment).
 *
 * The inputs are declared structurally, not imported from the studio mirrors, so any document shape with these fields
 * is accepted. Shot ids and digests are plain strings here; the branded types are assignable to them.
 *
 * A resolved passage is placed as the shots of its segments, in order, meeting on cuts. A passage that has not resolved (or that names
 * a digest other than the one it resolved to) is refused, see `unsupported_item`. Not checked here, and reported as such: native
 * dialogue of a generated shot (its frame window is not in the plan, the timeline or the sound edit), the trim of each take against
 * its handles, and score, bed and effect placements other than their anchors (they carry no audio source path here).
 */
import type { ArtifactDigest, ShotId } from "../../core/src/domain.ts";
import {
  buildTimeline,
  TRANSITION_EFFECT_KINDS,
  type MeasuredNarrationCueInput,
  type ShotTimelineInput,
  type Timeline,
  type TimelineError,
  type TransitionSpec,
} from "./timeline.ts";

export interface EditPlanShot {
  readonly id: string;
  readonly targetFrames: number;
  readonly handleFrames: number;
}

export interface EditPlan {
  readonly fps: number;
  readonly shots: readonly EditPlanShot[];
}

/** An artifactRef from the studio common schema: the take at its revision and content digest. */
export interface EditArtifactRef {
  readonly artifactId: string;
  readonly revision: number;
  readonly digest: string;
}

export type EditTimelineItem =
  | {
    readonly kind: "take";
    readonly shotId: string;
    readonly take: EditArtifactRef;
    readonly inFrame: number;
    readonly outFrame: number;
  }
  | {
    readonly kind: "composite";
    readonly shotId: string;
    readonly digest: string;
    readonly durationInFrames: number;
  }
  | {
    readonly kind: "passage";
    readonly passageId: string;
    readonly digest: string;
    readonly durationInFrames: number;
  };

export interface EditTimelineTransition {
  readonly from: string;
  readonly to: string;
  readonly method: "cut" | "dissolve" | "effect";
  readonly effect?: { readonly kind: string; readonly parameters: Readonly<Record<string, unknown>> } | undefined;
  readonly frames: number;
}

export interface EditTimeline {
  readonly fps: number;
  readonly items: readonly EditTimelineItem[];
  readonly transitions: readonly EditTimelineTransition[];
}

export interface EditSoundPlacement {
  readonly kind: "voice" | "score" | "bed" | "effect";
  readonly artifact: EditArtifactRef;
  readonly anchor: { readonly shotId: string; readonly offsetFrames: number };
  readonly durationInFrames: number;
  readonly volume: number;
  readonly duckTo?: number | undefined;
}

export interface EditSoundEdit {
  readonly placements: Readonly<Record<string, EditSoundPlacement>>;
}

export interface EditValidityInput {
  readonly plan: EditPlan;
  readonly timeline: EditTimeline;
  readonly soundEdit: EditSoundEdit;
  /** The accepted take of each shot, keyed by shot id. */
  readonly accepted: ReadonlyMap<string, EditArtifactRef>;
  /**
   * The passages that have resolved, by id: the shots of its segments in order, and the digest the resolve produced (the passage
   * document's revision with the accepted take of each segment). A placed passage that is not here, or that names another digest, is refused.
   */
  readonly passages?: ReadonlyMap<string, EditResolvedPassage> | undefined;
  /** False when the cut_lock gate's document control is not armed. Nothing runs then. */
  readonly armed: boolean;
}

export interface EditResolvedPassage {
  readonly segments: readonly string[];
  readonly digest: string;
}

export type EditFailure =
  | {
    readonly kind: "unaccepted_take";
    readonly shotId: string;
    readonly take: EditArtifactRef;
    readonly message: string;
  }
  | {
    readonly kind: "shot_sequence";
    readonly problem: "missing" | "extra" | "duplicate" | "reordered";
    readonly shotIds: readonly string[];
    readonly message: string;
  }
  | {
    readonly kind: "duration_mismatch";
    readonly shotId: string;
    readonly itemFrames: number;
    readonly planFrames: number;
    readonly message: string;
  }
  | {
    readonly kind: "unsupported_item";
    readonly itemKind: "passage";
    readonly id: string;
    readonly message: string;
  }
  | {
    readonly kind: "transition_mismatch";
    readonly index: number;
    readonly message: string;
  }
  | {
    readonly kind: "fps_mismatch";
    readonly timelineFps: number;
    readonly planFps: number;
    readonly message: string;
  }
  | {
    readonly kind: "unresolved_anchor";
    readonly placementId: string;
    readonly shotId: string;
    readonly message: string;
  }
  | TimelineError;

export type EditValidityResult =
  | { readonly status: "pass"; readonly timeline: Timeline }
  | { readonly status: "fail"; readonly failures: readonly EditFailure[] }
  | { readonly status: "env_blocked"; readonly detail: "unarmed" };

export function checkEditValidity(input: EditValidityInput): EditValidityResult {
  if (!input.armed) return { status: "env_blocked", detail: "unarmed" };

  const failures: EditFailure[] = [];
  const { plan, timeline } = input;
  const planShots = new Map(plan.shots.map((shot) => [shot.id, shot] as const));

  if (timeline.fps !== plan.fps) {
    failures.push({
      kind: "fps_mismatch",
      timelineFps: timeline.fps,
      planFps: plan.fps,
      message: `Timeline runs at ${timeline.fps} fps, but the plan runs at ${plan.fps} fps`,
    });
  }

  // Items are mapped to shot inputs in cut order. A resolved passage is mapped to the shots of its segments. An unresolved passage or an
  // unplanned shot cannot be mapped, so buildTimeline is not run on a cut that does not match the plan.
  let mappable = true;
  const placed: string[] = [];
  const shotInputs: ShotTimelineInput[] = [];
  const segmentsOf = new Map<string, readonly string[]>();
  for (const item of timeline.items) {
    if (item.kind === "passage") {
      const resolved = input.passages?.get(item.passageId);
      if (resolved === undefined || resolved.digest !== item.digest) {
        failures.push({
          kind: "unsupported_item",
          itemKind: "passage",
          id: item.passageId,
          message: resolved === undefined
            ? `Passage ${item.passageId} is placed, but it has not resolved, so it cannot be cut`
            : `Passage ${item.passageId} is placed as ${item.digest}, but it resolved as ${resolved.digest}`,
        });
        mappable = false;
        continue;
      }
      const segments = resolved.segments.map((id) => planShots.get(id));
      const planFrames = segments.reduce((sum, shot) => sum + (shot?.targetFrames ?? 0), 0);
      if (segments.some((shot) => shot === undefined)) {
        failures.push({ kind: "unsupported_item", itemKind: "passage", id: item.passageId, message: `Passage ${item.passageId} names a shot the plan does not have` });
        mappable = false;
        continue;
      }
      if (item.durationInFrames !== planFrames) {
        failures.push({
          kind: "duration_mismatch",
          shotId: item.passageId,
          itemFrames: item.durationInFrames,
          planFrames,
          message: `Passage ${item.passageId} is ${item.durationInFrames} frames in the timeline, but its segments add up to ${planFrames}`,
        });
      }
      segmentsOf.set(item.passageId, resolved.segments);
      for (const shot of segments as readonly EditPlanShot[]) {
        const accepted = input.accepted.get(shot.id);
        if (!accepted) {
          failures.push({
            kind: "unsupported_item",
            itemKind: "passage",
            id: item.passageId,
            message: `Passage ${item.passageId} resolved, but its segment ${shot.id} has no accepted take`,
          });
          mappable = false;
          continue;
        }
        placed.push(shot.id);
        shotInputs.push({ id: shot.id as ShotId, targetFrames: shot.targetFrames, handleFrames: shot.handleFrames, digest: accepted.digest as ArtifactDigest });
      }
      continue;
    }

    placed.push(item.shotId);
    const shot = planShots.get(item.shotId);
    if (!shot) {
      mappable = false;
      continue;
    }

    if (item.kind === "take") {
      const accepted = input.accepted.get(item.shotId);
      if (!accepted || !sameArtifact(accepted, item.take)) {
        failures.push({
          kind: "unaccepted_take",
          shotId: item.shotId,
          take: item.take,
          message: accepted
            ? `Shot ${item.shotId} places ${describeArtifact(item.take)}, but its accepted take is ${describeArtifact(accepted)}`
            : `Shot ${item.shotId} places ${describeArtifact(item.take)}, but it has no accepted take`,
        });
      }
    } else if (item.durationInFrames !== shot.targetFrames) {
      failures.push({
        kind: "duration_mismatch",
        shotId: item.shotId,
        itemFrames: item.durationInFrames,
        planFrames: shot.targetFrames,
        message: `Shot ${item.shotId} is ${item.durationInFrames} frames in the timeline, but the plan targets ${shot.targetFrames}`,
      });
    }

    shotInputs.push({
      id: item.shotId as ShotId,
      targetFrames: item.kind === "take" ? item.outFrame - item.inFrame : item.durationInFrames,
      handleFrames: shot.handleFrames,
      digest: (item.kind === "take" ? item.take.digest : item.digest) as ArtifactDigest,
    });
  }

  checkShotSequence(plan, placed, failures);

  const transitionSpecs = transitionsFor(timeline, failures, segmentsOf);
  if (transitionSpecs === null) mappable = false;

  const narrationCues: MeasuredNarrationCueInput[] = [];
  const placedSet = new Set(placed);
  for (const [placementId, placement] of Object.entries(input.soundEdit.placements)) {
    if (!placedSet.has(placement.anchor.shotId)) {
      failures.push({
        kind: "unresolved_anchor",
        placementId,
        shotId: placement.anchor.shotId,
        message: `Sound placement ${placementId} is anchored to ${placement.anchor.shotId}, which the timeline does not place`,
      });
      continue;
    }
    if (placement.kind !== "voice") continue;
    narrationCues.push({
      id: placementId,
      digest: placement.artifact.digest as ArtifactDigest,
      measuredDuration: { kind: "frames", frames: placement.durationInFrames },
      alignToShotId: placement.anchor.shotId as ShotId,
      offsetFramesFromShot: placement.anchor.offsetFrames,
    });
  }

  let built: Timeline | undefined;
  if (mappable && transitionSpecs !== null) {
    const result = buildTimeline({
      fps: plan.fps,
      shots: shotInputs,
      transitions: transitionSpecs,
      narrationCues,
    });
    if (result.ok) built = result.timeline;
    else failures.push(result.error);
  }

  if (failures.length > 0 || built === undefined) return { status: "fail", failures };
  return { status: "pass", timeline: built };
}

/** Every plan shot is placed once, in plan order, and nothing else is placed. Reports each way it can be wrong. */
function checkShotSequence(plan: EditPlan, placed: readonly string[], failures: EditFailure[]): void {
  const planOrder = plan.shots.map((shot) => shot.id);
  const planSet = new Set(planOrder);
  const placedSet = new Set(placed);

  const missing = planOrder.filter((id) => !placedSet.has(id));
  if (missing.length > 0) {
    failures.push({
      kind: "shot_sequence",
      problem: "missing",
      shotIds: missing,
      message: `Plan shot(s) ${missing.join(", ")} are not placed on the timeline`,
    });
  }

  const extra = unique(placed.filter((id) => !planSet.has(id)));
  if (extra.length > 0) {
    failures.push({
      kind: "shot_sequence",
      problem: "extra",
      shotIds: extra,
      message: `Shot(s) ${extra.join(", ")} are on the timeline but not in the plan`,
    });
  }

  const duplicates = unique(placed.filter((id, index) => placed.indexOf(id) !== index));
  if (duplicates.length > 0) {
    failures.push({
      kind: "shot_sequence",
      problem: "duplicate",
      shotIds: duplicates,
      message: `Shot(s) ${duplicates.join(", ")} are placed more than once`,
    });
  }

  if (missing.length === 0 && extra.length === 0 && duplicates.length === 0) {
    const inPlanOrder = placed.length === planOrder.length && placed.every((id, index) => id === planOrder[index]);
    if (!inPlanOrder) {
      failures.push({
        kind: "shot_sequence",
        problem: "reordered",
        shotIds: placed,
        message: `Shots are on the timeline as ${placed.join(", ")}, but the plan orders them ${planOrder.join(", ")}`,
      });
    }
  }
}

/**
 * The timeline's transitions as assembly's specs, one per adjacent pair of items. A legacy effect without a kind
 * retains the existing dissolve or cut behavior according to its overlap.
 */
function transitionsFor(timeline: EditTimeline, failures: EditFailure[], segmentsOf: ReadonlyMap<string, readonly string[]>): TransitionSpec[] | null {
  const ids = timeline.items.map((item) => (item.kind === "passage" ? item.passageId : item.shotId));
  const expectedCount = Math.max(0, ids.length - 1);
  if (timeline.transitions.length !== expectedCount) {
    failures.push({
      kind: "transition_mismatch",
      index: -1,
      message: `The timeline has ${ids.length} items, so it needs ${expectedCount} transitions, but it has ${timeline.transitions.length}`,
    });
    return null;
  }

  // A resolved passage is its segments, one after another: the transition into it lands on its first segment, the one out of it leaves
  // from its last, and the segments inside it meet on a cut (the passage's own join, 3.3).
  const firstOf = (id: string): string => segmentsOf.get(id)?.[0] ?? id;
  const lastOf = (id: string): string => segmentsOf.get(id)?.at(-1) ?? id;
  const specs: TransitionSpec[] = [];
  const inside = (id: string): void => {
    const segments = segmentsOf.get(id) ?? [];
    for (let at = 1; at < segments.length; at++) specs.push({ fromShotId: segments[at - 1]! as ShotId, toShotId: segments[at]! as ShotId, kind: "cut", frames: 0 });
  };
  if (ids.length > 0) inside(ids[0]!);
  let consistent = true;
  for (let index = 0; index < expectedCount; index++) {
    const transition = timeline.transitions[index]!;
    const from = ids[index]!;
    const to = ids[index + 1]!;
    if (transition.from !== from || transition.to !== to) {
      failures.push({
        kind: "transition_mismatch",
        index,
        message: `Transition ${index} joins ${transition.from} to ${transition.to}, but the items are ${from} and ${to}`,
      });
      consistent = false;
      continue;
    }
    let kind: TransitionSpec["kind"] = transition.method === "effect"
      ? transition.frames > 0 ? "dissolve" : "cut"
      : transition.method;
    if (transition.method === "effect" && transition.effect) {
      const effectKind = TRANSITION_EFFECT_KINDS.find((candidate) => candidate === transition.effect?.kind);
      if (!effectKind) {
        failures.push({ kind: "transition_mismatch", index, message: `Transition ${index} has unknown effect ${transition.effect.kind}` });
        consistent = false;
        continue;
      }
      kind = effectKind;
    }
    if ((kind === "cut") !== (transition.frames === 0)) {
      failures.push({
        kind: "transition_mismatch",
        index,
        message: `Transition ${index} is a ${transition.method} of ${transition.frames} frames, which the timeline builder cannot place`,
      });
      consistent = false;
      continue;
    }
    specs.push({ fromShotId: lastOf(from) as ShotId, toShotId: firstOf(to) as ShotId, kind, frames: transition.frames });
    inside(to);
  }
  return consistent ? specs : null;
}

function sameArtifact(a: EditArtifactRef, b: EditArtifactRef): boolean {
  return a.artifactId === b.artifactId && a.revision === b.revision && a.digest === b.digest;
}

function describeArtifact(ref: EditArtifactRef): string {
  return `${ref.artifactId} r${ref.revision}`;
}

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}
