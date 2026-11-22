import {
  studioAgentExecutorChoiceSchema, studioAgentExecutorSchema,
  type StudioAgentExecutorChoice,
} from "../../../../core/src/studio/agent-executor.ts";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { principalSchema } from "../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type Production } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import type { StudioPerson, StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { agentExecutorPath, effectiveAgentExecutor, readAgentWork, readAgentWorkOpen } from "./agent-records.ts";
import { agentWorkAuthority } from "./agent-work-authority.ts";
import { readStudioListedProductions } from "./production-listing.ts";
import { readStudioReviewedRelease, readStudioWorkFence } from "./resume-hold.ts";

export interface AgentExecutorChoice {
  readonly choice: StudioAgentExecutorChoice;
  readonly revision: number;
}
export async function readAgentExecutor(reader: StudioReader, accountId: string): Promise<AgentExecutorChoice> {
  const raw = await reader.get<unknown>(agentExecutorPath(accountId));
  if (raw === null) return { choice: "assistant", revision: 0 };
  const parsed = studioAgentExecutorSchema.safeParse(raw);
  if (!parsed.success || parsed.data.setBy.accountId !== accountId) throw new StateValueIntegrityError("invalid agent executor choice");
  return { choice: parsed.data.executor, revision: parsed.data.revision };
}

/** Lists only work this executor can claim or already holds, from one account snapshot. */
export async function listAgentWorkForExecutor(rt: StudioRuntime, accountId: string, executor: StudioAgentExecutorChoice): Promise<readonly StudioAgentWorkRecord[]> {
  if (!studioAgentExecutorChoiceSchema.safeParse(executor).success) throw new StateConflict("invalid executor");
  return rt.db.transaction(async (tx) => {
    const now = (rt.clock ?? Date.now)();
    if (!Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(rt.maxClockSkewMs) || rt.maxClockSkewMs < 0) throw new StateValueIntegrityError("invalid work clock");
    const [choice, open, listing] = await Promise.all([
      readAgentExecutor(tx, accountId), readAgentWorkOpen(tx, accountId), readStudioListedProductions(tx, accountId),
    ]);
    const listed = new Set(listing.map((entry) => entry.productionId));
    const items = open.items.filter((item) => listed.has(item.productionId));
    const ids = [...new Set(items.map((item) => item.productionId))];
    const [records, productions, fences] = await Promise.all([
      Promise.all(items.map((item) => readAgentWork(tx, { accountId, productionId: item.productionId }, item.workId))),
      Promise.all(ids.map((id) => tx.get<Production>(hostedProductionPath(accountId, id)))),
      Promise.all(ids.map((productionId) => readStudioWorkFence(tx, { accountId, productionId }))),
    ]);
    const releases = await Promise.all(ids.map(async (productionId, i) => {
      const fence = fences[i];
      if (!fence || fence.state !== "active" || fence.epoch === null) return null;
      return readStudioReviewedRelease(tx, { accountId, productionId }, fence.epoch);
    }));
    const authority = new Map(ids.map((id, i) => [id, { fence: fences[i]!, release: releases[i] ?? null }]));
    const terminal = new Set(ids.filter((_, i) => productions[i] === null || productions[i]?.status === "cancelled" || productions[i]?.status === "completed"));
    const stopped = new Set(ids.filter((_, i) => fences[i]?.state !== "active"));
    const visible: StudioAgentWorkRecord[] = [];
    for (let i = 0; i < records.length; i++) {
      if (terminal.has(items[i]!.productionId) || stopped.has(items[i]!.productionId)) continue;
      const work = records[i];
      if (!work) throw new StateValueIntegrityError("account work index names a missing record");
      const state = authority.get(items[i]!.productionId);
      if (state && effectiveAgentExecutor(work, choice.choice, now, rt.maxClockSkewMs) === executor
        && agentWorkAuthority(work, state.fence.epoch, executor, state.release) !== null) visible.push(work);
    }
    return visible;
  });
}

/** Changes the choice in one write; unclaimed work follows it at claim time. */
export async function setAgentExecutor(rt: StudioRuntime, address: Pick<StudioAddress, "accountId"> & Partial<Pick<StudioAddress, "productionId">>, input: {
  readonly person: StudioPerson;
  readonly executor: StudioAgentExecutorChoice;
  readonly expectedRevision: number;
}): Promise<{ readonly revision: number; readonly candidates: readonly { readonly productionId: string; readonly epoch: string | null }[] }> {
  const { accountId } = address;
  const person = principalSchema.safeParse(input.person);
  if (!person.success || person.data.kind !== "person" || person.data.accountId !== accountId) throw new StateConflict("account not found");
  if (!studioAgentExecutorChoiceSchema.safeParse(input.executor).success || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new StateConflict("invalid executor choice");
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) throw new StateValueIntegrityError("invalid server clock");
  return rt.db.transaction(async (tx) => {
    const [current, open, listing] = await Promise.all([
      readAgentExecutor(tx, accountId), readAgentWorkOpen(tx, accountId), readStudioListedProductions(tx, accountId),
    ]);
    if (current.revision !== input.expectedRevision) throw new StateConflict("executor_changed");
    const next = studioAgentExecutorSchema.parse({ schemaVersion: 1, revision: current.revision + 1, executor: input.executor, setAt: new Date(now).toISOString(), setBy: person.data });
    const listed = new Set(listing.map((entry) => entry.productionId));
    const candidates = input.executor === "studio" ? [...new Set(open.items.filter((item) => listed.has(item.productionId)).map((item) => item.productionId))] : [];
    const fences = await Promise.all(candidates.map((productionId) => readStudioWorkFence(tx, { accountId, productionId })));
    const activeCandidates = candidates.flatMap((productionId, i) => {
      const fence = fences[i];
      return fence?.state === "active" ? [{ productionId, epoch: fence.epoch }] : [];
    });
    assertStateMutationBudget([next]);
    tx.set(agentExecutorPath(accountId), next);
    return { revision: next.revision, candidates: activeCandidates };
  });
}
