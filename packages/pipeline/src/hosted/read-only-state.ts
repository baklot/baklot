import type { StateDatabase, StateTransaction } from "./production-state.ts";

/** A preflight reader attempted to change the studio store. */
export class ReadOnlyStateWrite extends Error {
  constructor() {
    super("a read-only studio state database cannot write");
    this.name = "ReadOnlyStateWrite";
  }
}

/** Allow transactional reads while refusing every mutation before it can reach the underlying store. */
export function readOnlyStateDatabase(db: StateDatabase): StateDatabase {
  const refuse = (): never => { throw new ReadOnlyStateWrite(); };
  return {
    get: (path) => db.get(path),
    listActions: (accountKey, productionId) => db.listActions(accountKey, productionId),
    transaction: (body) => db.transaction((tx) => {
      const reader: StateTransaction = {
        get: (path) => tx.get(path),
        create: refuse,
        set: refuse,
        delete: refuse,
      };
      return body(reader);
    }),
  };
}
