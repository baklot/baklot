import { describe, expect, test } from "bun:test";
import type { Firestore, Transaction } from "@google-cloud/firestore";
import { FirestoreStateDatabase } from "../src/hosted/firestore-state.ts";

interface FakeRef {
 readonly path: string;
 get(): Promise<{ exists: boolean; data(): unknown }>;
}

/** A local optimistic transaction fake with the same read-conflict rule for sets and deletes. */
class FakeFirestore {
 private readonly documents = new Map<string, unknown>();

 doc(path: string): FakeRef {
  return {
   path,
   get: async () => {
    const value = structuredClone(this.documents.get(path));
    return { exists: value !== undefined, data: () => value };
   },
  };
 }

 async runTransaction<T>(body: (tx: Transaction) => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
   const reads = new Map<string, string | undefined>();
   const writes: (() => void)[] = [];
   const tx = {
    get: async (ref: FakeRef) => {
     if (writes.length > 0) throw new Error("Firestore transactions require all reads before writes");
     const snapshot = await ref.get();
     reads.set(ref.path, JSON.stringify(snapshot.data()));
     return snapshot;
    },
    create: (ref: FakeRef, value: unknown) => {
     writes.push(() => {
      if (this.documents.has(ref.path)) throw new Error("document already exists");
      this.documents.set(ref.path, structuredClone(value));
     });
    },
    set: (ref: FakeRef, value: unknown) => { writes.push(() => this.documents.set(ref.path, structuredClone(value))); },
    delete: (ref: FakeRef) => { writes.push(() => this.documents.delete(ref.path)); },
   };
   const result = await body(tx as unknown as Transaction);
   if ([...reads].some(([path, value]) => JSON.stringify(this.documents.get(path)) !== value)) continue;
   for (const write of writes) write();
   return result;
  }
  throw new Error("transaction conflicted");
 }
}

describe("Firestore state transaction deletes", () => {
 test("commits, rolls back on failure, and tolerates a missing document", async () => {
  const db = new FirestoreStateDatabase(new FakeFirestore() as unknown as Firestore);
  await db.transaction(async (tx) => { tx.set("test/doc", { revision: 1 }); });
  await expect(db.transaction(async (tx) => {
   tx.delete("test/doc");
   throw new Error("cancelled");
  })).rejects.toThrow("cancelled");
  expect(await db.get("test/doc")).toEqual({ revision: 1 });
  await db.transaction(async (tx) => { tx.delete("test/doc"); tx.delete("test/missing"); });
  expect(await db.get("test/doc")).toBeNull();
  expect(await db.get("test/missing")).toBeNull();
 });

 test("a read after delete is refused and the Firestore transaction rolls back", async () => {
  const db = new FirestoreStateDatabase(new FakeFirestore() as unknown as Firestore);
  await db.transaction(async (tx) => { tx.set("test/doc", { revision: 1 }); });
  await expect(db.transaction(async (tx) => {
   tx.delete("test/doc");
   await tx.get("test/doc");
  })).rejects.toThrow("reads before writes");
  expect(await db.get("test/doc")).toEqual({ revision: 1 });
 });

 test("a replacement after the read retries the delete instead of deleting the replacement", async () => {
  const db = new FirestoreStateDatabase(new FakeFirestore() as unknown as Firestore);
  await db.transaction(async (tx) => { tx.set("test/doc", { revision: 1 }); });
  const read = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const revisions: (number | undefined)[] = [];
  const deleting = db.transaction(async (tx) => {
   const current = await tx.get<{ revision: number }>("test/doc");
   revisions.push(current?.revision);
   if (current?.revision === 1) {
    read.resolve();
    await resume.promise;
    tx.delete("test/doc");
   }
  });
  await read.promise;
  await db.transaction(async (tx) => { tx.set("test/doc", { revision: 2 }); });
  resume.resolve();
  await deleting;
  expect(revisions).toEqual([1, 2]);
  expect(await db.get("test/doc")).toEqual({ revision: 2 });
 });
});
