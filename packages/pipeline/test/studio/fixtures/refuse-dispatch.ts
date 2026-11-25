import type { MemoryStateDatabase } from "../../../src/hosted/memory-state.ts";
import { StateConflict } from "../../../src/hosted/production-state.ts";

/**
 * Makes the dispatch permit refuse once, as an authority that withholds permission does: the write that would move the
 * operation to dispatching throws, so the reservation is cancelled and nothing is sent. Returns what puts the database back.
 */
export function dispatchRefusedOnce(db: MemoryStateDatabase): () => void {
  const transaction = db.transaction.bind(db);
  let armed = true;
  db.transaction = (async (body: Parameters<typeof transaction>[0]) => transaction((tx) => body({
    ...tx,
    set: ((path: string, value: unknown) => {
      if (armed && typeof value === "object" && value !== null && "state" in value && value.state === "dispatching") {
        armed = false;
        throw new StateConflict("the dispatch permit was refused");
      }
      tx.set(path, value as never);
    }) as typeof tx.set,
  }))) as typeof db.transaction;
  return () => { db.transaction = transaction; };
}
