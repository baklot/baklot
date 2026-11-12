import { validateOperationClassSettings, type OperationClassSettings } from "../../../core/src/operation-class-settings.ts";
import { hostedAccountKey, StateConflict, type AccountId, type StateTransaction } from "./production-state.ts";

/** The per-class caps document for one account (DISPATCH.md phase E, contract D). Separate from settings/providers. */
export function operationClassSettingsPath(accountId: AccountId): string {
  return `hostedAccounts/${hostedAccountKey(accountId)}/settings/operation-classes`;
}

/**
 * Reads the caps document inside the caller's transaction. Returns null when it is absent. A stored document the
 * mirror refuses is a state conflict, never a default.
 */
export async function readOperationClassSettingsInTransaction(tx: StateTransaction, accountId: AccountId): Promise<OperationClassSettings | null> {
  const stored = await tx.get<unknown>(operationClassSettingsPath(accountId));
  if (stored === null || stored === undefined) return null;
  const result = validateOperationClassSettings(stored);
  if (!result.valid) throw new StateConflict("invalid operation class settings");
  return result.settings;
}
