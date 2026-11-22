import { hostedAccountKey, StateConflict, type StateTransaction } from "../production-state.ts";
import type { StudioPerson } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { parseStudioIndex, studioIndexPath, type StudioIndexEntry } from "./production-index.ts";

export const STUDIO_ARCHIVED_FORMAT = "studio-archived-v1";

export interface StudioArchivedEntry {
  readonly productionId: string;
  readonly archivedAt: string;
  readonly archivedBy: StudioPerson;
  /** Missing only on an archive created before the resume hold was introduced. */
  readonly holdId?: string;
}

export function studioArchivedPath(accountId: string): string {
  return `hostedAccounts/${hostedAccountKey(accountId)}/studioProductions/archived`;
}

/** An absent archive is empty; a malformed archive must not make productions visible. */
export async function readStudioArchived(reader: Pick<StateTransaction, "get">, accountId: string): Promise<ReadonlyMap<string, StudioArchivedEntry>> {
  const raw = await reader.get<unknown>(studioArchivedPath(accountId));
  const entries = new Map<string, StudioArchivedEntry>();
  if (raw === null) return entries;
  if (typeof raw !== "object" || Array.isArray(raw) || !("format" in raw) || raw.format !== STUDIO_ARCHIVED_FORMAT
    || !("productions" in raw) || !Array.isArray(raw.productions)) throw new StateConflict("invalid studio archive");
  for (const value of raw.productions) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) throw new StateConflict("invalid studio archive");
    const entry = value as Record<string, unknown>;
    const by = entry.archivedBy;
    if (typeof entry.productionId !== "string" || entry.productionId.length === 0 || Buffer.byteLength(entry.productionId, "utf8") > 500
      || typeof entry.archivedAt !== "string" || !Number.isFinite(Date.parse(entry.archivedAt))
      || new Date(entry.archivedAt).toISOString() !== entry.archivedAt
      || typeof by !== "object" || by === null || Array.isArray(by) || !("kind" in by) || by.kind !== "person"
      || !("accountId" in by) || by.accountId !== accountId || entries.has(entry.productionId)
      || (entry.holdId !== undefined && (typeof entry.holdId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(entry.holdId)))) {
      throw new StateConflict("invalid studio archive");
    }
    entries.set(entry.productionId, { productionId: entry.productionId, archivedAt: entry.archivedAt, archivedBy: { kind: "person", accountId },
      ...(entry.holdId === undefined ? {} : { holdId: entry.holdId as string }) });
  }
  return entries;
}

export async function isStudioProductionArchived(reader: Pick<StateTransaction, "get">, address: StudioAddress): Promise<boolean> {
  return (await readStudioArchived(reader, address.accountId)).has(address.productionId);
}

/** A production is visible only after its account index entry is committed. */
export async function readStudioListedProductions(reader: Pick<StateTransaction, "get">, accountId: string): Promise<readonly StudioIndexEntry[]> {
  const [stored, archived] = await Promise.all([
    reader.get<unknown>(studioIndexPath(accountId)), readStudioArchived(reader, accountId),
  ]);
  return stored === null ? [] : [...parseStudioIndex(stored)].reverse().filter(({ productionId }) => !archived.has(productionId));
}
