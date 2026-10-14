/**
 * Gate outcomes.
 *
 * A gate produces one of three statuses, and the distinction between the last
 * two is the whole point:
 *
 *   pass         the artifact satisfied the rubric
 *   fail         the artifact was judged and found wanting. Content defect.
 *   env_blocked  the gate could not run. Nothing was judged.
 *
 * `env_blocked` is NOT a soft fail and NOT a pass. A missing ffprobe, an
 * unreachable review API or an expired credential means the artifact is
 * unjudged, so it must hold the unit and be retried once the environment is
 * fixed. Collapsing it into `fail` would burn a shot's retry budget on a
 * problem the shot does not have; collapsing it into `pass` would ship
 * ungated media.
 *
 * An earlier cut of this file carried a large defensive apparatus that
 * simulated darkrun's `gate_env.rs`, which re-derives a status by scanning the
 * detail text for phrases like "connection refused". backlot does not delegate
 * that decision, so nothing downstream reinterprets these strings and the
 * apparatus is gone. The status is computed here, once, from structured facts
 * rather than from prose.
 */

import type {
  ArtifactDigest,
  GateArming,
  ShotGateOutcome,
  ShotGateReport,
  TechnicalReport,
  Verdict,
} from "../../core/src/index.ts";

export type GateStatus = "pass" | "fail" | "env_blocked" | "held";

export interface GateOutcome {
  readonly name: string;
  readonly status: GateStatus;
  /** Human-readable. Never load-bearing: no consumer may re-derive status from it. */
  readonly detail: string;
  /** Machine-readable attribution, so a repair can target the right departments. */
  readonly failedDepartments: readonly string[];
  /** Underlying ShotGateReport from the runner when available. */
  readonly report?: ShotGateReport | undefined;
  readonly decision?: "accepted" | "rejected" | "held" | undefined;
  readonly outcomes?: readonly ShotGateOutcome[] | undefined;
  readonly arming?: readonly GateArming[] | undefined;
  readonly corrections?: readonly string[] | undefined;
  readonly reviewStripDigest?: ArtifactDigest | undefined;
}

/**
 * Translate a semantic verdict.
 *
 * `inconclusive` maps to `fail` rather than `env_blocked`, deliberately: the
 * reviewer answered, and the answer was unusable. That is a real signal about
 * this artifact and it must hold the unit. A gate that never ran is a different
 * thing, and the caller reports that by constructing an `env_blocked` outcome
 * directly rather than by handing us a verdict.
 */
export function verdictToGate(name: string, verdict: Verdict): GateOutcome {
  const failed = verdict.checks.filter((c) => c.result === "fail");
  const unknown = verdict.checks.filter((c) => c.result === "unknown");

  if (verdict.status === "pass" && failed.length === 0 && unknown.length === 0) {
    return { name, status: "pass", detail: `all ${verdict.checks.length} departments passed`, failedDepartments: [] };
  }

  if (verdict.status === "inconclusive") {
    return {
      name,
      status: "fail",
      detail: `review inconclusive: ${unknown.length} department(s) returned unknown`,
      failedDepartments: unknown.map((c) => String(c.department)),
    };
  }

  const parts = failed.map(
    (c) => `${String(c.department)} [${c.evidenceStart ?? "?"}s-${c.evidenceEnd ?? "?"}s]: ${c.reason}`,
  );
  const unknownNote = unknown.length > 0 ? ` (+${unknown.length} unknown)` : "";
  return {
    name,
    status: "fail",
    detail: `${failed.length} department(s) failed${unknownNote}. ${parts.join(" | ")}`,
    failedDepartments: [...failed, ...unknown].map((c) => String(c.department)),
  };
}

/**
 * Translate a technical report.
 *
 * The technical gate distinguishes its own two failure modes structurally:
 * `report.ok === false` with named failures is a content defect, while an
 * inability to inspect at all is reported by the caller as `env_blocked`.
 */
export function technicalToGate(name: string, report: TechnicalReport): GateOutcome {
  if (report.ok) {
    return {
      name,
      status: "pass",
      detail: `${report.durationFrames ?? "?"} frames, ${report.width ?? "?"}x${report.height ?? "?"}, audio=${report.hasAudio}`,
      failedDepartments: [],
    };
  }
  return {
    name,
    status: "fail",
    detail: `technical: ${report.failures.join("; ")}`,
    failedDepartments: [],
  };
}

/** The gate could not run. Nothing was judged. */
export function envBlocked(name: string, reason: string): GateOutcome {
  return { name, status: "env_blocked", detail: `gate could not run: ${reason}`, failedDepartments: [] };
}

/**
 * Translate a runner ShotGateReport to a GateOutcome.
 *
 * Carries the runner's full ShotGateReport (decision, outcomes with `decides`,
 * arming, corrections, review strip digest).
 */
export function shotReportToGate(name: string, report: ShotGateReport): GateOutcome {
  let status: GateStatus;
  if (report.decision === "accepted") {
    status = "pass";
  } else if (report.decision === "rejected") {
    status = "fail";
  } else {
    const isEnvBlocked = report.outcomes.some((o) => o.status === "env_blocked");
    status = isEnvBlocked ? "env_blocked" : "held";
  }

  const failingOutcomes = report.outcomes.filter(
    (o) => o.status === "fail" || (o.decides && o.status !== "pass"),
  );
  const failedDepartments = failingOutcomes.map((o) => String(o.gate));

  let detail: string;
  if (status === "pass") {
    detail = `Shot ${report.shotId} accepted (${report.outcomes.length} gates checked, strip ${report.reviewStripDigest})`;
  } else if (status === "fail") {
    const causes =
      report.corrections.length > 0
        ? report.corrections.join("; ")
        : failingOutcomes.map((o) => `${o.gate}: ${o.failures.join(", ")}`).join("; ");
    detail = `Shot ${report.shotId} rejected: ${causes}`;
  } else {
    detail = `Shot ${report.shotId} held: ${
      report.corrections.length > 0
        ? report.corrections.join("; ")
        : "decision held on unconfirmed or human-bound clauses"
    }`;
  }

  return {
    name,
    status,
    detail,
    failedDepartments,
    report,
    decision: report.decision,
    outcomes: report.outcomes,
    arming: report.arming,
    corrections: report.corrections,
    reviewStripDigest: report.reviewStripDigest,
  };
}

export const reportToGate = shotReportToGate;

/**
 * A unit may only advance when every declared gate passed.
 *
 * Missing a declared gate entirely is treated as blocking, not as absent: a
 * unit whose review never ran must not read as reviewed.
 */
export function gatesSatisfied(
  declared: readonly string[],
  outcomes: readonly GateOutcome[],
): { readonly ok: boolean; readonly blocking: readonly string[] } {
  const byName = new Map(outcomes.map((o) => [o.name, o]));
  const blocking: string[] = [];
  for (const name of declared) {
    const o = byName.get(name);
    if (!o) blocking.push(`${name}: never ran`);
    else if (o.status !== "pass") blocking.push(`${name}: ${o.status}`);
  }
  return { ok: blocking.length === 0, blocking };
}
