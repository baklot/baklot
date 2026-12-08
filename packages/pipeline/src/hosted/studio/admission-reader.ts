import type { StateDatabase, StateTransaction } from "../production-state.ts";

const strictReaders = new WeakSet<object>();

/** Carry the deployment's admission mode through database and transaction wrappers, never through persisted state. */
export function inheritStrictAdmission<T extends object>(source: object, target: T): T {
  if (strictReaders.has(source)) strictReaders.add(target);
  return target;
}

export function requiresStrictAdmission(reader: object): boolean {
  return strictReaders.has(reader);
}

/** The UID-verified runtime uses the roster. Legacy runtimes are left unchanged until the coordinated rollout. */
export function strictAdmissionDatabase(db: StateDatabase): StateDatabase {
  const wrapped = new Proxy(db, {
    get(target, property) {
      if (property === "transaction") return <T>(body: (tx: StateTransaction) => Promise<T>) => target.transaction((tx) => {
        strictReaders.add(tx);
        return body(tx);
      });
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  strictReaders.add(wrapped);
  return wrapped;
}
