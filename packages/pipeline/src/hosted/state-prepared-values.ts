import type { Json, StateDatabase, StateTransaction } from "./production-state.ts";
import { canonicalStateJson, loadJsonValue, stateScopePath, StateValueIntegrityError, verifyPublishedJsonValue, type JsonValueRef, type StateScope } from "./state-values.ts";
import { assertOutsideStateTransaction } from "./state-transaction-guard.ts";

/** This bound applies only to the current references in one authorization,
 * not to a production's lifetime values or history. */
export const MAX_PREPARED_VALUE_REFERENCES = 16;
export interface PreparedJsonValues {
 readonly scopePath: string;
 readonly refs: Readonly<Record<string, JsonValueRef>>;
 readonly values: Readonly<Record<string, Json>>;
}
const issued = new WeakSet<object>();
function freezeJson(value: Json): Json {
 if (value && typeof value === "object") {
  for (const child of Object.values(value)) freezeJson(child);
  Object.freeze(value);
 }
 return value;
}

/** Prepare immutable content outside Firestore's retryable transaction. */
export async function prepareJsonValues(db: StateDatabase, scope: StateScope, refs: Readonly<Record<string, JsonValueRef>>): Promise<PreparedJsonValues> {
 assertOutsideStateTransaction();
 if (!refs || typeof refs !== "object" || Array.isArray(refs)) throw new StateValueIntegrityError("invalid prepared references");
 const names = Object.keys(refs).sort();
 if (names.length > MAX_PREPARED_VALUE_REFERENCES || names.some(name => !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(name))) throw new StateValueIntegrityError("prepared value reference budget exceeded");
 const frozenRefs: Record<string, JsonValueRef> = Object.create(null);
 const values: Record<string, Json> = Object.create(null);
 for (const name of names) {
  const ref = refs[name];
  if (!ref) throw new StateValueIntegrityError("missing prepared value reference");
  const copy = { ...ref };
  const value = await loadJsonValue(db, scope, copy);
  frozenRefs[name] = Object.freeze(copy);
  values[name] = freezeJson(value);
 }
 const prepared = Object.freeze({ scopePath: stateScopePath(scope), refs: Object.freeze(frozenRefs), values: Object.freeze(values) });
 issued.add(prepared);
 return prepared;
}

/** Compare only small reference metadata and immutable manifests in the
 * authoritative transaction; callers also fence their own head/revision. */
export async function verifyPreparedJsonValues(tx: Pick<StateTransaction, "get">, scope: StateScope, prepared: PreparedJsonValues, currentRefs: Readonly<Record<string, JsonValueRef>>): Promise<void> {
 if (!prepared || !issued.has(prepared) || prepared.scopePath !== stateScopePath(scope) || !currentRefs || typeof currentRefs !== "object" || Array.isArray(currentRefs) || canonicalStateJson(prepared.refs) !== canonicalStateJson(currentRefs)) throw new StateValueIntegrityError("stale or invalid prepared values");
 const names = Object.keys(prepared.refs);
 if (names.length > MAX_PREPARED_VALUE_REFERENCES) throw new StateValueIntegrityError("prepared value reference budget exceeded");
 for (const name of names) await verifyPublishedJsonValue(tx, scope, prepared.refs[name]!);
}
