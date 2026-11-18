import { hostedAccountKey } from "../production-state.ts";

/** The account production index is stored oldest first. */
export const STUDIO_PRODUCTION_INDEX_FORMAT = "studio-production-index-v1";

export interface StudioIndexEntry {
  readonly productionId: string;
  readonly createdAt: string;
}

export function studioIndexPath(accountId: string): string {
  return `hostedAccounts/${hostedAccountKey(accountId)}/studioProductions/index`;
}

/** Parse the complete index, rejecting malformed records rather than hiding them. */
export function parseStudioIndex(value: unknown): readonly StudioIndexEntry[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("production index is not an object");
  const fields = value as Record<string, unknown>;
  if (fields.format !== STUDIO_PRODUCTION_INDEX_FORMAT) throw new Error("production index has an unknown format");
  if (!Array.isArray(fields.productions)) throw new Error("productions is not a list");
  return fields.productions.map((entry) => {
    if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error("production index entry is not an object");
    const record = entry as Record<string, unknown>;
    if (typeof record.productionId !== "string") throw new Error("productionId is not a string");
    if (typeof record.createdAt !== "string") throw new Error("createdAt is not a string");
    return { productionId: record.productionId, createdAt: record.createdAt };
  });
}
