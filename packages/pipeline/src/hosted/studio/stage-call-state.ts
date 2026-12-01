import type { StageCall } from "../../../../core/src/studio/stage-call.ts";

/**
 * The newest call on this exact binding, or null. Ordinary calls have no gate authority. The stage, its readers and the join review
 * (joins/gate-actions.ts) read the call that stands through this one selection, so they cannot disagree about it. This module imports
 * only the call's type: the join review may not reach stage-calls.ts, which reaches release-data.ts.
 */
export function stageCallState(calls: readonly StageCall[], bindingDigest: string): StageCall | null {
  for (let index = calls.length - 1; index >= 0; index--) if (calls[index]!.binding.digest === bindingDigest) return calls[index]!;
  return null;
}
