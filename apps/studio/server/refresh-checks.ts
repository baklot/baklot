import { readFinishedEvidence } from "../../../packages/pipeline/src/hosted/studio/editorial/evidence.ts";
import { readStudioProductionView } from "../../../packages/pipeline/src/hosted/studio/controller.ts";
import { CUT_UNIT, type StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { owedStudioFreeChecks, refreshStudioChecks, type StudioAdvanceRuntime } from "../../../packages/pipeline/src/hosted/studio/loop.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { StudioRefreshDeferred, StudioRefreshIncomplete, type StudioRefreshChecksPort } from "../../../packages/pipeline/src/hosted/studio/work-index.ts";

/**
 * The sweep's release refresh: re-runs one production's stale free instrument checks over the fenced database the sweep passes. It starts
 * no agent read, no paid or metered step and no decision (refreshStudioChecks). It resolves only when no free instrument check is owed
 * afterwards. A pass the deadline cut short, or one whose owed checks another live claim holds, is deferred and writes no marker; a pass
 * that leaves a check owed, or a step waiting, is incomplete and the sweep backs the production off.
 */
export function studioRefreshChecksOf(studio: StudioRuntime): StudioRefreshChecksPort {
  return async (db, address, options) => {
    const release = studio.release ?? STUDIO_GATE_RELEASE;
    const runtime: StudioAdvanceRuntime = {
      isProven: studio.isProven, catalog: studio.catalog, release, measure: studio.measure, editJudge: studio.editJudge,
      clock: studio.clock ?? Date.now, leaseMs: studio.leaseMs, maxClockSkewMs: studio.maxClockSkewMs, expectedEpoch: options.expectedEpoch,
    };
    const before = await owedStudioFreeChecks(db, address, runtime);
    // The cut's assembly check reads the editorial job's verified finished render, as advanceCutGates supplies it.
    const evidence = before.some((item) => item.unitId === CUT_UNIT.id && item.gate === "assembly")
      ? await readFinishedEvidence({ ...studio, db }, address, (await readStudioProductionView(db, address, release)).state)
      : undefined;
    const advance = await refreshStudioChecks(db, address, { ...runtime, ...(evidence === undefined ? {} : { editorialEvidence: evidence }), untilMs: options.untilMs });
    if (advance.deferred === true) throw new StudioRefreshDeferred("release refresh stopped at its deadline");
    const owed = await owedStudioFreeChecks(db, address, runtime);
    if (owed.length > 0 && owed.every((item) => item.heldByLiveClaim)) throw new StudioRefreshDeferred("every owed free check is held by another live claim");
    if (owed.length > 0 || advance.waiting.length > 0) throw new StudioRefreshIncomplete(owed, advance.waiting);
  };
}
