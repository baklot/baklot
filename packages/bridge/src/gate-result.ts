/**
 * Gate result translator for darkrun quality gates.
 *
 * Maps Backlot TechnicalReport and Verdict instances to the payload expected by
 * darkrun_quality_gate_record:
 *   { name: string, status: "pass" | "fail" | "env_blocked", detail: string }
 *
 * Critical invariants:
 * 1. Inconclusive verdicts map to "fail", NEVER to "pass".
 * 2. darkrun's gate_env.rs scans the detail string for signatures (connection refused,
 *    command not found, etc.) and silently reclassifies "fail" into "env_blocked".
 *    Content defect details are sanitized to prevent genuine content failures from
 *    being downgraded to environmental blocks.
 */

import type { TechnicalReport } from "../../core/src/ports.ts";
import type { Verdict } from "../../core/src/domain.ts";

export interface DarkrunGateResult {
  readonly name: string;
  readonly status: "pass" | "fail" | "env_blocked";
  readonly detail: string;
}

/**
 * Exact signature library from darkrun-core/src/gate_env.rs (ENV_SIGNATURES + MISSING_BINARY_SIGNATURES).
 * When darkrun classifies a gate failure, any substring match from this list causes
 * darkrun to reclassify a genuine "fail" into "env_blocked".
 */
export const DARKRUN_ENV_SIGNATURES: readonly string[] = [
  // connection refused / unreachable service
  "connection refused",
  "econnrefused",
  "could not connect to server",
  "could not connect to",
  "no connection could be made",
  "connection reset by peer",
  "server closed the connection unexpectedly",
  "connection timed out",
  "failed to connect to",
  // docker daemon
  "cannot connect to the docker daemon",
  "is the docker daemon running",
  // databases
  "can't reach database server",
  "cant reach database server",
  "could not translate host name",
  "mongonetworkerror",
  "redis connection",
  // dns
  "getaddrinfo enotfound",
  "getaddrinfo eai_again",
  "name or service not known",
  "temporary failure in name resolution",
  // port already in use (the service can't bind)
  "address already in use",
  "eaddrinuse",
  "port is already allocated",
  "bind: address already in use",
  // missing binary signatures
  "command not found",
  "is not recognized as an internal or external command",
  "executable file not found in $path",
  "executable file not found in %path%",
  "no such file or directory (os error 2)",
] as const;

/**
 * Pure simulation of darkrun_core::gate_env::match_env_signature.
 * Returns the matched signature if output would trigger darkrun's environmental reclassification.
 */
export function matchDarkrunEnvSignature(output: string): string | null {
  const lower = output.toLowerCase();
  for (const sig of DARKRUN_ENV_SIGNATURES) {
    if (lower.includes(sig)) {
      return sig;
    }
  }
  return null;
}

// Sorted by length descending so longer signatures are replaced before substrings
const SORTED_SIGNATURES = [...DARKRUN_ENV_SIGNATURES].sort(
  (a, b) => b.length - a.length
);

/**
 * Sanitize defect reason text so it cannot match any darkrun environment signature.
 * Preserves the human meaning while breaking the contiguous byte sequence that
 * darkrun's substring scanner looks for.
 */
export function sanitiseGateDetail(text: string): string {
  let result = text;

  for (const sig of SORTED_SIGNATURES) {
    const lowerSig = sig.toLowerCase();
    let lowerResult = result.toLowerCase();
    let index = lowerResult.indexOf(lowerSig);

    while (index !== -1) {
      const originalMatched = result.slice(index, index + sig.length);
      let defanged: string;
      if (originalMatched.includes(" ")) {
        // Multi-word phrase: insert [content] separator to break contiguous substring
        defanged = originalMatched.split(/\s+/).join(" [content] ");
      } else if (originalMatched.length > 4) {
        // Single-word signature (e.g. econnrefused, eaddrinuse): insert hyphen
        const mid = Math.floor(originalMatched.length / 2);
        defanged = `${originalMatched.slice(0, mid)}-${originalMatched.slice(mid)}`;
      } else {
        defanged = `[${originalMatched}]`;
      }

      result = result.slice(0, index) + defanged + result.slice(index + sig.length);
      lowerResult = result.toLowerCase();
      index = lowerResult.indexOf(lowerSig, index + defanged.length);
    }
  }

  // Final verification pass: if any signature still matches, break it aggressively
  let remainingSig = matchDarkrunEnvSignature(result);
  while (remainingSig !== null) {
    const idx = result.toLowerCase().indexOf(remainingSig);
    if (idx === -1) break;
    const piece = result.slice(idx, idx + remainingSig.length);
    const broken = piece.split("").join("_");
    result = result.slice(0, idx) + broken + result.slice(idx + remainingSig.length);
    remainingSig = matchDarkrunEnvSignature(result);
  }

  return result;
}

/**
 * Translate a Backlot TechnicalReport into a darkrun GateRecordInput payload.
 */
export function technicalReportToGateResult(
  name: string,
  report: TechnicalReport,
  options?: { naive?: boolean | undefined }
): DarkrunGateResult {
  if (report.ok) {
    return {
      name,
      status: "pass",
      detail: `Technical check passed for ${report.digest}: duration=${report.durationFrames ?? "unknown"} frames, fps=${report.fps ?? "unknown"}, dimensions=${report.width ?? 0}x${report.height ?? 0}, audio=${report.hasAudio}, meanLuma=${report.meanLuma !== null ? report.meanLuma.toFixed(2) : "N/A"}`,
    };
  }

  // Distinguish genuine environment failure (e.g. missing ffprobe binary) from content defect
  const isEnvBlocked = report.failures.some(
    (f) =>
      f.toLowerCase().includes("ffprobe: command not found") ||
      f.toLowerCase().includes("executable file not found") ||
      f.toLowerCase().includes("enoent: ffprobe")
  );

  if (isEnvBlocked) {
    return {
      name,
      status: "env_blocked",
      detail: `Technical gate environment blocked: ${report.failures.join("; ")}`,
    };
  }

  const rawFailures = report.failures.join("; ");
  const detail = options?.naive
    ? `Technical check failed: ${rawFailures}`
    : `Technical check failed: ${sanitiseGateDetail(rawFailures)}`;

  return {
    name,
    status: "fail",
    detail,
  };
}

/**
 * Translate a Backlot Verdict (e.g. Twelve Labs semantic review) into a darkrun GateRecordInput payload.
 */
export function verdictToGateResult(
  name: string,
  verdict: Verdict,
  options?: { naive?: boolean | undefined }
): DarkrunGateResult {
  if (verdict.status === "pass") {
    const deptList = verdict.checks.map((c) => c.department).join(", ");
    return {
      name,
      status: "pass",
      detail: `Semantic review passed for ${verdict.artifactDigest}: all ${verdict.checks.length} department checks passed (${deptList})`,
    };
  }

  if (verdict.status === "inconclusive") {
    // Critical: inconclusive maps to fail, NEVER to pass
    const reasons = verdict.checks
      .filter((c) => c.result === "unknown" || c.reason)
      .map((c) => `${c.department}: ${c.reason || "unknown finding"}`)
      .join("; ");
    const rawDetail = `Semantic review inconclusive (treated as fail): evaluator returned inconclusive for ${verdict.artifactDigest}. Reasons: ${reasons || "no department checks concluded"}`;
    const detail = options?.naive
      ? rawDetail
      : sanitiseGateDetail(rawDetail);

    return {
      name,
      status: "fail",
      detail,
    };
  }

  // verdict.status === "reject"
  const failedChecks = verdict.checks.filter((c) => c.result === "fail");
  const checkSummaries = failedChecks.map((c) => {
    const timeSpan =
      c.evidenceStart !== null && c.evidenceEnd !== null
        ? ` at [${c.evidenceStart.toFixed(1)}s - ${c.evidenceEnd.toFixed(1)}s]`
        : "";
    const criterion = c.criterion ? ` (criterion: "${c.criterion}")` : "";
    return `[${c.department}]${criterion}${timeSpan}: ${c.reason}`;
  });

  const rawSummary =
    checkSummaries.join("; ") || "at least one department rejected";
  const rawDetail = `Semantic review rejected for ${verdict.artifactDigest}: ${rawSummary}`;
  const detail = options?.naive
    ? rawDetail
    : sanitiseGateDetail(rawDetail);

  return {
    name,
    status: "fail",
    detail,
  };
}

/**
 * Unified gate result converter accepting either TechnicalReport or Verdict.
 */
export function toDarkrunGateResult(
  name: string,
  result: TechnicalReport | Verdict,
  options?: { naive?: boolean | undefined }
): DarkrunGateResult {
  if ("ok" in result) {
    return technicalReportToGateResult(name, result, options);
  }
  return verdictToGateResult(name, result, options);
}
