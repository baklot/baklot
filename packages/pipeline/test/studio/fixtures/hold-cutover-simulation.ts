import { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../../src/hosted/studio/contract.ts";

/** Simulates a successful cutover in a local test. It is not evidence about any deployed writer. */
export function withSimulatedHoldWriterCutover<T extends StudioRuntime>(rt: T): T {
  if (!(rt.db instanceof MemoryStateDatabase)) throw new Error("hold cutover simulation requires an in-memory store");
  return { ...rt, testOnlySimulatedHoldWriterCutover: async () => true };
}

/** Preserve the actual memory-store identity when instrumenting its methods for a test. */
export function wrapSimulatedMemoryDatabase(db: StateDatabase, overrides: StateDatabase): StateDatabase {
  if (!(db instanceof MemoryStateDatabase)) throw new Error("hold cutover simulation requires an in-memory store");
  return new Proxy(db, {
    get(target, key) {
      const overridden = Reflect.get(overrides, key);
      if (overridden !== undefined) return typeof overridden === "function" ? overridden.bind(overrides) : overridden;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
