import type { Action, StateDatabase, StateTransaction } from "./production-state.ts";
import { assertOutsideStateTransaction, runStateTransactionBody } from "./state-transaction-guard.ts";
import { assertFirestoreDocumentPath } from "./firestore-path.ts";

/** Local test adapter only. Share one instance between clients to model durable state. */
export class MemoryStateDatabase implements StateDatabase {
  private documents = new Map<string, unknown>();
  private queue: Promise<void> = Promise.resolve();

  /** Every stored document by path, as deep copies: the recovery drill's rehearsal copy and a test's snapshot of the whole store. */
  exportDocuments(): ReadonlyMap<string, unknown> {
    return new Map([...this.documents].map(([path, value]) => [path, structuredClone(value)]));
  }
  /** A database holding deep copies of the given documents. Every path is checked as a Firestore document path. */
  static fromDocuments(documents: ReadonlyMap<string, unknown>): MemoryStateDatabase {
    const database = new MemoryStateDatabase();
    for (const [path, value] of documents) { assertFirestoreDocumentPath(path); database.documents.set(path, structuredClone(value)); }
    return database;
  }

  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    assertOutsideStateTransaction();
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const prior = this.queue;
    this.queue = promise;
    await prior;
    try {
      const documents = structuredClone(this.documents);
      let wrote = false;
      const result = await runStateTransactionBody(() => body({
        get: async <V>(path: string): Promise<V | null> => {
          if (wrote) throw new Error("Firestore transactions require all reads before writes");
          assertFirestoreDocumentPath(path);
          return documents.has(path) ? structuredClone(documents.get(path)) as V : null;
        },
        create: <V>(path: string, value: V): void => {
          assertFirestoreDocumentPath(path);
          wrote = true;
          if (documents.has(path)) throw new Error("document already exists");
          documents.set(path, structuredClone(value));
        },
        set: <V>(path: string, value: V): void => { assertFirestoreDocumentPath(path); wrote = true; documents.set(path, structuredClone(value)); },
        delete: (path: string): void => { assertFirestoreDocumentPath(path); wrote = true; documents.delete(path); },
      }));
      this.documents = documents;
      return structuredClone(result);
    } finally { release(); }
  }
  async get<T>(path: string): Promise<T | null> {
    assertOutsideStateTransaction();
    await this.queue;
    assertFirestoreDocumentPath(path);
    return this.documents.has(path) ? structuredClone(this.documents.get(path)) as T : null;
  }
  async listActions(accountKey: string, productionId?: string): Promise<Action[]> {
    assertOutsideStateTransaction();
    await this.queue;
    const prefix = `hostedAccounts/${accountKey}/actions/`;
    return [...this.documents.entries()]
      .filter(([path]) => path.startsWith(prefix))
      .map(([, value]) => structuredClone(value) as Action)
      .filter((action) => (action.status === "pending" || action.status === "running") && (productionId === undefined || action.productionId === productionId));
  }
}
