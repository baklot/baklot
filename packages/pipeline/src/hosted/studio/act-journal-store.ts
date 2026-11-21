import { randomUUID } from "node:crypto";
import type { StudioAgentWorkRecord } from "../../../../core/src/studio/agent-work.ts";
import { hostedProductionPath, StateConflict, type StateTransaction } from "../production-state.ts";
import { assertStateMutationBudget } from "../state-values.ts";
import type { StudioAct } from "./act.ts";
import { studioDigest } from "./contract.ts";
import { assertStudioWorkActive, readStudioWorkFence, studioReleaseScope, type StudioWorkFence } from "./resume-hold.ts";
import { prepareStudioOpenWork, prepareStudioOpenWorkBatch } from "./open-work-index.ts";

type StudioAddress = { readonly accountId: string; readonly productionId: string };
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
  readonly authorizedEpoch?: string | null | undefined;
  readonly releaseHoldId?: string;
}
/** Preserve the immutable producer origin, including legacy records with no fields. */
export function studioWorkOrigin(work: StudioAgentWorkRecord): StudioJournalOrigin {
  return {
    ...(work.authorizedEpoch === undefined ? {} : { authorizedEpoch: work.authorizedEpoch }),
    ...(work.releaseHoldId === undefined ? {} : { releaseHoldId: work.releaseHoldId }),
  };
}

export interface PreparedStudioActJournal {
  /** Stage the actual committed act; duplicate identities retain their original token. */
  append(act: StudioJournalAct): StudioActToken;
  /** Include these exact values with the producer's documents in its mutation-budget check. */
  mutationDocuments(): readonly unknown[];
  /** Write the staged journal and discovery index without performing any reads. */
  write(): void;
}
export const STUDIO_ACT_JOURNAL_LIMIT = 32;
export const STUDIO_ACT_JOURNAL_OWNER_RESERVE = 8;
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
    || !journal.entries || typeof journal.entries !== "object" || Array.isArray(journal.entries) || Object.keys(journal.entries).length > STUDIO_ACT_JOURNAL_LIMIT) {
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
  const [before, fence, markOpen] = await Promise.all([
    readStudioActJournal(tx, address), assertStudioWorkActive(tx, address, expectedEpoch), prepareStudioOpenWork(tx, address, nowMs),
  ]);
  if (origin !== undefined) studioReleaseScope(origin, fence.epoch);
  const entries: Record<string, StudioJournalEntry> = { ...before?.entries };
  let changed = false;
  let written = false;
  return {
    append(act) {
      if (written || !validAct(act)) throw new StateConflict("invalid act journal append");
      if (act.kind === "work_finished" && origin === undefined) throw new StateConflict("work completion needs its work origin");
      if (act.kind !== "work_finished" && origin !== undefined) throw new StateConflict("invalid act journal origin");
      const key = studioDigest(act);
      const existing = entries[key];
      if (existing) return { key, tokenId: existing.tokenId };
      if (Object.keys(entries).length >= STUDIO_ACT_JOURNAL_LIMIT) throw new StateConflict("act journal full");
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
    if (!existing && Object.keys(before?.entries ?? {}).length >= STUDIO_ACT_JOURNAL_LIMIT) throw new StateConflict("act journal full");
    const entry: StudioJournalEntry = existing ?? {
      key, tokenId: randomUUID(), act, dueAtMs: nowMs, failures: 0,
      ...(fences[i]!.state === "active" ? { authorizedEpoch: fences[i]!.epoch } : {})
    };
    const next: StudioActJournal | null = existing ? null : { format: "studio-act-journal-v1", entries: { ...before?.entries, [key]: entry } };
    return { address, fence: fences[i]!, before, next, token: { key, tokenId: entry.tokenId } };
  });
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
