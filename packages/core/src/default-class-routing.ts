/**
 * The class routing records a production starts with (studio-application phase E, decision L13; 09 section 4).
 *
 * A production's class records are copied from the account's template at commission, and selection reads only the
 * records. This module builds that starting set from the catalog. It is pure: it reads no storage and no clock.
 *
 * Every record it writes is mode cheapest_eligible, permits every catalog model of its class, and holds no fallback,
 * no estimate and no pin. It never ranks or filters models by price or quality: eligibility and price are decided at
 * selection time (provider-selection.ts), never here.
 */
import { OPERATION_CLASS_IDS, OPERATION_CLASSES, type OperationClass } from "./operation-classes.ts";
import type { CatalogEntry } from "./provider-catalog-entry.ts";
import { compareBytes } from "./provider-selection.ts";
import type { ModelRef } from "./provider-vocabulary.ts";
import { validateRoutingRecord, type ClassRoutingRecord, type RoutingRule } from "./routing-record.ts";

export interface DefaultClassRoutingInput {
  /**
   * The production the records are for. A routing record names its class only, so the id is checked and not stored;
   * the caller writes each record under that production.
   */
  readonly productionId: string;
  /**
   * The catalog entries, or a function giving the entries for one class (ProviderCatalog.forClass). Either way an
   * entry counts for a class only when its operationClasses names that class.
   */
  readonly catalog: readonly CatalogEntry[] | ((operationClass: OperationClass) => readonly CatalogEntry[]);
  /** The classes to consider. Default: every operation class. */
  readonly operationClasses?: readonly OperationClass[];
}

export interface DefaultClassRouting {
  /** One valid class record per routed-by-price class that has a catalog entry, in operation class file order. */
  readonly records: readonly ClassRoutingRecord[];
  /**
   * Routed-by-price classes with no catalog entry. They get no record and show as unrouted. Classes that are not
   * routed by price are not listed: they never take a record.
   */
  readonly unrouted: readonly OperationClass[];
}

/** The catalog models of one class: distinct by provider and model, sorted bytewise by provider, then model. */
function permittedModels(entries: readonly CatalogEntry[], operationClass: OperationClass): ModelRef[] {
  const byKey = new Map<string, ModelRef>();
  for (const entry of entries) {
    if (!entry.operationClasses.includes(operationClass)) continue;
    byKey.set(`${entry.provider}\u0000${entry.model}`, { provider: entry.provider, model: entry.model });
  }
  return [...byKey.values()].sort((a, b) => compareBytes(a.provider, b.provider) || compareBytes(a.model, b.model));
}

/** Builds the starting class routing records from the catalog. Throws only when the catalog holds an identifier no record may name. */
export function defaultClassRoutingRecords(input: DefaultClassRoutingInput): DefaultClassRouting {
  if (typeof input.productionId !== "string" || input.productionId.trim() === "") throw new Error("invalid production id");
  const wanted = new Set<OperationClass>(input.operationClasses ?? OPERATION_CLASS_IDS);
  const catalog = input.catalog;
  const entriesOf = typeof catalog === "function" ? catalog : (operationClass: OperationClass) => catalog.filter((entry) => entry.operationClasses.includes(operationClass));

  const records: ClassRoutingRecord[] = [];
  const unrouted: OperationClass[] = [];
  for (const operationClass of OPERATION_CLASS_IDS) {
    if (!wanted.has(operationClass) || !OPERATION_CLASSES[operationClass].routedByPrice) continue;
    const permitted = permittedModels(entriesOf(operationClass), operationClass);
    if (permitted.length === 0) {
      unrouted.push(operationClass);
      continue;
    }
    const rules: RoutingRule = { permitted, mode: "cheapest_eligible", fallback: false, estimates: false };
    const record: ClassRoutingRecord = { schemaVersion: 1, scope: { kind: "class", operationClass }, rules };
    const checked = validateRoutingRecord(record);
    if (!checked.valid) throw new Error(`default routing for ${operationClass} is not a valid record: ${JSON.stringify(checked.failures)}`);
    records.push(record);
  }
  return { records, unrouted };
}
