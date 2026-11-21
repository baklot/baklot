import { randomBytes } from "node:crypto";
import { studioAgentWorkIndexSchema } from "../../../../core/src/studio/agent-work.ts";
import { hostedProductionPath, type Production, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { readAgentExecutor } from "./agent-executor.ts";
import { loadStudioAgentTasks } from "./agent-instructions.ts";
import { agentWorkIndexPath, readAgentWorkIndex } from "./agent-records.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { isStudioState } from "./kind.ts";
import { readStudioWorkFence } from "./resume-hold.ts";

const AGENT_LAUNCH_SEND_PERMIT_MS = 30_000;
const AGENT_LAUNCH_RETRY_MS = 60_000;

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
export async function requestAgentWorkDispatch(
  rt: StudioRuntime, address: StudioAddress, expectedEpoch?: string | null, expectedExecutorRevision?: number,
): Promise<{ readonly ok: true } | { readonly ok: false; readonly error: unknown; readonly deferred?: true }> {
  if (rt.workDispatcher === undefined) return { ok: false, error: new Error("agent work dispatcher is unavailable"), deferred: true };
  const now = () => (rt.clock ?? Date.now)();
  try {
    const tasks = loadStudioAgentTasks();
    const taskFor = (stageId: keyof typeof tasks) => tasks[stageId];
    // The discovery rail imports this module. Resolve the eligibility helper only
    // after module initialization, and use it in the permit transaction itself.
    const { hasClaimableStudioWorkInTransaction } = await import("./agent-work.ts");
    const started = await rt.db.transaction(async (tx) => {
      const [fence, index, choice, production] = await Promise.all([
        readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address), readAgentExecutor(tx, address.accountId),
        tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
      ]);
      const nowMs = now();
      checkedClock(nowMs, rt.maxClockSkewMs);
      if (fence.state !== "active" || (expectedEpoch !== undefined && fence.epoch !== expectedEpoch)
        || choice.choice !== "studio" || (expectedExecutorRevision !== undefined && choice.revision !== expectedExecutorRevision)
        || !production || !isStudioState(production.state) || production.status === "cancelled" || production.status === "completed") return null;
      if (index.runner !== null && index.runner.expiresAtMs + rt.maxClockSkewMs > nowMs) return null;
      if (index.launch?.sendPermit !== undefined && index.launch.sendPermit.expiresAtMs + rt.maxClockSkewMs > nowMs) return null;
      const previous = index.launch;
      const due = previous?.nextAttemptAtMs ?? (previous ? Date.parse(previous.at) + AGENT_LAUNCH_RETRY_MS : 0);
      if (previous && nowMs < due) return null;
      if (!await hasClaimableStudioWorkInTransaction(tx, address, index, taskFor, nowMs, rt.maxClockSkewMs)) return null;
      const sameTicket = previous !== undefined && previous.epoch === fence.epoch && previous.consumed !== true
        && (previous.executorRevision === undefined || previous.executorRevision === choice.revision);
      const attemptId = sameTicket ? previous.attemptId : randomBytes(16).toString("hex");
      const nonce = randomBytes(16).toString("hex");
      const expiryMs = nowMs + AGENT_LAUNCH_SEND_PERMIT_MS;
      const deadlineMs = expiryMs - rt.maxClockSkewMs;
      const nextAttemptAtMs = Math.max(nowMs + AGENT_LAUNCH_RETRY_MS, expiryMs + rt.maxClockSkewMs);
      if (![expiryMs, deadlineMs, nextAttemptAtMs].every(Number.isSafeInteger) || deadlineMs <= nowMs) throw new StateValueIntegrityError("invalid work clock");
      const next = studioAgentWorkIndexSchema.parse({
        ...index, launch: {
          attemptId, epoch: fence.epoch, executorRevision: choice.revision,
          sendPermit: { expiresAtMs: expiryMs, nonce }, nextAttemptAtMs, consumed: false,
          state: "starting", at: new Date(nowMs).toISOString()
        },
      });
      assertStateMutationBudget([next]);
      tx.set(agentWorkIndexPath(address), next);
      return { epoch: fence.epoch, attemptId, nonce, expiryMs, deadlineMs, executorRevision: choice.revision };
    });
    if (started === null) return { ok: false, error: new Error("production stopped or launch deferred"), deferred: true };
    const permit = {
      attemptId: started.attemptId, epoch: started.epoch, deadlineMs: started.deadlineMs, now,
      authorize: async () => {
        await rt.db.transaction(async (tx) => {
          const [fence, index, choice] = await Promise.all([
            readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address), readAgentExecutor(tx, address.accountId),
          ]);
          const nowMs = now();
          checkedClock(nowMs, rt.maxClockSkewMs);
          if (fence.state !== "active" || fence.epoch !== started.epoch || choice.choice !== "studio"
            || choice.revision !== started.executorRevision || index.launch?.attemptId !== started.attemptId
            || index.launch.epoch !== started.epoch || index.launch.consumed === true
            || index.launch.sendPermit?.nonce !== started.nonce || index.launch.sendPermit.expiresAtMs !== started.expiryMs
            || (index.runner !== null && index.runner.expiresAtMs + rt.maxClockSkewMs > nowMs)
            || !await hasClaimableStudioWorkInTransaction(tx, address, index, taskFor, nowMs, rt.maxClockSkewMs)) throw new Error("agent launch permit unavailable");
          const afterReads = now();
          checkedClock(afterReads, rt.maxClockSkewMs);
          if (started.deadlineMs <= afterReads) throw new Error("agent launch permit unavailable");
        });
      },
    };
    let outcome: { readonly ok: true } | { readonly ok: false; readonly error: unknown } = { ok: true };
    try { await rt.workDispatcher.dispatch(address, permit); }
    catch (error) {
      console.error("Agent work launch failed", error instanceof Error ? error.name : typeof error);
      outcome = { ok: false, error };
    }
    const state = outcome.ok ? "requested" : "failed";
    await rt.db.transaction(async (tx) => {
      const [fence, index] = await Promise.all([readStudioWorkFence(tx, address), readAgentWorkIndex(tx, address)]);
      if (fence.state !== "active" || fence.epoch !== started.epoch || index.launch?.attemptId !== started.attemptId
        || index.launch.epoch !== started.epoch || index.launch.sendPermit?.nonce !== started.nonce) return;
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
