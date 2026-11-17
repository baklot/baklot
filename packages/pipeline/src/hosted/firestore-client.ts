import { Firestore } from "@google-cloud/firestore";
import { FirestoreStateDatabase } from "./firestore-state.ts";

/** Construct the pipeline's Firestore adapter using its own declared client dependency. */
export function openFirestoreState(projectId: string, databaseId: string) {
 const firestore = new Firestore({ projectId, databaseId });
 return { db: new FirestoreStateDatabase(firestore), close: () => firestore.terminate() };
}
