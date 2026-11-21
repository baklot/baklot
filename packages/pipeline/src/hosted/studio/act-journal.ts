import { randomUUID } from "node:crypto";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import type { StudioAct } from "./after-act.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { assertStudioWorkActive, readStudioReviewedRelease, readStudioWorkFence, studioReleaseScope, type StudioWorkFence } from "./resume-hold.ts";

export type StudioJournalAct = Exclude<StudioAct, { readonly kind: "commission" | "restored" | "action_finished" }>
  | { readonly kind: "compile_only"; readonly sourceId: string };
export interface StudioActToken { readonly key: string; readonly tokenId: string }
export interface StudioJournalEntry extends StudioActToken {
  readonly act: StudioJournalAct;
  readonly dueAtMs: number;
  readonly failures: number;
  /** Producer provenance is fixed at acceptance, never at replay or claim time. */
  readonly authorizedEpoch?: string | null;
  readonly releaseHoldId?: string;
}
export interface StudioActJournal {
  readonly format: "studio-act-journal-v1";
  readonly entries: Readonly<Record<string, StudioJournalEntry>>;
}
export interface StudioJournalOrigin {
  readonly authorizedEpoch?: string | null;
  readonly releaseHoldId?: string;
}
export interface PreparedStudioActJournal {
  /** Stage the actual committed act; duplicate identities retain their original token. */
  append(act: StudioJournalAct): StudioActToken;
  /** Include these exact values with the producer's documents in its mutation-budget check. */
  mutationDocuments(): readonly unknown[];
  /** Write the staged journal and discovery index without performing any reads. */
  write(): void;
}
const LIMIT = 32;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

export function studioActJournalPath(address: StudioAddress): string {
  return `${hostedProductionPath(address.accountId, address.productionId)}/studioWork/acts`;
}

function validAct(value: unknown): value is StudioJournalAct {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const act = value as Record<string, unknown>;
  const id = (item: unknown) => typeof item === "string" && item.length > 0 && Buffer.byteLength(item, "utf8") <= 500;
  const station = () => id(act.stageId);
  switch (act.kind) {
    case "stage_call": return station() && id(act.callId) && Object.keys(act).length === 3;
    case "decision": return station() && Array.isArray(act.decisionIds) && act.decisionIds.length > 0 && act.decisionIds.every(id) && Object.keys(act).length === 3;
    case "version": return station() && id(act.artifactId) && Number.isSafeInteger(act.revision) && (act.revision as number) > 0 && Object.keys(act).length === 4;
    case "proposal_accepted": return id(act.proposalId) && Object.keys(act).length === 2;
    case "plan_assessed": return id(act.actionId) && Object.keys(act).length === 2;
    case "make_again": return station() && id(act.workId) && Object.keys(act).length === 3;
    case "work_finished": return id(act.workId) && Object.keys(act).length === 2;
    case "media_ready": return station() && Number.isSafeInteger(act.version) && (act.version as number) > 0 && Object.keys(act).length === 3;
    case "compile_only": return typeof act.sourceId === "string" && /^sha256:[0-9a-f]{64}$/.test(act.sourceId) && Object.keys(act).length === 2;
    default: return false;
  }
}

/** Refuse malformed journals, rather than silently losing an accepted continuation. */
export async function readStudioActJournal(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<StudioActJournal | null> {
  const value = await reader.get<unknown>(studioActJournalPath(address));
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value) || value === null) throw new StateConflict("invalid act journal");
  const journal = value as StudioActJournal;
  if (journal.format !== "studio-act-journal-v1" || Object.keys(journal).sort().join(",") !== "entries,format"
    || !journal.entries || typeof journal.entries !== "object" || Array.isArray(journal.entries) || Object.keys(journal.entries).length > LIMIT) {
    throw new StateConflict("invalid act journal");
  }
  for (const [key, entry] of Object.entries(journal.entries)) {
    if (!entry || Object.keys(entry).some((field) => !["act", "dueAtMs", "failures", "key", "tokenId", "authorizedEpoch", "releaseHoldId"].includes(field))
      || entry.key !== key || !validAct(entry.act) || studioDigest(entry.act) !== key || typeof entry.tokenId !== "string" || !uuid.test(entry.tokenId)
      || (entry.authorizedEpoch !== undefined && entry.authorizedEpoch !== null && !uuid.test(entry.authorizedEpoch))
      || (entry.releaseHoldId !== undefined && !uuid.test(entry.releaseHoldId))
      || (entry.releaseHoldId !== undefined && entry.releaseHoldId !== entry.authorizedEpoch)
      || !Number.isSafeInteger(entry.dueAtMs) || entry.dueAtMs < 0 || !Number.isSafeInteger(entry.failures) || entry.failures < 0) {
      throw new StateConflict("invalid act journal entry");
    }
  }
  return journal;
}

/** All reads happen here, before the producer writes its authoritative acceptance. */
export async function prepareStudioActJournal(tx: StateTransaction, address: StudioAddress, nowMs: number, expectedEpoch?: string | null, origin?: StudioJournalOrigin): Promise<PreparedStudioActJournal> {
  if (!Number.isSafeInteger(nowMs) || nowMs < 0) throw new StateConflict("invalid act journal time");
  // The discovery rail imports this journal; defer it to avoid a controller initialization cycle.
  const { prepareStudioOpenWork } = await import("./work-index.ts");
  const [before, fence, markOpen] = await Promise.all([
    readStudioActJournal(tx, address), assertStudioWorkActive(tx, address, expectedEpoch), prepareStudioOpenWork(tx, address, nowMs),
  ]);
  if (origin?.releaseHoldId !== undefined && !uuid.test(origin.releaseHoldId)) throw new StateConflict("invalid act journal origin");
  if (origin?.authorizedEpoch !== undefined && origin.authorizedEpoch !== null && !uuid.test(origin.authorizedEpoch)) throw new StateConflict("invalid act journal origin");
  if (origin?.releaseHoldId !== undefined && origin.releaseHoldId !== origin.authorizedEpoch) throw new StateConflict("invalid act journal origin");
  const entries: Record<string, StudioJournalEntry> = { ...before?.entries };
  let changed = false;
  let written = false;
  return {
    append(act) {
      if (written || !validAct(act)) throw new StateConflict("invalid act journal append");
      const key = studioDigest(act);
      const existing = entries[key];
      if (existing) return { key, tokenId: existing.tokenId };
      if (Object.keys(entries).length >= LIMIT) throw new StateConflict("act journal full");
      const entry = {
        key, tokenId: randomUUID(), act, dueAtMs: nowMs, failures: 0,
        ...(origin === undefined ? { authorizedEpoch: fence.epoch } : origin)
      } satisfies StudioJournalEntry;
      entries[key] = entry;
      changed = true;
      return { key, tokenId: entry.tokenId };
    },
    mutationDocuments() {
      return changed ? [{ format: "studio-act-journal-v1", entries } satisfies StudioActJournal, ...markOpen.documents] : [];
    },
    write() {
      if (written) throw new StateConflict("act journal already written");
      written = true;
      if (!changed) return;
      const next = { format: "studio-act-journal-v1", entries } satisfies StudioActJournal;
      assertStateMutationBudget([next]);
      markOpen();
      if (before === null) tx.create(studioActJournalPath(address), next); else tx.set(studioActJournalPath(address), next);
    },
  };
}

export interface PreparedStudioCompileOnlyJournals {
  readonly entries: readonly { readonly address: StudioAddress; readonly token: StudioActToken; readonly fence: StudioWorkFence }[];
  mutationDocuments(): readonly unknown[];
  write(): void;
}

/**
 * A shared acceptance records each affected production's compile before the
 * acceptance commits, including held productions. The source ID binds the
 * complete shared asset and accepted proposal, not a synthetic stage act.
 */
export async function prepareStudioCompileOnlyJournals(
  tx: StateTransaction, addresses: readonly StudioAddress[], sourceId: string, nowMs: number,
): Promise<PreparedStudioCompileOnlyJournals> {
  if (!/^sha256:[0-9a-f]{64}$/.test(sourceId) || !Number.isSafeInteger(nowMs) || nowMs < 0) throw new StateConflict("invalid shared compile continuation");
  const unique = [...new Map(addresses.map((address) => [JSON.stringify([address.accountId, address.productionId]), address])).values()];
  if (unique.some((address) => address.accountId !== unique[0]?.accountId)) throw new StateConflict("shared compile crosses accounts");
  const [fences, journals] = await Promise.all([
    Promise.all(unique.map((address) => readStudioWorkFence(tx, address))),
    Promise.all(unique.map((address) => readStudioActJournal(tx, address))),
  ]);
  const act = { kind: "compile_only", sourceId } as const;
  const key = studioDigest(act);
  const staged = unique.map((address, i) => {
    const before = journals[i] ?? null;
    const existing = before?.entries[key];
    if (!existing && Object.keys(before?.entries ?? {}).length >= LIMIT) throw new StateConflict("act journal full");
    const entry: StudioJournalEntry = existing ?? {
      key, tokenId: randomUUID(), act, dueAtMs: nowMs, failures: 0,
      ...(fences[i]!.state === "active" ? { authorizedEpoch: fences[i]!.epoch } : {})
    };
    const next: StudioActJournal | null = existing ? null : { format: "studio-act-journal-v1", entries: { ...before?.entries, [key]: entry } };
    return { address, fence: fences[i]!, before, next, token: { key, tokenId: entry.tokenId } };
  });
  // The discovery rail imports this journal; defer it to avoid a controller initialization cycle.
  const { prepareStudioOpenWorkBatch } = await import("./work-index.ts");
  const markOpen = await prepareStudioOpenWorkBatch(tx, staged.filter((item) => item.next !== null && item.fence.state === "active").map((item) => item.address), nowMs);
  const documents = [...staged.flatMap((item) => item.next === null ? [] : [item.next]), ...markOpen.documents];
  assertStateMutationBudget(documents);
  let written = false;
  return {
    entries: staged.map(({ address, token, fence }) => ({ address, token, fence })),
    mutationDocuments() { return documents; },
    write() {
      if (written) throw new StateConflict("compile journals already written");
      written = true;
      for (const item of staged) {
        if (item.next === null) continue;
        const path = studioActJournalPath(item.address);
        if (item.before === null) tx.create(path, item.next); else tx.set(path, item.next);
      }
      markOpen();
    },
  };
}

/**
 * Deliver the original act and acknowledge only its exact token under the same
 * active epoch. A stopped attempt does not alter its deadline or failure count.
 */
export async function deliverStudioJournalAct(rt: StudioRuntime, address: StudioAddress, token: StudioActToken, expectedEpoch?: string | null): Promise<"delivered" | "stopped"> {
  const [journal, fence] = await Promise.all([readStudioActJournal(rt.db, address), readStudioWorkFence(rt.db, address)]);
  const entry = journal?.entries[token.key];
  if (!entry || entry.tokenId !== token.tokenId) return "delivered";
  if (fence.state !== "active" || (expectedEpoch !== undefined && expectedEpoch !== fence.epoch)) return "stopped";
  const release = await readStudioReviewedRelease(rt.db, address, fence.epoch);
  const retained = studioReleaseScope(entry, fence.epoch) !== null;
  if (retained && !release?.journal.some((item) => item.key === token.key && item.tokenId === token.tokenId)) return "stopped";
  const scope = retained && release !== null ? { release, source: { kind: "journal" as const, ...token } } : undefined;
  const now = (rt.clock ?? Date.now)();
  if (!Number.isSafeInteger(now) || now < 0) throw new StateConflict("invalid act journal time");
  if (entry.dueAtMs > now) throw new StateConflict("act journal retry not due");
  try {
    // Both modules eventually import the journal; deferred imports keep their classes initialized.
    if (entry.act.kind === "compile_only") {
      const { recompileStudioPlan } = await import("./controller.ts");
      const db = scope === undefined ? rt.db : (await import("./after-act.ts")).fenceStudioReplayDatabase(rt.db, address, fence.epoch, scope);
      const compiled = await recompileStudioPlan(db, address, { ...(rt.clock === undefined ? {} : { clock: rt.clock }), expectedEpoch: fence.epoch });
      if (compiled.failures.length > 0) throw new StateConflict("shared production plan cannot compile");
    } else {
      const { afterStudioAct } = await import("./after-act.ts");
      if (await afterStudioAct(rt, address, entry.act, fence.epoch, scope) !== "delivered") return "stopped";
    }
  } catch (error) {
    const changed = await rt.db.transaction(async (tx) => {
      const [current, currentFence] = await Promise.all([readStudioActJournal(tx, address), readStudioWorkFence(tx, address)]);
      const saved = current?.entries[token.key];
      if (currentFence.state !== "active" || currentFence.epoch !== fence.epoch) return false;
      if (!saved || saved.tokenId !== token.tokenId) return true;
      // A concurrent delivery may already have scheduled this same token.
      if (saved.failures !== entry.failures || saved.dueAtMs !== entry.dueAtMs) return true;
      const failures = saved.failures + 1;
      const delay = Math.min(3_600_000, 60_000 * 2 ** Math.min(saved.failures, 6));
      const dueAtMs = (rt.clock ?? Date.now)() + delay;
      if (!Number.isSafeInteger(failures) || !Number.isSafeInteger(dueAtMs) || dueAtMs < 0) throw new StateConflict("act journal retry overflow");
      const next = { format: "studio-act-journal-v1", entries: { ...current!.entries, [token.key]: { ...saved, failures, dueAtMs } } } satisfies StudioActJournal;
      assertStateMutationBudget([next]);
      tx.set(studioActJournalPath(address), next);
      return true;
    });
    if (!changed) return "stopped";
    throw error;
  }
  return rt.db.transaction(async (tx) => {
    const [current, currentFence] = await Promise.all([readStudioActJournal(tx, address), readStudioWorkFence(tx, address)]);
    if (currentFence.state !== "active" || currentFence.epoch !== fence.epoch) return "stopped";
    const saved = current?.entries[token.key];
    if (scope !== undefined) {
      const currentRelease = await readStudioReviewedRelease(tx, address, fence.epoch);
      if (currentRelease === null || studioDigest(currentRelease) !== studioDigest(scope.release)
        || !currentRelease.journal.some((item) => item.key === token.key && item.tokenId === token.tokenId)) return "stopped";
    }
    if (!saved || saved.tokenId !== token.tokenId) return "delivered";
    const entries = { ...current!.entries };
    delete entries[token.key];
    if (Object.keys(entries).length === 0) tx.delete(studioActJournalPath(address));
    else {
      const next = { format: "studio-act-journal-v1", entries } satisfies StudioActJournal;
      assertStateMutationBudget([next]);
      tx.set(studioActJournalPath(address), next);
    }
    return "delivered";
  });
}
