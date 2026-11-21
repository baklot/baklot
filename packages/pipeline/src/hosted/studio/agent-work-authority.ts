import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { studioReleaseScope, type StudioReviewedResumeAct } from "./resume-hold.ts";

/** Only independent work or the exact work named by this release can execute. */
export function agentWorkAuthority(
  work: StudioAgentWorkRecord, epoch: string | null, executor: "assistant" | "studio", release: StudioReviewedResumeAct | null,
): "independent" | "reviewed" | null {
  const scope = studioReleaseScope(work, epoch);
  if (epoch === null) return "independent";
  if (release === null) return null;
  const reviewed = release.agentWork.find((item) => item.workId === work.workId);
  if (reviewed !== undefined && (reviewed.inputBindingDigest !== work.inputBindingDigest || reviewed.executor !== executor)) return null;
  if (scope === null) return "independent";
  return reviewed === undefined ? null : "reviewed";
}
