import { readStudioAgentReviewSource } from "../../../packages/pipeline/src/hosted/studio/agent-review-source.ts";
import type { StudioAgentReviewSourcePort } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";

/** Execution uses the same source selector with the ordinary media-store checks. */
export const studioAgentReviewSource: StudioAgentReviewSourcePort = (rt, address, input) =>
  readStudioAgentReviewSource(rt, address, input, "execution");
