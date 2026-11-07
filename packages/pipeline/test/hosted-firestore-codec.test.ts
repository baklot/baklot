import { describe, expect, test } from "bun:test";
import { encodeFirestoreDocument, decodeFirestoreDocument, FIRESTORE_SAFE_DOCUMENT_BUDGET } from "../src/hosted/firestore-codec.ts";
import { operationInputDigest } from "../src/hosted/operation-state.ts";
import type { Json } from "../src/hosted/production-state.ts";

function hasDirectNestedArray(value: unknown): boolean {
 if (Array.isArray(value)) return value.some((entry) => Array.isArray(entry) || hasDirectNestedArray(entry));
 return !!value && typeof value === "object" && Object.values(value).some(hasDirectNestedArray);
}
describe("Firestore JSON document codec", () => {
 test("round-trips nested V2 arrays, empty arrays, unicode and reserved-key collisions", () => {
  const examples = [
   { status: "pending", productionId: "p", payload: { tracks: [[0, 1], [2, [3, 4]]], point: [1, 2, 3], empty: [[], {}] } },
   { state: { "__backlot_array_v1__": [1, 2], "__backlot_object_v1__": { text: "é 🐈" }, nested: [{ "__backlot_array_v1__": [] }] } },
   { numeric: [0, -1.5, 1e20], bool: [true, false, null], object: { "": "empty key" } },
  ];
  for (const example of examples) {
   const encoded = encodeFirestoreDocument(example);
   expect(hasDirectNestedArray(encoded)).toBe(false);
   expect(JSON.parse(JSON.stringify(decodeFirestoreDocument(encoded)))).toEqual(example);
  }
  const query = encodeFirestoreDocument(examples[0]);
  expect(query.status).toBe("pending"); expect(query.productionId).toBe("p");
 });
 test("keeps operation bindings stable after Firestore decoding", () => {
  const settings = { revision: 1, settings: { allowedProviders: ["fal"], selections: { image: { mode: "cost", enabled: true } } } };
  const decoded = decodeFirestoreDocument(encodeFirestoreDocument(settings)) as Json;
  expect(Object.getPrototypeOf(decoded)).toBeNull();
  expect(operationInputDigest(decoded)).toBe(operationInputDigest(settings));
  expect(() => operationInputDigest({ invalid: new Date() } as unknown as Json)).toThrow("invalid JSON value");
 });
 test("unmarked records remain readable and non-JSON inputs refuse", () => {
  const old = { status: "active", values: [1, 2] };
  expect(decodeFirestoreDocument(old)).toBe(old);
  expect(() => encodeFirestoreDocument({ bad: Infinity })).toThrow();
  expect(() => encodeFirestoreDocument({ bad: undefined })).toThrow();
  const cyclic: { self?: unknown } = {}; cyclic.self = cyclic;
  expect(() => encodeFirestoreDocument(cyclic)).toThrow();
  expect(() => encodeFirestoreDocument({ text: "x".repeat(FIRESTORE_SAFE_DOCUMENT_BUDGET - 1024) })).not.toThrow();
  expect(() => encodeFirestoreDocument({ text: "x".repeat(FIRESTORE_SAFE_DOCUMENT_BUDGET) })).toThrow("safe document budget exceeded");
  expect(() => encodeFirestoreDocument({ __backlot_codec_v1__: 1 })).toThrow("reserved");
 });
});
