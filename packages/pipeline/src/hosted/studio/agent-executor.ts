import {
  studioAgentExecutorChoiceSchema, studioAgentExecutorSchema,
  type StudioAgentExecutorChoice,
} from "../../../../core/src/studio/agent-executor.ts";
import { studioAgentWorkIndexSchema, studioAgentWorkOpenSchema, studioAgentWorkRecordSchema, type StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { principalSchema } from "../../../../core/src/studio/common.ts";
import { hostedProductionPath, StateConflict, type Production, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import type { StudioPerson, StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { agentExecutorPath, agentWorkIndexPath, agentWorkOpenPath, agentWorkPath, effectiveAgentExecutor, readAgentWork, readAgentWorkIndex, readAgentWorkOpen } from "./agent-records.ts";
import { agentWorkAuthority } from "./agent-work-authority.ts";
import { hasStudioEditorialMakeConfirmation, isStudioEditorialStage, STUDIO_EDITORIAL_PRICE_LINE, studioEditorialMakeNeedsConfirmation } from "./call-budget.ts";
import { readStudioListedProductions } from "./production-listing.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, StudioWorkStopped } from "./resume-hold.ts";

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
        && agentWorkAuthority(work, state.fence.epoch, executor, state.release) !== null
        && await hasStudioEditorialMakeConfirmation(tx, { accountId, productionId: items[i]!.productionId }, work, executor)) visible.push(work);
    }
    return visible;
  });
}

/** A changed account choice revokes a held make's quote before it can be claimed or reserved. */
export async function reholdUnconfirmedEditorialWork(rt: StudioRuntime, address: StudioAddress): Promise<void> {
  const initialFence = await readStudioWorkFence(rt.db, address);
  if (initialFence.state !== "active") return;
  // Most productions have no editorial make in flight: a plain read of the index says so, and nothing then opens a
  // transaction. A make that appears after this read is checked at claim and reservation, which also enforce its confirmation.
  const outline = await readAgentWorkIndex(rt.db, address);
  if (!outline.open.some((entry) => entry.kind === "make" && isStudioEditorialStage(entry.stageId) && (entry.state === "queued" || entry.state === "running"))) return;
  for (;;) {
    const changed = await rt.db.transaction(async (tx) => {
      await assertStudioWorkActive(tx, address, initialFence.epoch);
      const [choice, index, open] = await Promise.all([
        readAgentExecutor(tx, address.accountId), readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId),
      ]);
      const entries = index.open.filter((entry) => entry.kind === "make" && isStudioEditorialStage(entry.stageId) && (entry.state === "queued" || entry.state === "running"));
      const records = await Promise.all(entries.map((entry) => readAgentWork(tx, address, entry.workId)));
      const candidates: StudioAgentWorkRecord[] = [];
      for (let i = 0; i < entries.length; i++) {
        const entry = entries[i]!;
        const work = records[i];
        if (!work || work.stageId !== entry.stageId || work.kind !== entry.kind || work.state !== entry.state || work.executor !== entry.executor
          || !open.items.some((item) => item.productionId === address.productionId && item.workId === entry.workId)) {
          throw new StateValueIntegrityError("agent work indexes disagree");
        }
        if (studioEditorialMakeNeedsConfirmation(work) && !await hasStudioEditorialMakeConfirmation(tx, address, work, choice.choice)) candidates.push(work);
      }
      if (candidates.length === 0) return 0;
      const now = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0) throw new StateValueIntegrityError("invalid work clock");
      const held: StudioAgentWorkRecord[] = [];
      for (const work of candidates.slice(0, 62)) {
        const next = studioAgentWorkRecordSchema.parse({ ...work, state: "held", executor: null, lease: null,
          hold: { reason: "spend_refused", detail: STUDIO_EDITORIAL_PRICE_LINE }, updatedAt: new Date(now).toISOString() });
        const ids = new Set([...held.map((item) => item.workId), work.workId]);
        const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((entry) => ids.has(entry.workId)
          ? { ...entry, state: "held", executor: null } : entry) });
        const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || !ids.has(item.workId)) });
        try { assertStateMutationBudget([nextIndex, nextOpen, ...held, next]); }
        catch (error) {
          if (error instanceof StateValueIntegrityError && error.message.startsWith("state mutation exceeds") && held.length > 0) break;
          throw error;
        }
        held.push(next);
      }
      const ids = new Set(held.map((work) => work.workId));
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.map((entry) => ids.has(entry.workId)
        ? { ...entry, state: "held", executor: null } : entry) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || !ids.has(item.workId)) });
      for (const work of held) tx.set(agentWorkPath(address, work.workId), work);
      tx.set(agentWorkIndexPath(address), nextIndex);
      tx.set(agentWorkOpenPath(address.accountId), nextOpen);
      return held.length;
    }).catch((error: unknown) => {
      if (error instanceof StudioWorkStopped) return 0;
      throw error;
    });
    if (changed === 0) return;
  }
}


/** Changes the choice and returns any previously confirmed makes to a price hold. */
export async function setAgentExecutor(rt: StudioRuntime, address: Pick<StudioAddress, "accountId"> & Partial<Pick<StudioAddress, "productionId">>, input: {
  readonly person: StudioPerson;
  readonly executor: StudioAgentExecutorChoice;
  readonly expectedRevision: number;
  readonly authorize?: (tx: StateTransaction) => Promise<void>;
}): Promise<{ readonly revision: number; readonly candidates: readonly { readonly productionId: string; readonly epoch: string | null }[] }> {
  const { accountId } = address;
  const person = principalSchema.safeParse(input.person);
  if (!person.success || person.data.kind !== "person" || person.data.accountId !== accountId) throw new StateConflict("account not found");
  if (!studioAgentExecutorChoiceSchema.safeParse(input.executor).success || !Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 0) throw new StateConflict("invalid executor choice");
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) throw new StateValueIntegrityError("invalid server clock");
  const result = await rt.db.transaction(async (tx) => {
    const [current, open, listing] = await Promise.all([
      readAgentExecutor(tx, accountId), readAgentWorkOpen(tx, accountId), readStudioListedProductions(tx, accountId),
    ]);
    if (current.revision !== input.expectedRevision) throw new StateConflict("executor_changed");
    const next = current.choice === input.executor ? null
      : studioAgentExecutorSchema.parse({ schemaVersion: 1, revision: current.revision + 1, executor: input.executor, setAt: new Date(now).toISOString(), setBy: person.data });
    const listed = new Set(listing.map((entry) => entry.productionId));
    const candidates = input.executor === "studio" ? [...new Set(open.items.filter((item) => listed.has(item.productionId)).map((item) => item.productionId))] : [];
    const fences = await Promise.all(candidates.map((productionId) => readStudioWorkFence(tx, { accountId, productionId })));
    const activeCandidates = candidates.flatMap((productionId, i) => {
      const fence = fences[i];
      return fence?.state === "active" ? [{ productionId, epoch: fence.epoch }] : [];
    });
    if (input.authorize !== undefined) await input.authorize(tx);
    if (next !== null) {
      assertStateMutationBudget([next]);
      tx.set(agentExecutorPath(accountId), next);
    }
    return { revision: next?.revision ?? current.revision, candidates: activeCandidates, productions: next === null ? [] : [...new Set(open.items.map((item) => item.productionId))] };
  });
  for (const productionId of result.productions) await reholdUnconfirmedEditorialWork(rt, { accountId, productionId });
  return { revision: result.revision, candidates: result.candidates };
}
