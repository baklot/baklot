import { randomBytes } from "node:crypto";
import { studioAgentWorkIndexSchema } from "../../../../core/src/studio/agent-work.ts";
import { type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { agentWorkIndexPath, readAgentWorkIndex } from "./agent-records.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { readStudioWorkFence } from "./resume-hold.ts";

const AGENT_LAUNCH_SEND_PERMIT_MS = 30_000;

function checkedClock(nowMs: number, skewMs: number): void {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0 || !Number.isSafeInteger(skewMs) || skewMs < 0) {
    throw new StateValueIntegrityError("invalid work clock");
  }
}

/**
 * Archive reads the same index in its own transaction. A send that has passed
 * its edge check remains protected until its permit and clock skew expire.
 */
export async function agentDispatchBlocksArchive(
  reader: Pick<StateTransaction, "get">,
  address: StudioAddress,
  nowMs: number,
  maxClockSkewMs: number,
): Promise<boolean> {
  checkedClock(nowMs, maxClockSkewMs);
  const index = await readAgentWorkIndex(reader, address);
  return (index.runner !== null && index.runner.expiresAtMs > nowMs - maxClockSkewMs)
    || (index.launch?.sendPermit !== undefined && index.launch.sendPermit.expiresAtMs > nowMs - maxClockSkewMs);
}

/** A launch request follows the committed act. Its result never changes queued work. */
export async function requestAgentWorkDispatch(rt: StudioRuntime, address: StudioAddress, expectedEpoch?: string | null): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown }> {
  if (rt.workDispatcher === undefined) return { ok: false, error: new Error("agent work dispatcher is unavailable") };
  const attemptId = randomBytes(16).toString("hex");
  const now = () => (rt.clock ?? Date.now)();
  try {
    const started = await rt.db.transaction(async (tx) => {
      const nowMs = now();
      checkedClock(nowMs, rt.maxClockSkewMs);
      const [fence, index] = await Promise.all([readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address)]);
      if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)) return null;
      // Replacing a live permit would let Archive miss an in-flight send.
      if (index.launch?.sendPermit !== undefined && index.launch.sendPermit.expiresAtMs > nowMs - rt.maxClockSkewMs) return null;
      const deadlineMs = nowMs + AGENT_LAUNCH_SEND_PERMIT_MS;
      if (!Number.isSafeInteger(deadlineMs)) throw new StateValueIntegrityError("invalid work clock");
      const next = studioAgentWorkIndexSchema.parse({
        ...index, launch: { attemptId, epoch: fence.epoch, sendPermit: { expiresAtMs: deadlineMs }, state: "starting", at: new Date(nowMs).toISOString() },
      });
      assertStateMutationBudget([next]);
      tx.set(agentWorkIndexPath(address), next);
      return { epoch: fence.epoch, deadlineMs };
    });
    if (started === null) return { ok: false, error: new Error("production stopped or launch already pending") };
    const permit = {
      attemptId, epoch: started.epoch, deadlineMs: started.deadlineMs, now,
      authorize: async () => {
        await rt.db.transaction(async (tx) => {
          const nowMs = now();
          checkedClock(nowMs, rt.maxClockSkewMs);
          const [fence, index] = await Promise.all([readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address)]);
          if (fence.state !== "active" || fence.epoch !== started.epoch || index.launch?.attemptId !== attemptId
            || index.launch.epoch !== started.epoch || index.launch.sendPermit?.expiresAtMs !== started.deadlineMs
            || started.deadlineMs <= nowMs + rt.maxClockSkewMs) {
            throw new Error("agent launch permit unavailable");
          }
        });
      },
    };
    let outcome: { readonly ok: true } | { readonly ok: false; readonly error: unknown } = { ok: true };
    try { await rt.workDispatcher.dispatch(address, permit); }
    catch (error) { outcome = { ok: false, error }; }
    const state = outcome.ok ? "requested" : "failed";
    await rt.db.transaction(async (tx) => {
      const [fence, index] = await Promise.all([readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address)]);
      if (fence.state !== "active" || fence.epoch !== started.epoch || index.launch?.attemptId !== attemptId || index.launch.epoch !== started.epoch) return;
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
