import type { CreativeStation } from "../../../../core/src/studio/common.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { advanceStudio } from "./loop.ts";
import { STUDIO_GATE_RELEASE } from "./release-data.ts";

export type StudioAct =
  | { readonly kind: "commission" }
  | { readonly kind: "stage_call"; readonly stageId: CreativeStation; readonly callId: string }
  | { readonly kind: "decision"; readonly stageId: CreativeStation; readonly decisionIds: readonly string[] }
  | { readonly kind: "version"; readonly stageId: CreativeStation; readonly artifactId: string; readonly revision: number }
  | { readonly kind: "proposal_accepted"; readonly proposalId: string }
  | { readonly kind: "plan_assessed"; readonly actionId: string }
  | { readonly kind: "make_again"; readonly stageId: CreativeStation; readonly workId: string }
  | { readonly kind: "work_finished"; readonly workId: string }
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
  for (const step of STUDIO_AFTER_ACT_STEPS) {
    if (step.name === "agent" && (act.kind === "proposal_accepted" || act.kind === "plan_assessed")) continue;
    await step.run(rt, address, act);
  }
}
