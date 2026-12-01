import { readFinishedEvidence } from "../../../packages/pipeline/src/hosted/studio/editorial/evidence.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { owedStudioFreeChecks, refreshStudioChecks, type StudioAdvanceRuntime } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioRolloutFenceOf } from "../../../packages/pipeline/src/hosted/studio/hold-writer-cutover.ts";
import { StudioRefreshDeferred, StudioRefreshIncomplete, StudioRefreshWaiting, type StudioRefreshChecksPort } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";

/**
 * The sweep's release refresh: re-runs one production's stale free instrument checks over the fenced database the sweep passes. It starts
 * no agent read, no paid or metered step and no decision (refreshStudioChecks). It resolves only when no free instrument check is owed
 * afterwards. A pass the deadline cut short, or one whose owed checks another live claim holds, is deferred and writes no marker; a pass
 * that leaves a check owed, or a step waiting, is incomplete and the sweep backs the production off.
 *
 * The cut's assembly check reads the editorial job's verified finished render. The loop asks for it when it runs that check, from the state
 * it rebuilt for the claimed binding: assembly waits for cut_lock, so a deploy that moves both pins makes assembly runnable only in the
 * middle of the call, after any scan made before it.
 */
export function studioRefreshChecksOf(studio: StudioRuntime): StudioRefreshChecksPort {
  return async (db, address, options) => {
    const release = studio.release ?? STUDIO_GATE_RELEASE;
    const runtime: StudioAdvanceRuntime = {
      isProven: studio.isProven, catalog: studio.catalog, release, measure: studio.measure, editJudge: studio.editJudge,
      clock: studio.clock ?? Date.now, leaseMs: studio.leaseMs, maxClockSkewMs: studio.maxClockSkewMs, expectedEpoch: options.expectedEpoch,
      rolloutFence: studioRolloutFenceOf(studio), ...(options.releaseDb === undefined ? {} : { releaseDb: options.releaseDb }),
      editorialEvidenceFor: (state) => readFinishedEvidence({ ...studio, db }, address, state),
    };
    const advance = await refreshStudioChecks(db, address, { ...runtime, untilMs: options.untilMs });
    if (advance.deferred === true) throw new StudioRefreshDeferred("release refresh stopped at its deadline");
    const owed = await owedStudioFreeChecks(db, address, runtime);
    if (owed.length > 0 && owed.every((item) => item.heldByLiveClaim)) throw new StudioRefreshDeferred("every owed free check is held by another live claim");
    // Under a work epoch nothing is enqueued, so these checks wait for the owner; the sweep records that and does not retry them as failures.
    if (owed.length > 0 && options.expectedEpoch !== null) throw new StudioRefreshWaiting(owed);
    if (owed.length > 0 || advance.waiting.length > 0) throw new StudioRefreshIncomplete(owed, advance.waiting);
  };
}
