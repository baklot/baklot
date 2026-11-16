import type { StateDatabase, StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";

/**
 * A document path is valid for Firestore's doc() only with an even, non-zero number of non-empty components. The deployed
 * FirestoreStateDatabase hands every path to doc(), which throws on any other path. MemoryStateDatabase accepts any string,
 * so a suite over the memory store cannot see that failure unless its reads and writes pass through this check (SR1-SERVER-005).
 */
export function assertDocumentPath(path: string): void {
  const parts = path.split("/");
  if (parts.length % 2 !== 0 || parts.some((part) => part === "")) {
    throw new Error(`Your path does not contain an even number of components: ${path}`);
  }
}

/** A StateDatabase that applies assertDocumentPath to every operation, inside a transaction or outside one. */
export function strictStateDatabase(inner: StateDatabase): StateDatabase {
  return {
    transaction: <T>(body: (tx: StateTransaction) => Promise<T>) =>
      inner.transaction<T>((tx) =>
        body({
          get: <V>(path: string) => {
            assertDocumentPath(path);
            return tx.get<V>(path);
          },
          create: <V>(path: string, value: V) => {
            assertDocumentPath(path);
            tx.create<V>(path, value);
          },
          set: <V>(path: string, value: V) => {
            assertDocumentPath(path);
            tx.set<V>(path, value);
          },
          delete: (path: string) => {
            assertDocumentPath(path);
            tx.delete(path);
          },
        }),
      ),
    get: <T>(path: string) => {
      assertDocumentPath(path);
      return inner.get<T>(path);
    },
    listActions: (accountKey, productionId) => inner.listActions(accountKey, productionId),
  };
}
