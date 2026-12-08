import { readFinishedEvidence } from "../../../packages/pipeline/src/hosted/studio/editorial/evidence.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { owedStudioFreeChecks, refreshStudioChecks, type StudioAdvanceRuntime } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioRolloutFenceOf } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { StudioRefreshBusy, StudioRefreshDeferred, type StudioRefreshChecksPort } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";

/**
 * The sweep's release refresh: runs one production's owed free instrument checks once each over the fenced database the sweep passes. It starts no agent read, no paid or metered step and no
 * decision (refreshStudioChecks). A check that passes is recorded; one that does not is deleted under the refresh's lease and listed in the production's attempts, and stays owed for the owner's
 * next act. It resolves with how many checks are left owed. A pass the deadline or the pass limit cut short, or one whose unattempted owed checks another live claim holds, is deferred and
 * writes no marker (the production is visited again next cycle); owed checks nothing live holds make the production busy: waiting for the rest of the incarnation.
 *
 * The cut's assembly check reads the editorial job's verified finished render. The loop asks for it when it runs that check, from the state
 * it rebuilt for the claimed binding: assembly waits for cut_lock, so a deploy that moves both pins makes assembly runnable only in the
 * middle of the call, after any scan made before it.
 */
export function studioRefreshChecksOf(studio: StudioRuntime): StudioRefreshChecksPort {
  return async (db, address, options) => {
    const release = studio.release ?? STUDIO_GATE_RELEASE();
    const runtime: StudioAdvanceRuntime = {
      isProven: studio.isProven, catalog: studio.catalog, release, measure: studio.measure, editJudge: studio.editJudge,
      clock: studio.clock ?? Date.now, leaseMs: studio.leaseMs, maxClockSkewMs: studio.maxClockSkewMs, expectedEpoch: options.expectedEpoch,
      rolloutFence: studioRolloutFenceOf(studio), ...(options.releaseDb === undefined ? {} : { releaseDb: options.releaseDb }),
      refreshAttempts: { attempted: new Set(options.attempts.actionIds), record: options.attempts.record },
      editorialEvidenceFor: (state) => readFinishedEvidence({ ...studio, db }, address, state),
    };
    const advance = await refreshStudioChecks(db, address, { ...runtime, untilMs: options.untilMs });
    if (advance.deferred === true) throw new StudioRefreshDeferred("release refresh stopped at its deadline or its pass limit");
    const owed = await owedStudioFreeChecks(db, address, runtime);
    const fresh = owed.filter((item) => !item.attempted);
    if (fresh.length > 0) {
      if (fresh.every((item) => item.heldByLiveClaim)) throw new StudioRefreshDeferred("every owed free check is held by another live claim");
      throw new StudioRefreshBusy(`${fresh.length} owed free checks remain that nothing live holds`);
    }
    return { leftOwed: owed.length };
  };
}
