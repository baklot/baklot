import { StudioAnimaticRefused } from "./animatic.ts";
import { advanceStudioAnimatic, studioAnimaticCurrent, type StudioAnimaticProgress } from "./animatic-make.ts";
import { readStudioCurrentGreenlight } from "./change.ts";
import { studioAnimaticWorkPath } from "./animatic-record.ts";
import { INTENT_UNIT, type StudioBindingState, type StudioRuntime } from "./contract.ts";
import { loadStudioBindingState } from "./controller.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "./controller-core.ts";
import { studioGateBinding } from "./graph.ts";
import { STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";
import { StudioWorkStopped } from "./resume-hold.ts";
import { HUMAN_CURRENCY_KEYS, loadStudioReviewState, studioCurrentVersion } from "./review.ts";

/**
 * What runs the animatic in a live production. The maker is one function that reads the production's state and does the next
 * thing, so the continuation only has to call it when something it waits on has happened:
 *
 * - an act (the greenlight; a source that finished; the animatic's review copy that finished), through `after-act.ts`;
 * - the work sweep, while a render is in flight, because the deployed editorial job has no studio runtime to tell;
 * - a screener invited or withdrawn, through the invitation routes, because that moves who the screening names.
 *
 * Starting is the owner's greenlight. The animatic spends on scratch narration and a temporary score, so it begins only once
 * the board's greenlight stands on the plan as it is now: a plan changed since voids it, and the animatic is made again after
 * the greenlight is. What is already under way, and what follows a made animatic (its review copy, its screening), needs no
 * greenlight: it never spends.
 */

/**
 * Whether the board's greenlight stands on the production as it is now: the latest decision on the board's current review
 * version is an approval (a board sent back since an approval does not stand), bound to the live binding.
 */
async function greenlightStands(rt: StudioRuntime, address: StudioAddress, state: StudioBindingState): Promise<boolean> {
  const live = studioGateBinding(state, INTENT_UNIT, "greenlight");
  if (!live.ok) return false;
  if (await readStudioCurrentGreenlight(rt.db, address) === null) return false;
  const board = studioCurrentVersion(await loadStudioReviewState(rt.db, address), "board", { kind: "production" });
  return board !== null && HUMAN_CURRENCY_KEYS.every((key) => board.version.binding[key] === live.binding[key]);
}

/**
 * Whether the animatic has anything to do now: a render in flight; a current animatic, whose review copy and screening follow;
 * or a standing greenlight on a plan with no current animatic. Reads state only.
 */
export async function studioAnimaticDue(rt: StudioRuntime, address: StudioAddress): Promise<boolean> {
  if (await rt.db.get<unknown>(studioAnimaticWorkPath(address)) !== null) return true;
  const state = await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE);
  if (!state.plan.ok) return false;
  return studioAnimaticCurrent(state) || await greenlightStands(rt, address, state);
}

/**
 * The step after an act: advance the animatic when it is due. A runtime with no media or no editorial renderer has no
 * animatic to make. A source the maker refuses holds the animatic; it does not fail the act that woke it. `expectedEpoch` is
 * the epoch the act was delivered under; absent, the epoch in force.
 */
export async function advanceStudioAnimaticAfterAct(rt: StudioRuntime, address: StudioAddress, expectedEpoch?: string | null | undefined): Promise<StudioAnimaticProgress | null> {
  const media = rt.media;
  if (media === undefined || rt.editorial === undefined || address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) return null;
  if (!await studioAnimaticDue(rt, address)) return null;
  try {
    return await advanceStudioAnimatic({ ...rt, media }, address, { expectedEpoch, mayBuySources: (state) => greenlightStands(rt, address, state) });
  } catch (error) {
    if (error instanceof StudioAnimaticRefused) return { kind: "held", reason: "sources_missing", detail: error.message };
    throw error;
  }
}

/**
 * The sweep's step for a production with an animatic render in flight: record the render if it has finished, or drop and make
 * again one that cannot be recorded. `stopped` when the production holds another epoch than the sweep's.
 */
export async function resumeStudioAnimatic(rt: StudioRuntime, address: StudioAddress, expectedEpoch: string | null): Promise<"done" | "stopped"> {
  const media = rt.media;
  if (media === undefined || rt.editorial === undefined) return "done";
  try {
    const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
    await advanceStudioAnimatic({ ...rt, db: fenced.db, media }, address, { expectedEpoch: fenced.epoch, mayBuySources: (state) => greenlightStands(rt, address, state) });
    return "done";
  } catch (error) {
    if (error instanceof StudioWorkStopped) return "stopped";
    if (error instanceof StudioAnimaticRefused) return "done";
    throw error;
  }
}

/**
 * A change the animatic waits on that no act reports: a screener invited or withdrawn moves who the screening names. Only a
 * made animatic has a screening, so nothing else is started from here. Called after the change committed, so it never fails
 * the change: a failure is logged and the next act or sweep advances.
 */
export async function kickStudioAnimatic(rt: StudioRuntime, address: StudioAddress, log: (line: string) => void = console.log): Promise<void> {
  try {
    if (!studioAnimaticCurrent(await loadStudioBindingState(rt.db, address, rt.release ?? STUDIO_GATE_RELEASE))) return;
    await advanceStudioAnimaticAfterAct(rt, address);
  } catch (error) { if (!(error instanceof StudioWorkStopped)) log(`studio animatic advance failed: ${address.productionId}`); }
}
