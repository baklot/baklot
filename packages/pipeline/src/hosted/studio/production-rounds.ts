import type { StudioRoundStage } from "./rounds.ts";
import { openStudioStillRound } from "./controller.ts";

/**
 * The decision rounds of production, as L-F's round helpers take them (X2). The driver opens a round when its shots are
 * ready; the stage modules prepare and record calls on the same description. A round names the shots it judges, so the
 * description is made per opening.
 */

/** A round over the stills of these shots. One passkey decides it by vector, the way the still round of L-F does. */
export function studioStillRoundStage(shotIds: readonly string[]): StudioRoundStage {
  return {
    stageId: "sources", humanStage: "still", subject: { kind: "production" }, opensAtCall: false,
    open: (db, address, input, options) => openStudioStillRound(db, address, { ...input, shotIds }, options),
  };
}
