import type { StateTransaction } from "../production-state.ts";
import { parseStudioIndex, studioIndexPath, type StudioIndexEntry } from "./production-index.ts";

/** A production is visible only after its account index entry is committed. */
export async function readStudioListedProductions(reader: Pick<StateTransaction, "get">, accountId: string): Promise<readonly StudioIndexEntry[]> {
  const stored = await reader.get<unknown>(studioIndexPath(accountId));
  return stored === null ? [] : [...parseStudioIndex(stored)].reverse();
}
