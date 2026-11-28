import { randomUUID } from "node:crypto";
import { ProductionRepository, StateConflict } from "../../production-state.ts";
import { CUT_UNIT, type StudioRuntime } from "../contract.ts";
import { enqueueStudioGateAction, readStudioProductionView, StudioControllerRefused } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioArtifactCurrency } from "../graph.ts";
import { runStudioGate } from "../loop.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readFinishedEvidence } from "./evidence.ts";

const ATTEMPTS = 10;
const RETRY_MS = 30_000;

/** Run the free instrument group and queue the agent's cut read when the render inputs are current. */
export async function advanceCutGates(rt: StudioRuntime, address: StudioAddress, options: { readonly expectedEpoch?: string | null; readonly sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  const release = rt.release ?? STUDIO_GATE_RELEASE;
  const sleep = options.sleep ?? ((ms: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  });
  const optionsForGate = { release, clock: rt.clock, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: epoch };
  for (const [gate, authority] of [["cut_lock", "instrument"], ["assembly", "instrument"], ["cut_lock", "agent"]] as const) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      await assertStudioWorkActive(rt.db, address, epoch);
      const view = await readStudioProductionView(rt.db, address, release);
      const needed = gate === "cut_lock" ? ["edit-decision", "cut-proxy"] : ["program-mix", "finished-cut"];
      if (!needed.every((id) => studioArtifactCurrency(view.state, id).current)) break;
      const policy = view.state.policy.gates.find((entry) => entry.unitKind === "cut" && entry.gate === gate && entry.authorities.includes(authority));
      if (!policy) break;
      try {
        const enqueued = await enqueueStudioGateAction(rt.db, address, { unit: CUT_UNIT, gate, authority, ...(authority === "instrument" ? { cost: "free" as const } : {}) }, optionsForGate);
        if (authority === "instrument" && (enqueued.action.status === "pending" || enqueued.action.status === "running")) {
          const repository = new ProductionRepository(rt.db, address.accountId, { maxClockSkewMs: rt.maxClockSkewMs, ...(rt.clock ? { clock: rt.clock } : {}) });
          const lease = await repository.claim(address.productionId, enqueued.action.id, enqueued.production.revision, "studio-editorial", randomUUID(), rt.leaseMs, epoch);
          const editorialEvidence = gate === "assembly" ? await readFinishedEvidence(rt, address, view.state) : undefined;
          if (lease !== null) await runStudioGate(rt.db, address, lease, enqueued.production.revision, {
            isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, editJudge: rt.editJudge,
            ...(editorialEvidence === undefined ? {} : { editorialEvidence }),
            release, clock: rt.clock, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: epoch,
          });
        }
        break;
      } catch (error) {
        if (error instanceof StudioControllerRefused) break;
        if (!(error instanceof StateConflict) || error.message !== "an action is outstanding for this production") throw error;
        if (attempt + 1 < ATTEMPTS) await sleep(RETRY_MS);
      }
    }
  }
}
