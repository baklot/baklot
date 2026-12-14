import { StateConflict } from "../production-state.ts";
import { StudioAccessRefused, type StudioAccess } from "./access.ts";
import type { StudioRuntime } from "./contract.ts";
import { StudioControllerRefused } from "./controller-core.ts";
import { openStudioGreenlightForMember, StudioGreenlightRefused } from "./greenlight.ts";
import { StudioRoundRefused } from "./rounds.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";
import { StudioStageCallRefused, type StageId } from "./stage-calls.ts";
import { readStudioStageCallView, type StudioStageViewOptions } from "./stage-view.ts";
import { openStudioCutReviewForMember } from "./stages/cut-review.ts";

/** Member access excludes imports. A first visit can open a version, never a challenge or decision. */
export async function openStudioMemberReview(rt: StudioRuntime, access: StudioAccess, stageId: StageId, options: StudioStageViewOptions): Promise<void> {
  if (access.viewer.kind !== "member" || access.viewer.role !== "approver") return;
  const { address } = access;
  const { release } = options.reads;
  try {
    if (stageId === "storyboard") {
      // The plan and board gates can pass before the stage has a board to show.
      const { epoch } = await assertStudioWorkActive(rt.db, address);
      const owner = { kind: "person" as const, accountId: address.accountId };
      const stage = await readStudioStageCallView(rt, address, owner, stageId, { ...options, includeCandidate: false });
      if (!stage.waiting || stage.notReadyLine !== undefined) return;
      await openStudioGreenlightForMember(rt.db, address, { access, release, source: stage.fence.source }, { clock: rt.clock ?? Date.now, expectedEpoch: epoch });
    } else if (stageId === "cut-review") {
      await openStudioCutReviewForMember(rt, access.address, access, release);
    }
  } catch (error) {
    // The scoped read checks access again and shows the winner if another visit opened the review.
    if (error instanceof StudioAccessRefused || error instanceof StateConflict || error instanceof StudioControllerRefused
      || error instanceof StudioGreenlightRefused || error instanceof StudioRoundRefused || error instanceof StudioStageCallRefused) return;
    throw error;
  }
}
