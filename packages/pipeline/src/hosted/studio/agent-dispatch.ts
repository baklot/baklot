import { randomBytes } from "node:crypto";
import { studioAgentWorkIndexSchema } from "../../../../core/src/studio/agent-work.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import { agentWorkIndexPath, readAgentWorkIndex } from "./agent-records.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isStudioProductionArchived } from "./production-listing.ts";

/** A launch request follows the committed act. Its result never changes the queued work. */
export async function requestAgentWorkDispatch(rt: StudioRuntime, address: StudioAddress): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> {
  if (rt.workDispatcher === undefined) return { ok: false, error: new Error("agent work dispatcher is unavailable") };
  const attemptId = randomBytes(16).toString("hex");
  try {
    const at = new Date((rt.clock ?? Date.now)()).toISOString();
    const started = await rt.db.transaction(async (tx) => {
      if (await isStudioProductionArchived(tx, address)) return false;
      const index = await readAgentWorkIndex(tx, address);
      const next = studioAgentWorkIndexSchema.parse({ ...index, launch: { attemptId, state: "starting", at } });
      assertStateMutationBudget([next]);
      tx.set(agentWorkIndexPath(address), next);
      return true;
    });
    if (!started || await isStudioProductionArchived(rt.db, address)) return { ok: false, error: new Error("production archived") };
    let outcome: { readonly ok: true } | { readonly ok: false; readonly error: unknown } = { ok: true };
    try { await rt.workDispatcher.dispatch(address); }
    catch (error) { outcome = { ok: false, error }; }
    const state = outcome.ok ? "requested" : "failed";
    await rt.db.transaction(async (tx) => {
      if (await isStudioProductionArchived(tx, address)) return;
      const index = await readAgentWorkIndex(tx, address);
      if (index.launch?.attemptId !== attemptId) return;
      const next = studioAgentWorkIndexSchema.parse({ ...index, launch: { ...index.launch, state } });
      assertStateMutationBudget([next]);
      tx.set(agentWorkIndexPath(address), next);
    });
    return outcome;
  } catch (error) {
    console.error("Agent work launch bookkeeping failed", error instanceof Error ? error.name : typeof error);
    return { ok: false, error };
  }
}
