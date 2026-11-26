import type { RightsRecord } from "../../../../core/src/studio/rights.ts";
import { StateConflict, type StateDatabase } from "../../../src/hosted/production-state.ts";
import { recordStudioRights } from "../../../src/hosted/studio/rights-ledger.ts";

/**
 * A source licence for one file, on record in a project, as the studio now needs before a client's file is edited for pay. A
 * grant is recorded a day before `atMs`, so it covers a use at `atMs`.
 */
export function sourceGrantFor(accountId: string, digest: string, atMs = Date.UTC(2026, 0, 2), useId = "source_grant"): RightsRecord {
  return {
    schemaVersion: 1, useId, kind: "source_licence", subject: digest, scope: "project", scopeId: "own", evidenceDigest: `sha256:${"a".repeat(64)}`,
    terms: { commercialUse: "allowed" }, recordedBy: { kind: "person", accountId }, recordedAt: new Date(atMs - 86_400_000).toISOString(),
    status: "active", withdrawnAt: null, withdrawnBy: null, cites: null,
  };
}

/** Records the licence for a file at the project `own`, the layer every account has. A licence already on record stays as it is. */
export async function recordSourceGrant(db: StateDatabase, accountId: string, digest: string, atMs = Date.UTC(2026, 0, 2), useId = "source_grant"): Promise<void> {
  try { await recordStudioRights(db, accountId, { kind: "project", projectId: "own" }, sourceGrantFor(accountId, digest, atMs, useId)); }
  catch (error) { if (!(error instanceof StateConflict) || !error.message.includes("already exists")) throw error; }
}
