import type { Firestore, QueryDocumentSnapshot, Transaction } from "@google-cloud/firestore";
import { assertOutstandingActionDocumentId, OUTSTANDING_ACTION_STATUSES, outstandingActionCollectionPath, type Action, type StateDatabase, type StateTransaction } from "./production-state.ts";
import { encodeFirestoreDocument, decodeFirestoreDocument } from "./firestore-codec.ts";
import { assertOutsideStateTransaction, runStateTransactionBody } from "./state-transaction-guard.ts";
import { assertFirestoreDocumentPath } from "./firestore-path.ts";

function outstandingActionQuery(firestore: Firestore, accountKey: string, productionId?: string) {
 let query = firestore.collection(outstandingActionCollectionPath(accountKey, productionId)).where("status", "in", [...OUTSTANDING_ACTION_STATUSES]);
 if (productionId !== undefined) query = query.where("productionId", "==", productionId);
 return query;
}

function outstandingAction(doc: QueryDocumentSnapshot): Action {
 const action = decodeFirestoreDocument(doc.data()) as Action;
 assertOutstandingActionDocumentId(doc.id, action);
 return action;
}

/** Wrap an existing Firestore transaction so direct services use the same
 * versioned encoding as the state repository. */
export function adaptFirestoreTransaction(firestore: Firestore, transaction: Transaction): StateTransaction {
 return {
  get: async <V>(path: string): Promise<V | null> => {
   assertFirestoreDocumentPath(path);
   const snapshot = await transaction.get(firestore.doc(path));
   return snapshot.exists ? decodeFirestoreDocument(snapshot.data()) as V : null;
  },
  queryOutstandingActions: async (accountKey, productionId) => {
   if (productionId === undefined) throw new Error("invalid production id");
   const snapshot = await transaction.get(outstandingActionQuery(firestore, accountKey, productionId));
   return snapshot.docs.map(outstandingAction);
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
  const snapshot = await outstandingActionQuery(this.firestore, accountKey, productionId).get();
  return snapshot.docs.map(outstandingAction);
 }
}
