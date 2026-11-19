import { MemoryStateDatabase } from "../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateTransaction } from "../../../packages/pipeline/src/hosted/production-state.ts";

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

/**
 * The memory store with assertDocumentPath applied to every read and write, inside a transaction or outside one. It is a
 * MemoryStateDatabase, so the starter fixture accepts it (packages/pipeline/test/studio/fixtures/starter-production.ts).
 */
export class StrictMemoryStateDatabase extends MemoryStateDatabase {
  override get<T>(path: string): Promise<T | null> {
    assertDocumentPath(path);
    return super.get<T>(path);
  }

  override transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return super.transaction<T>((tx) => body({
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
    }));
  }
}
