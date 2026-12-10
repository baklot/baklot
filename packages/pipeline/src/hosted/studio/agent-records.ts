import {
  STUDIO_AGENT_WORK_INDEX_FORMAT, STUDIO_AGENT_WORK_OPEN_FORMAT,
  studioAgentCandidateHeadSchema, studioAgentCandidateIdSchema, studioAgentCandidateSchema,
  studioAgentReadHeadSchema, studioAgentReadIdSchema, studioAgentReadSchema, studioAgentReadSlot,
  studioAgentWorkIdSchema, studioAgentWorkIndexSchema, studioAgentWorkOpenSchema, studioAgentWorkRecordSchema,
  type StudioAgentCandidate, type StudioAgentCandidateHead, type StudioAgentRead, type StudioAgentReadHead,
  type StudioAgentWorkIndex, type StudioAgentWorkOpen, type StudioAgentWorkRecord,
} from "../../../../core/src/studio/agent-work.ts";
import type { StudioAgentExecutorChoice } from "../../../../core/src/studio/agent-executor.ts";
import { creativeStationSchema, type CreativeStation } from "../../../../core/src/studio/common.ts";
import { encodeFirestoreDocument } from "../firestore-codec.ts";
import { hostedAccountKey, hostedProductionPath, type Production, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget, StateValueIntegrityError } from "../state-values.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress, StudioReader } from "./controller-core.ts";
import { readStudioWorkFence } from "./resume-hold.ts";

function encoded(id: string): string { return Buffer.from(id, "utf8").toString("base64url"); }
function stage(id: CreativeStation): string { return creativeStationSchema.parse(id); }

/** Stable across lifecycle transitions; note targets bind the immutable candidate content. */
export function studioCandidateTargetDigest(candidate: StudioAgentCandidate): string {
  const { state: _state, ...content } = candidate;
  return studioDigest(content);
}
export function agentWorkPath(address: StudioAddress, workId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/agentWork/${encoded(studioAgentWorkIdSchema.parse(workId))}`;
}
export function agentWorkIndexPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/agentWorkIndex/current`;
}
export function agentWorkOpenPath(accountId: string): string {
  return `hostedAccounts/${hostedAccountKey(accountId)}/agentWorkOpen/current`;
}
export function agentCandidatePath(address: StudioAddress, candidateId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/agentCandidates/${encoded(studioAgentCandidateIdSchema.parse(candidateId))}`;
}
export function agentCandidateHeadPath(address: StudioAddress, stageId: CreativeStation): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/agentCandidateHeads/${stage(stageId)}`;
}
export function agentReadPath(address: StudioAddress, readId: string): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/agentReads/${encoded(studioAgentReadIdSchema.parse(readId))}`;
}
export function agentReadHeadPath(address: StudioAddress, stageId: CreativeStation): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/agentReadHeads/${stage(stageId)}`;
}
export function agentExecutorPath(accountId: string): string {
  return `hostedAccounts/${hostedAccountKey(accountId)}/settings/agent-executor`;
}

export function emptyAgentWorkIndex(): StudioAgentWorkIndex {
  return { schemaVersion: 1, format: STUDIO_AGENT_WORK_INDEX_FORMAT, open: [], runner: null };
}
export function emptyAgentWorkOpen(): StudioAgentWorkOpen {
  return { schemaVersion: 1, format: STUDIO_AGENT_WORK_OPEN_FORMAT, items: [] };
}
export async function readAgentWork(reader: StudioReader, address: StudioAddress, workId: string): Promise<StudioAgentWorkRecord | null> {
  const raw = await reader.get<unknown>(agentWorkPath(address, workId));
  if (raw === null) return null;
  const value = studioAgentWorkRecordSchema.safeParse(raw);
  if (!value.success || value.data.workId !== workId || value.data.productionId !== address.productionId) throw new StateValueIntegrityError("invalid agent work record");
  return value.data;
}
export async function readAgentWorkIndex(reader: StudioReader, address: StudioAddress): Promise<StudioAgentWorkIndex> {
  const raw = await reader.get<unknown>(agentWorkIndexPath(address));
  if (raw === null) return emptyAgentWorkIndex();
  const value = studioAgentWorkIndexSchema.safeParse(raw);
  if (!value.success || new Set(value.data.open.map((entry) => entry.workId)).size !== value.data.open.length || value.data.open.some((entry) => entry.state === "done" || entry.state === "superseded")) throw new StateValueIntegrityError("invalid agent work index");
  return value.data;
}
export async function readAgentWorkOpen(reader: StudioReader, accountId: string): Promise<StudioAgentWorkOpen> {
  const raw = await reader.get<unknown>(agentWorkOpenPath(accountId));
  if (raw === null) return emptyAgentWorkOpen();
  const value = studioAgentWorkOpenSchema.safeParse(raw);
  if (!value.success || new Set(value.data.items.map((item) => JSON.stringify([item.productionId, item.workId]))).size !== value.data.items.length) throw new StateValueIntegrityError("invalid agent work open index");
  return value.data;
}

/** Unclaimed or expired work follows the account choice; a live claim keeps its executor. */
export function effectiveAgentExecutor(work: StudioAgentWorkRecord, choice: StudioAgentExecutorChoice, now: number, skew: number): StudioAgentExecutorChoice | null {
  if (work.state === "queued") return choice;
  if (work.state !== "running" || work.lease === null) return null;
  if (work.lease.expiresAtMs > now + skew) return work.executor;
  if (work.lease.expiresAtMs + skew <= now) return choice;
  return null;
}

/** Checks the same per-document budget the Firestore adapter enforces. */
export function agentWorkOpenFits(open: StudioAgentWorkOpen): boolean {
  try {
    encodeFirestoreDocument(open);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Firestore safe document budget exceeded")) return false;
    throw error;
  }
}

export function agentWorkOpenHasRoom(open: StudioAgentWorkOpen, item: StudioAgentWorkOpen["items"][number]): boolean {
  return agentWorkOpenFits({ ...open, items: [...open.items, item] });
}

/** Close a terminal or deleted production's work in bounded, resumable transactions. */
export async function closeProductionAgentWork(rt: StudioRuntime, address: StudioAddress, options: { readonly maxBatches?: number; readonly expectedEpoch?: string | null; readonly authority?: (tx: StateTransaction) => Promise<void> } = {}): Promise<{ readonly closed: number; readonly remaining: number; readonly active: boolean }> {
  if (options.maxBatches !== undefined && (!Number.isSafeInteger(options.maxBatches) || options.maxBatches < 1)) throw new StateValueIntegrityError("invalid cleanup batch limit");
  const initialFence = await readStudioWorkFence(rt.db, address);
  const epoch = options.expectedEpoch === undefined ? initialFence.epoch : options.expectedEpoch;
  if (initialFence.state !== "active" || initialFence.epoch !== epoch) return { closed: 0, remaining: (await readAgentWorkIndex(rt.db, address)).open.length, active: true };
  let closed = 0;
  for (let batch = 0; options.maxBatches === undefined || batch < options.maxBatches; batch++) {
    const result = await rt.db.transaction(async (tx) => {
      if (options.authority !== undefined) await options.authority(tx);
      const [production, index, open, fence] = await Promise.all([
        tx.get<Production>(hostedProductionPath(address.accountId, address.productionId)),
        readAgentWorkIndex(tx, address), readAgentWorkOpen(tx, address.accountId), readStudioWorkFence(tx, address),
      ]);
      if (fence.state !== "active" || fence.epoch !== epoch || (production !== null && production.status !== "cancelled" && production.status !== "completed")) return { closed: 0, remaining: index.open.length, active: true };
      const entries = index.open.slice(0, 62);
      const records = await Promise.all(entries.map((entry) => readAgentWork(tx, address, entry.workId)));
      if (entries.length === 0) {
        const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId) });
        if (nextOpen.items.length !== open.items.length) { assertStateMutationBudget([nextOpen]); tx.set(agentWorkOpenPath(address.accountId), nextOpen); }
        return { closed: open.items.length - nextOpen.items.length, remaining: 0, active: false };
      }
      const now = (rt.clock ?? Date.now)();
      if (!Number.isSafeInteger(now) || now < 0) throw new StateValueIntegrityError("invalid work clock");
      const changed: StudioAgentWorkRecord[] = [];
      let chosen = 0;
      for (let i = 0; i < entries.length; i++) {
        const record = records[i];
        const next = record === null ? null : studioAgentWorkRecordSchema.parse({ ...record, state: "superseded", lease: null, hold: null, updatedAt: new Date(now).toISOString() });
        const count = i + 1;
        const removed = new Set(entries.slice(0, count).map((item) => item.workId));
        const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => !removed.has(item.workId)) });
        const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || !removed.has(item.workId)) });
        try { assertStateMutationBudget([nextIndex, nextOpen, ...changed, ...(next === null ? [] : [next])]); }
        catch (error) {
          if (error instanceof StateValueIntegrityError && error.message.startsWith("state mutation exceeds") && chosen > 0) break;
          throw error;
        }
        if (next !== null) changed.push(next);
        chosen = count;
      }
      const removed = new Set(entries.slice(0, chosen).map((item) => item.workId));
      const nextIndex = studioAgentWorkIndexSchema.parse({ ...index, open: index.open.filter((item) => !removed.has(item.workId)) });
      const nextOpen = studioAgentWorkOpenSchema.parse({ ...open, items: open.items.filter((item) => item.productionId !== address.productionId || !removed.has(item.workId)) });
      for (const work of changed) tx.set(agentWorkPath(address, work.workId), work);
      tx.set(agentWorkIndexPath(address), nextIndex);
      tx.set(agentWorkOpenPath(address.accountId), nextOpen);
      return { closed: chosen, remaining: nextIndex.open.length, active: false };
    });
    closed += result.closed;
    if (result.active || result.remaining === 0) return { closed, remaining: result.remaining, active: result.active };
    if (options.maxBatches !== undefined && batch + 1 >= options.maxBatches) return { closed, remaining: result.remaining, active: false };
  }
  throw new StateValueIntegrityError("invalid cleanup batch limit");
}

/** Reclaims entries of terminal productions before a full index is treated as held. */
export async function pruneTerminalAgentWork(rt: StudioRuntime, accountId: string): Promise<number> {
  const open = await readAgentWorkOpen(rt.db, accountId);
  const ids = [...new Set(open.items.map((item) => item.productionId))];
  const [productions, fences] = await Promise.all([
    Promise.all(ids.map((id) => rt.db.get<Production>(hostedProductionPath(accountId, id)))),
    Promise.all(ids.map((productionId) => readStudioWorkFence(rt.db, { accountId, productionId }))),
  ]);
  let closed = 0;
  for (let i = 0; i < ids.length; i++) {
    const production = productions[i];
    if ((production === null || production?.status === "cancelled" || production?.status === "completed") && fences[i]!.state === "active") {
      const result = await closeProductionAgentWork(rt, { accountId, productionId: ids[i]! }, { expectedEpoch: fences[i]!.epoch });
      closed += result.closed;
    }
  }
  return closed;
}

export async function readStageAgentReadHead(reader: StudioReader, address: StudioAddress, stageId: CreativeStation): Promise<{ readonly head: StudioAgentReadHead | null; readonly reads: readonly StudioAgentRead[] }> {
  const rawHead = await reader.get<unknown>(agentReadHeadPath(address, stageId));
  if (rawHead === null) return { head: null, reads: [] };
  const parsedHead = studioAgentReadHeadSchema.safeParse(rawHead);
  if (!parsedHead.success) throw new StateValueIntegrityError("invalid agent read head");
  const head = parsedHead.data;
  const rawReads = await Promise.all(head.current.map((entry) => reader.get<unknown>(agentReadPath(address, entry.readId))));
  const slots = new Set<string>();
  const reads = rawReads.map((raw, position) => {
    const entry = head.current[position]!;
    const parsed = studioAgentReadSchema.safeParse(raw);
    if (!parsed.success || parsed.data.readId !== entry.readId || parsed.data.role !== entry.role || parsed.data.productionId !== address.productionId || parsed.data.stageId !== stageId) throw new StateValueIntegrityError("agent read is missing or invalid");
    const slot = studioAgentReadSlot(parsed.data);
    if (slots.has(slot)) throw new StateValueIntegrityError("agent read head repeats a logical subject");
    slots.add(slot);
    return parsed.data;
  });
  return { head, reads };
}

export interface StudioStageAgentState {
  readonly work: readonly StudioAgentWorkRecord[];
  readonly candidate: StudioAgentCandidate | null;
  readonly reads: readonly StudioAgentRead[];
}
export async function readStageAgentState(reader: StudioReader, address: StudioAddress, stageId: CreativeStation): Promise<StudioStageAgentState> {
  stage(stageId);
  const [index, rawCandidateHead, { reads }] = await Promise.all([
    readAgentWorkIndex(reader, address),
    reader.get<unknown>(agentCandidateHeadPath(address, stageId)),
    readStageAgentReadHead(reader, address, stageId),
  ]);
  let candidateHead: StudioAgentCandidateHead | null = null;
  if (rawCandidateHead !== null) {
    const parsed = studioAgentCandidateHeadSchema.safeParse(rawCandidateHead);
    if (!parsed.success) throw new StateValueIntegrityError("invalid agent candidate head");
    candidateHead = parsed.data;
  }
  const entries = index.open.filter((item) => item.stageId === stageId);
  const [work, rawCandidate] = await Promise.all([
    Promise.all(entries.map((entry) => readAgentWork(reader, address, entry.workId))),
    candidateHead?.candidateId ? reader.get<unknown>(agentCandidatePath(address, candidateHead.candidateId)) : null,
  ]);
  const checkedWork = work.map((item, position) => {
    const entry = entries[position]!;
    if (item === null || item.stageId !== stageId || item.kind !== entry.kind || item.executor !== entry.executor || item.state !== entry.state) throw new StateValueIntegrityError("agent work index disagrees with its record");
    return item;
  });
  let candidate: StudioAgentCandidate | null = null;
  if (candidateHead?.candidateId) {
    const parsed = studioAgentCandidateSchema.safeParse(rawCandidate);
    if (!parsed.success || parsed.data.candidateId !== candidateHead.candidateId || parsed.data.productionId !== address.productionId || parsed.data.stageId !== stageId) throw new StateValueIntegrityError("agent candidate is missing or invalid");
    candidate = parsed.data;
  }
  return { work: checkedWork, candidate, reads };
}
