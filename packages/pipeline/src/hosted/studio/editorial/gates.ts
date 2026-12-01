import { randomUUID } from "node:crypto";
import { hostedActionId } from "../../controller.ts";
import { hostedActionPath, ProductionRepository, StateConflict, type Action } from "../../production-state.ts";
import { readStudioCallBudget, studioCallBudgetId } from "../call-budget.ts";
import { CUT_UNIT, studioDigest, type StudioRuntime } from "../contract.ts";
import { studioRolloutFenceOf } from "../hold-writer-cutover.ts";
import { enqueueStudioGateAction, readStudioProductionView, StudioControllerRefused } from "../controller.ts";
import type { StudioAddress } from "../controller-core.ts";
import { studioArtifactCurrency } from "../graph.ts";
import { runStudioGate, StudioGateNotSettled } from "../loop.ts";
import { STUDIO_GATE_RELEASE } from "../release-data.ts";
import { upgradeStudioCutPolicy } from "../production-policy.ts";
import { readStageBinding, readStageCalls, stageCallState } from "../stage-calls.ts";
import { loadStudioStageRegistry } from "../stage-registry.ts";
import { assertStudioWorkActive } from "../resume-hold.ts";
import { readFinishedEvidence } from "./evidence.ts";

const ATTEMPTS = 10;
const RETRY_MS = 30_000;

/** Run the free instrument group and queue the agent's cut read when the render inputs are current. */
export async function advanceCutGates(rt: StudioRuntime, address: StudioAddress, options: { readonly expectedEpoch?: string | null; readonly sleep?: (ms: number) => Promise<void> } = {}): Promise<void> {
  const epoch = (await assertStudioWorkActive(rt.db, address, options.expectedEpoch)).epoch;
  await upgradeStudioCutPolicy(rt.db, address, epoch, rt.clock);
  const release = rt.release ?? STUDIO_GATE_RELEASE;
  const sleep = options.sleep ?? ((ms: number) => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, ms);
    return promise;
  });
  const optionsForGate = { release, ...(rt.clock === undefined ? {} : { clock: rt.clock }), maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: epoch };
  for (const [gate, authority] of [["cut_lock", "instrument"], ["assembly", "instrument"], ["cut_lock", "agent"]] as const) {
    for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
      await assertStudioWorkActive(rt.db, address, epoch);
      const view = await readStudioProductionView(rt.db, address, release);
      const needed = gate === "cut_lock" ? ["edit-decision", "cut-proxy"] : ["program-mix", "finished-cut"];
      if (!needed.every((id) => studioArtifactCurrency(view.state, id).current)) break;
      const policy = view.state.policy.gates.find((entry) => entry.unitKind === "cut" && entry.gate === gate && entry.authorities.includes(authority));
      if (!policy) break;
      const confirmed: { stageId: "cut" | "sound-edit"; callId: string }[] = [];
      if (authority === "agent") {
        const registry = loadStudioStageRegistry();
        for (const stageId of ["cut", "sound-edit"] as const) {
          const binding = await readStageBinding(rt.db, address, registry.byId[stageId], release);
          const call = stageCallState(await readStageCalls(rt.db, address, stageId), binding.binding.digest);
          if (call?.call !== "accept" || call.version !== view.state.artifacts.get("edit-decision")?.revision) continue;
          const budget = await readStudioCallBudget(rt.db, address, studioCallBudgetId("stage_call", call.id));
          if (budget !== null && budget.ceilingMicros !== null) confirmed.push({ stageId, callId: call.id });
        }
        if (confirmed.length === 0) break;
      }
      try {
        const evaluated = view.evaluation?.units.find((item) => item.unit.id === CUT_UNIT.id);
        const binding = authority === "instrument" ? evaluated?.instrumentBindings[gate]?.free : evaluated?.authorityBindings[gate]?.agent;
        const actionId = binding === undefined ? null : hostedActionId(address.productionId, `gate/${CUT_UNIT.id}/${gate}/${authority}`, studioDigest(binding));
        const existing = actionId === null ? null : await rt.db.get<Action>(hostedActionPath(address.accountId, actionId));
        const enqueued = existing === null
          ? await enqueueStudioGateAction(rt.db, address, { unit: CUT_UNIT, gate, authority, ...(authority === "instrument" ? { cost: "free" as const } : {}) }, optionsForGate)
          : { action: existing, production: view.production };
        if (authority === "instrument" && (enqueued.action.status === "pending" || enqueued.action.status === "running")) {
          const repository = new ProductionRepository(rt.db, address.accountId, { maxClockSkewMs: rt.maxClockSkewMs, ...(rt.clock ? { clock: rt.clock } : {}) });
          // A gate observed a moment ago and deleted since (a release refresh withdraws an obsolete queued check) is a lost claim: evaluate again, never abort the render completion.
          let lease: Awaited<ReturnType<typeof repository.claim>>;
          try { lease = await repository.claim(address.productionId, enqueued.action.id, enqueued.production.revision, "studio-editorial", randomUUID(), rt.leaseMs, epoch); }
          catch (error) {
            if (error instanceof StateConflict && error.message === "action not found") continue;
            throw error;
          }
          const editorialEvidence = gate === "assembly" ? await readFinishedEvidence(rt, address, view.state) : undefined;
          if (lease !== null) await runStudioGate(rt.db, address, lease, enqueued.production.revision, {
            isProven: rt.isProven, catalog: rt.catalog, measure: rt.measure, editJudge: rt.editJudge,
            ...(editorialEvidence === undefined ? {} : { editorialEvidence }),
            release, clock: rt.clock, leaseMs: rt.leaseMs, maxClockSkewMs: rt.maxClockSkewMs, expectedEpoch: epoch, rolloutFence: studioRolloutFenceOf(rt),
          });
        }
        if (authority === "agent" && (enqueued.action.status === "pending" || enqueued.action.status === "running")) {
          // Loaded lazily to avoid the after-act cycle.
          const { advanceStudioStageReads } = await import("../after-act.ts");
          for (const { stageId, callId } of confirmed) {
            await advanceStudioStageReads(rt, address, { kind: "stage_call", stageId, callId }, epoch);
          }
        }
        break;
      } catch (error) {
        if (error instanceof StudioControllerRefused) break;
        // This process may not settle the gate (another rollout's, or a job): it is released and the gate stays pending for the process that may.
        if (error instanceof StudioGateNotSettled) return;
        if (!(error instanceof StateConflict) || error.message !== "an action is outstanding for this production") throw error;
        if (attempt + 1 < ATTEMPTS) await sleep(RETRY_MS);
      }
    }
  }
}
