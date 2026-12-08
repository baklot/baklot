import { hostedAccountKey, OUTSTANDING_ACTION_STATUSES, outstandingActionCollectionPath, type Action, type StateTransaction } from "../production-state.ts";
import type { StudioAddress } from "./controller-core.ts";
import { studioDigest } from "./contract.ts";

export const STUDIO_FENCED_ACTION_LIMIT = 256;

export interface StudioActionSetFact {
 readonly accountKey: string;
 readonly productionId: string;
 readonly digest: string;
}

function validActionSet(actions: readonly Action[], productionId?: string): boolean {
 if (actions.length > STUDIO_FENCED_ACTION_LIMIT) return false;
 const ids = new Set<string>();
 for (const action of actions) {
  if (!action || typeof action.id !== "string" || action.id.length === 0 || ids.has(action.id)
   || !OUTSTANDING_ACTION_STATUSES.some((status) => status === action.status)
   || (productionId !== undefined && action.productionId !== productionId)) return false;
  ids.add(action.id);
 }
 return true;
}

/** Digest the full documents in a stable order, refusing ambiguous or unbounded sets. */
export function studioActionSetDigest(actions: readonly Action[]): string {
 if (!validActionSet(actions)) throw new Error("invalid outstanding action set");
 return studioDigest([...actions].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** Record the exact production-scoped set seen during a quote. */
export function studioActionSetRecorder(address: StudioAddress): {
 record(accountKey: string, productionId: string | undefined, actions: readonly Action[]): void;
 facts(): readonly StudioActionSetFact[];
} {
 const accountKey = hostedAccountKey(address.accountId);
 outstandingActionCollectionPath(accountKey, address.productionId);
 if (address.productionId === undefined) throw new Error("invalid production id");
 let fact: StudioActionSetFact | undefined;
 return {
  record(account, productionId, actions) {
   if (account !== accountKey || productionId !== address.productionId) throw new Error("invalid action query scope");
   if (!validActionSet(actions, productionId)) throw new Error("invalid outstanding action set");
   const digest = studioActionSetDigest(actions);
   if (fact !== undefined && fact.digest !== digest) throw new Error("action query moved");
   fact = { accountKey, productionId, digest };
  },
  facts: () => fact === undefined ? [] : [{ ...fact }],
 };
}

/** Re-run every recorded query inside the transaction, before the caller writes. */
export async function studioActionSetsHold(
 tx: Pick<StateTransaction, "queryOutstandingActions">,
 facts: readonly StudioActionSetFact[],
): Promise<"holds" | "moved" | "unsupported"> {
 if (tx.queryOutstandingActions === undefined) return "unsupported";
 for (const fact of facts) {
  const actions = await tx.queryOutstandingActions(fact.accountKey, fact.productionId);
  if (!validActionSet(actions, fact.productionId) || studioActionSetDigest(actions) !== fact.digest) return "moved";
 }
 return "holds";
}
