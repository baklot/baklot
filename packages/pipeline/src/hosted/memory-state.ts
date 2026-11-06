import type { Action, StateDatabase, StateTransaction } from "./production-state.ts";

/** Local test adapter only. Share one instance between clients to model durable state. */
export class MemoryStateDatabase implements StateDatabase {
  private documents = new Map<string, unknown>();
  private queue: Promise<void> = Promise.resolve();

  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    const { promise, resolve: release } = Promise.withResolvers<void>();
    const prior = this.queue;
    this.queue = promise;
    await prior;
    try {
      const documents = structuredClone(this.documents);
      const result = await body({
        get: async <V>(path: string): Promise<V | null> => documents.has(path) ? structuredClone(documents.get(path)) as V : null,
        create: <V>(path: string, value: V): void => {
          if (documents.has(path)) throw new Error("document already exists");
          documents.set(path, structuredClone(value));
        },
        set: <V>(path: string, value: V): void => { documents.set(path, structuredClone(value)); },
      });
      this.documents = documents;
      return structuredClone(result);
    } finally { release(); }
  }
  async get<T>(path: string): Promise<T | null> {
    await this.queue;
    return this.documents.has(path) ? structuredClone(this.documents.get(path)) as T : null;
  }
  async listActions(accountKey: string): Promise<Action[]> {
    await this.queue;
    const prefix = `hostedAccounts/${accountKey}/actions/`;
    return [...this.documents.entries()].filter(([path]) => path.startsWith(prefix)).map(([, value]) => structuredClone(value) as Action);
  }
}
