import type { Firestore, Transaction } from "@google-cloud/firestore";
import type { Action, StateDatabase, StateTransaction } from "./production-state.ts";
import { encodeFirestoreDocument, decodeFirestoreDocument } from "./firestore-codec.ts";
import { assertOutsideStateTransaction, runStateTransactionBody } from "./state-transaction-guard.ts";
import { assertFirestoreDocumentPath } from "./firestore-path.ts";

/** Wrap an existing Firestore transaction so direct services use the same
 * versioned encoding as the state repository. */
export function adaptFirestoreTransaction(firestore: Firestore, transaction: Transaction): StateTransaction {
 return {
  get: async <V>(path: string): Promise<V | null> => {
   assertFirestoreDocumentPath(path);
   const snapshot = await transaction.get(firestore.doc(path));
   return snapshot.exists ? decodeFirestoreDocument(snapshot.data()) as V : null;
  },
  create: <V>(path: string, value: V): void => { assertFirestoreDocumentPath(path); transaction.create(firestore.doc(path), encodeFirestoreDocument(value)); },
  set: <V>(path: string, value: V): void => { assertFirestoreDocumentPath(path); transaction.set(firestore.doc(path), encodeFirestoreDocument(value)); },
  delete: (path: string): void => { assertFirestoreDocumentPath(path); transaction.delete(firestore.doc(path)); },
 };
}

/** Uses the supplied Firestore client, including FIRESTORE_EMULATOR_HOST when configured. */
export class FirestoreStateDatabase implements StateDatabase {
 constructor(private readonly firestore: Firestore) { }

 async transaction<T>(body: (tx: StateTransaction) => Promise<T>): Promise<T> {
  assertOutsideStateTransaction();
  return this.firestore.runTransaction((transaction) => runStateTransactionBody(() => body(adaptFirestoreTransaction(this.firestore, transaction))));
 }
 async get<T>(path: string): Promise<T | null> {
  assertOutsideStateTransaction();
  assertFirestoreDocumentPath(path);
  const snapshot = await this.firestore.doc(path).get();
  return snapshot.exists ? decodeFirestoreDocument(snapshot.data()) as T : null;
 }
 async listActions(accountKey: string, productionId?: string): Promise<Action[]> {
  assertOutsideStateTransaction();
  let query = this.firestore.collection(`hostedAccounts/${accountKey}/actions`).where("status", "in", ["pending", "running"]);
  if (productionId !== undefined) {
   query = query.where("productionId", "==", productionId);
  }
  const snapshot = await query.get();
  return snapshot.docs.map((doc) => decodeFirestoreDocument(doc.data()) as Action);
 }
}
