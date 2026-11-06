import type { DocumentData, Firestore } from "@google-cloud/firestore";
import type { Action, StateDatabase, StateTransaction } from "./production-state.ts";

/** Uses the supplied Firestore client, including FIRESTORE_EMULATOR_HOST when configured. */
export class FirestoreStateDatabase implements StateDatabase {
  constructor(private readonly firestore: Firestore) { }

  async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
    return this.firestore.runTransaction(async (transaction) => body({
      get: async <V>(path: string): Promise<V | null> => {
        const snapshot = await transaction.get(this.firestore.doc(path));
        return snapshot.exists ? snapshot.data() as V : null;
      },
      create: <V>(path: string, value: V): void => { transaction.create(this.firestore.doc(path), value as DocumentData); },
      set: <V>(path: string, value: V): void => { transaction.set(this.firestore.doc(path), value as DocumentData); },
    }));
  }
  async get<T>(path: string): Promise<T | null> {
    const snapshot = await this.firestore.doc(path).get();
    return snapshot.exists ? snapshot.data() as T : null;
  }
  async listActions(accountKey: string): Promise<Action[]> {
    const snapshot = await this.firestore.collection(`hostedAccounts/${accountKey}/actions`).where("status", "in", ["pending", "running"]).get();
    return snapshot.docs.map((doc) => doc.data() as Action);
  }
}
