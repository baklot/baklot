import type {
  ArtifactDigest,
  Candidate,
  CanonVersion,
  DepartmentId,
  GenerationFingerprint,
  RubricVersion,
  ShotContract,
  ShotId,
  ShotLineage,
  ShotState,
  SpendPolicy,
  Substitution,
  Verdict,
} from "./domain.ts";
import type { TechnicalReport } from "./ports.ts";

export interface ExpectedBinding {
  readonly artifactDigest: ArtifactDigest;
  readonly contextDigest: ArtifactDigest;
  readonly canonVersion: CanonVersion;
  readonly rubricVersion: RubricVersion;
}

export interface ReducerContext {
  readonly shot: ShotContract;
  readonly lineage: ShotLineage;
  readonly policy: SpendPolicy;
  readonly candidate?: Candidate | undefined;
  readonly expectedBinding?: ExpectedBinding | undefined;
  readonly now?: string | undefined;
}

export type ShotEvent =
  | {
      readonly type: "submitted";
      readonly providerJobId: string;
      readonly candidate?: Candidate | undefined;
    }
  | {
      readonly type: "submission_lost";
      readonly reason?: string | undefined;
    }
  | {
      readonly type: "bytes_stored";
      readonly artifactDigest: ArtifactDigest;
      readonly candidate?: Candidate | undefined;
    }
  | {
      readonly type: "technical_report";
      readonly report: TechnicalReport;
    }
  | {
      readonly type: "verdict";
      readonly verdict: Verdict;
    }
  | {
      readonly type: "repair_requested";
      readonly reason?: string | undefined;
      readonly failedDepartments?: readonly DepartmentId[] | undefined;
      readonly amendedPrompt?: string | undefined;
      readonly candidateFingerprint?: GenerationFingerprint | undefined;
    }
  | {
      readonly type: "substitution_applied";
      readonly substitution: Substitution;
    }
  | {
      readonly type: "human_escalated";
      readonly note?: string | undefined;
    }
  | {
      readonly type: "human_blocked";
      readonly reason: string;
    };

export type Effect =
  | {
      readonly kind: "submit_generation";
      readonly shotId: ShotId;
      readonly attempt: number;
      readonly substitution?: Substitution | undefined;
    }
  | {
      readonly kind: "store_bytes";
      readonly shotId: ShotId;
      readonly providerJobId: string;
    }
  | {
      readonly kind: "run_technical_gate";
      readonly shotId: ShotId;
      readonly artifactDigest: ArtifactDigest;
    }
  | {
      readonly kind: "run_semantic_gate";
      readonly shotId: ShotId;
      readonly candidateDigest: ArtifactDigest;
    }
  | {
      readonly kind: "reconcile";
      readonly shotId: ShotId;
      readonly providerJobId?: string | null | undefined;
    }
  // Signal that a repair is warranted. Carries NO attempt number, because no
  // budget has been spent yet. The controller answers this with a
  // `repair_requested` event, which is the single place `generationAttempts`
  // moves. Keeping those separate is what bounds the loop: a branch that both
  // decided to retry and dispatched the retry could regenerate forever.
  | {
      readonly kind: "request_repair";
      readonly shotId: ShotId;
      readonly failedDepartments: readonly DepartmentId[];
      readonly reason: string;
    }
  | {
      readonly kind: "dispatch_repair";
      readonly shotId: ShotId;
      readonly attempt: number;
      readonly failedDepartments: readonly DepartmentId[];
    }
  | {
      readonly kind: "apply_substitution";
      readonly shotId: ShotId;
      readonly substitution: Substitution;
    }
  | {
      readonly kind: "escalate_human";
      readonly shotId: ShotId;
      readonly reason: string;
    }
  | {
      readonly kind: "notify_accepted";
      readonly shotId: ShotId;
      readonly artifactDigest: ArtifactDigest;
    }
  | {
      readonly kind: "record_lineage";
      readonly lineage: ShotLineage;
    };

export interface ReducerResult {
  readonly next: ShotState;
  readonly effects: Effect[];
  readonly lineage?: ShotLineage | undefined;
}

/**
 * Conservative motion detector over requirement strings.
 * Verbs of motion: moves, walks, runs, flies, falls, turns, drives, pans, tracks, etc.
 *
 * This detector is deliberately conservative: it errs toward refusing a still_frame
 * substitution if any motion predicate is detected.
 */
export const MOTION_PREDICATE_REGEX =
  /\b(moves?|moving|moved|motion|walks?|walking|walked|runs?|running|ran|flies?|flying|flew|flown|falls?|falling|fell|fallen|turns?|turning|turned|drives?|driving|drove|driven|pans?|panning|panned|tracks?|tracking|tracked|jumps?|jumping|jumped|climbs?|climbing|climbed|rolls?|rolling|rolled|slides?|sliding|slid|swims?|swimming|swam|swum|spins?|spinning|spun|rotates?|rotating|rotated|glides?|gliding|glided|zooms?|zooming|zoomed|rushes?|rushing|rushed|sprints?|sprinting|sprinted|passes?|passing|passed|enters?|entering|entered|exits?|exiting|exited|approaches?|approaching|approached|leaves?|leaving|left)\b/i;

export function hasMotionPredicate(requiredVisible: readonly string[]): boolean {
  for (const item of requiredVisible) {
    if (MOTION_PREDICATE_REGEX.test(item)) {
      return true;
    }
  }
  return false;
}

/**
 * Pure state machine reducer for shot lifecycle.
 * No IO, no clock, no randomness: clock and ids arrive through ctx.
 */
export function reduce(
  state: ShotState,
  event: ShotEvent,
  ctx: ReducerContext
): ReducerResult {
  // Rule 7: submission_unknown never transitions to a resubmission effect.
  // The only permitted effect is reconcile.
  if (state === "submission_unknown") {
    if (event.type === "human_blocked") {
      return { next: "blocked", effects: [] };
    }
    return {
      next: "submission_unknown",
      effects: [
        {
          kind: "reconcile",
          shotId: ctx.shot.id,
          providerJobId: ctx.candidate?.providerJobId ?? null,
        },
      ],
    };
  }

  // Handling submission_lost: immediate transition into submission_unknown
  if (event.type === "submission_lost") {
    return {
      next: "submission_unknown",
      effects: [
        {
          kind: "reconcile",
          shotId: ctx.shot.id,
          providerJobId: ctx.candidate?.providerJobId ?? null,
        },
      ],
    };
  }

  // Human blocking
  if (event.type === "human_blocked") {
    return {
      next: "blocked",
      effects: [],
    };
  }

  // Human escalation
  if (event.type === "human_escalated") {
    const updatedLineage: ShotLineage = {
      ...ctx.lineage,
      escalated: true,
    };
    return {
      next: "exhausted",
      effects: [
        {
          kind: "escalate_human",
          shotId: ctx.shot.id,
          reason: event.note ?? "escalated_by_human",
        },
        {
          kind: "record_lineage",
          lineage: updatedLineage,
        },
      ],
      lineage: updatedLineage,
    };
  }

  // Submitted
  if (event.type === "submitted") {
    if (state === "planned") {
      return {
        next: "submitted",
        effects: [
          {
            kind: "store_bytes",
            shotId: ctx.shot.id,
            providerJobId: event.providerJobId,
          },
        ],
      };
    }
    return { next: state, effects: [] };
  }

  // Bytes stored
  if (event.type === "bytes_stored") {
    if (state === "submitted" || state === "planned") {
      return {
        next: "generated",
        effects: [
          {
            kind: "run_technical_gate",
            shotId: ctx.shot.id,
            artifactDigest: event.artifactDigest,
          },
        ],
      };
    }
    return { next: state, effects: [] };
  }

  // Technical report
  if (event.type === "technical_report") {
    if (state === "generated") {
      if (event.report.ok) {
        return {
          next: "technical_pass",
          effects: [
            {
              kind: "run_semantic_gate",
              shotId: ctx.shot.id,
              candidateDigest: event.report.digest,
            },
          ],
        };
      }
      // NOTE: no `dispatch_repair` effect here, deliberately.
      //
      // `repair_requested` is the ONLY event that increments
      // `generationAttempts`. If this branch dispatched a repair directly, a
      // shot could be regenerated without ever spending budget, and the loop
      // would be unbounded. The controller observes `technical_fail` and
      // issues `repair_requested`, which is where the counter moves.
      return {
        next: "technical_fail",
        effects: [
          {
            kind: "request_repair",
            shotId: ctx.shot.id,
            failedDepartments: [],
            reason: "technical_gate_failed",
          },
        ],
      };
    }
    return { next: state, effects: [] };
  }

  // Verdict evaluation
  if (event.type === "verdict") {
    // Rule 3: A verdict is only admissible after technical_pass.
    if (state !== "technical_pass" && state !== "reviewing") {
      return { next: state, effects: [] };
    }

    // Rule 1: A verdict event whose binding does not match expected binding is REJECTED
    // and the shot does not advance. The reducer does not trust a digest carried in verdict.
    const expected = ctx.expectedBinding;
    if (!expected) {
      return { next: state, effects: [] };
    }

    const bindingMatches =
      event.verdict.artifactDigest === expected.artifactDigest &&
      event.verdict.contextDigest === expected.contextDigest &&
      event.verdict.canonVersion === expected.canonVersion &&
      event.verdict.rubricVersion === expected.rubricVersion;

    if (!bindingMatches) {
      return { next: state, effects: [] };
    }
    // Rule 2: status: "inconclusive", or a verdict missing any REQUIRED department
    // for that shot, holds the shot. It never becomes accepted.
    if (event.verdict.status === "inconclusive") {
      return { next: "reviewing", effects: [] };
    }

    const checksByDept: Partial<Record<DepartmentId, (typeof event.verdict.checks)[number]>> = {};
    for (const c of event.verdict.checks) {
      checksByDept[c.department] = c;
    }
    const failedDepts: DepartmentId[] = [];

    for (const requiredDept of ctx.shot.requiredDepartments) {
      const check = checksByDept[requiredDept];
      if (!check || check.result === "unknown") {
        // Missing required department or unknown result holds the shot. Never becomes accepted.
        return { next: "reviewing", effects: [] };
      }
      if (check.result === "fail") {
        failedDepts.push(requiredDept);
      }
    }

    if (failedDepts.length > 0 || event.verdict.status === "reject") {
      // Same rule as the technical_fail branch: signal, do not dispatch.
      // Only `repair_requested` may increment the retry budget.
      return {
        next: "rejected",
        effects: [
          {
            kind: "request_repair",
            shotId: ctx.shot.id,
            failedDepartments: failedDepts,
            reason: "department_review_failed",
          },
        ],
      };
    }

    // All required departments passed and status is pass
    return {
      next: "accepted",
      effects: [
        {
          kind: "notify_accepted",
          shotId: ctx.shot.id,
          artifactDigest: expected.artifactDigest,
        },
      ],
    };
  }

  // Repair requested
  if (event.type === "repair_requested") {
    // Rule 4: repair_requested increments generationAttempts for ShotId.
    // A different prompt or different fingerprint DOES NOT reset it.
    const nextAttempts = ctx.lineage.generationAttempts + 1;
    const updatedLineage: ShotLineage = {
      ...ctx.lineage,
      generationAttempts: nextAttempts,
    };

    // Rule 5: When generationAttempts >= policy.maxGenerationAttemptsPerShot,
    // the next escalation rung is the shot's next permittedSubstitution in order,
    // and when those are exhausted the state is exhausted, never a silent pass.
    if (nextAttempts >= ctx.policy.maxGenerationAttemptsPerShot) {
      const permitted = ctx.shot.permittedSubstitutions;
      const usedCount = ctx.lineage.substitutionsUsed.length;

      // Find next available substitution in order
      let nextSub: Substitution | null = null;
      let nextSubIndex = usedCount;

      while (nextSubIndex < permitted.length) {
        const candidateSub = permitted[nextSubIndex];
        if (!candidateSub) {
          break;
        }

        // Rule 6: A substitution of kind "still_frame" is REFUSED for a shot
        // whose requiredVisible contains a motion predicate.
        if (candidateSub.kind === "still_frame") {
          if (hasMotionPredicate(ctx.shot.requiredVisible)) {
            // Refused: skip to next substitution
            nextSubIndex++;
            continue;
          }
        }

        nextSub = candidateSub;
        break;
      }

      if (nextSub) {
        if (nextSub.kind === "human_escalation") {
          const escalatedLineage: ShotLineage = {
            ...updatedLineage,
            escalated: true,
            substitutionsUsed: [...ctx.lineage.substitutionsUsed, nextSub.kind],
          };
          return {
            next: "exhausted",
            effects: [
              {
                kind: "escalate_human",
                shotId: ctx.shot.id,
                reason: "budget_spent_human_escalation_rung",
              },
              {
                kind: "record_lineage",
                lineage: escalatedLineage,
              },
            ],
            lineage: escalatedLineage,
          };
        }

        const subLineage: ShotLineage = {
          ...updatedLineage,
          substitutionsUsed: [...ctx.lineage.substitutionsUsed, nextSub.kind],
        };
        return {
          next: "planned",
          effects: [
            {
              kind: "apply_substitution",
              shotId: ctx.shot.id,
              substitution: nextSub,
            },
            {
              kind: "record_lineage",
              lineage: subLineage,
            },
          ],
          lineage: subLineage,
        };
      }

      // Substitutions exhausted
      const exhaustedLineage: ShotLineage = {
        ...updatedLineage,
        escalated: true,
      };
      return {
        next: "exhausted",
        effects: [
          {
            kind: "escalate_human",
            shotId: ctx.shot.id,
            reason: "retries_and_substitutions_exhausted",
          },
          {
            kind: "record_lineage",
            lineage: exhaustedLineage,
          },
        ],
        lineage: exhaustedLineage,
      };
    }

    // Budget remaining for standard repair
    return {
      next: "planned",
      effects: [
        {
          kind: "dispatch_repair",
          shotId: ctx.shot.id,
          attempt: nextAttempts,
          failedDepartments: event.failedDepartments ?? [],
        },
        {
          kind: "record_lineage",
          lineage: updatedLineage,
        },
      ],
      lineage: updatedLineage,
    };
  }

  // Substitution applied
  if (event.type === "substitution_applied") {
    return {
      next: "planned",
      effects: [
        {
          kind: "submit_generation",
          shotId: ctx.shot.id,
          attempt: ctx.lineage.generationAttempts,
          substitution: event.substitution,
        },
      ],
    };
  }

  return { next: state, effects: [] };
}
