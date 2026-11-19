import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import { hostedActionPath, hostedProductionPath, StateConflict, type Action, type Production } from "../production-state.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { StudioRendererWaiting } from "./renderer-wait.ts";
import { STUDIO_GENERATE_ACTION_KIND, STUDIO_INTERPRET_ACTION_KIND, STUDIO_MEDIA_ACTION_KIND } from "./kind.ts";
import { isStudioLibrary, STUDIO_LIBRARY_PRODUCTION_ID } from "./library.ts";
import { recoverDeclinedStudioAssetGeneration } from "./asset-generation-request.ts";
import { advanceStudio } from "./loop.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";

export type StudioAct =
  | { readonly kind: "commission" }
  | { readonly kind: "stage_call"; readonly stageId: CreativeStation; readonly callId: string }
  | { readonly kind: "decision"; readonly stageId: CreativeStation; readonly decisionIds: readonly string[] }
  | { readonly kind: "version"; readonly stageId: CreativeStation; readonly artifactId: string; readonly revision: number }
  | { readonly kind: "make_again"; readonly stageId: CreativeStation; readonly workId: string }
  | { readonly kind: "work_finished" }
  | { readonly kind: "action_finished"; readonly actionId: string }
  | { readonly kind: "media_ready"; readonly stageId: CreativeStation; readonly version: number };

export const STUDIO_AFTER_ACT_ORDER = ["intent", "agent", "production", "editorial", "delivery"] as const;
type StudioAdvancer = (rt: StudioRuntime, address: StudioAddress, act: StudioAct) => Promise<void>;

async function advanceIntent(rt: StudioRuntime, address: StudioAddress): Promise<void> {
  await advanceStudio(rt.db, address, { isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, clock: rt.clock, release: rt.release ?? STUDIO_GATE_RELEASE, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs });
}

/** The imported-production guard precedes these steps when that production kind is added. */
export const STUDIO_AFTER_ACT_STEPS: readonly { readonly name: (typeof STUDIO_AFTER_ACT_ORDER)[number]; readonly run: StudioAdvancer }[] = [
  { name: "intent", run: advanceIntent },
];

/** Advance each installed owner in order after the act's record has been written. */
export async function afterStudioAct(rt: StudioRuntime, address: StudioAddress, act: StudioAct): Promise<void> {
  if (act.kind === "action_finished") {
    const action = await rt.db.get<Action>(hostedActionPath(address.accountId, act.actionId));
    if (!action || action.id !== act.actionId || action.productionId !== address.productionId ||
      (action.kind !== STUDIO_MEDIA_ACTION_KIND && action.kind !== STUDIO_GENERATE_ACTION_KIND && action.kind !== STUDIO_INTERPRET_ACTION_KIND) ||
      (action.status !== "succeeded" && action.status !== "failed")) throw new StateConflict("finished action unavailable");
    if (address.productionId === STUDIO_LIBRARY_PRODUCTION_ID) {
      const library = await rt.db.get<Production>(hostedProductionPath(address.accountId, address.productionId));
      if (!isStudioLibrary(library) || action.kind !== STUDIO_MEDIA_ACTION_KIND) throw new StateConflict("finished library action unavailable");
      // Library jobs have no production intent. The sweep still settles their ledger and retains every open liability.
      await recoverDeclinedStudioAssetGeneration(rt.db, address.accountId, act.actionId, (rt.clock ?? Date.now)());
      return;
    }
  }
  for (const step of STUDIO_AFTER_ACT_STEPS) {
    if (act.kind === "action_finished" && step.name === "agent") continue;
    try { await step.run(rt, address, act); }
    catch (error) {
      if (act.kind !== "action_finished" || !(error instanceof StudioRendererWaiting)) throw error;
    }
  }
}
