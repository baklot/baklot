import { describe, expect, test } from "bun:test";
import { encodeFirestoreDocument, decodeFirestoreDocument, FIRESTORE_SAFE_DOCUMENT_BUDGET } from "../src/hosted/firestore-codec.ts";
import { operationInputDigest } from "../src/hosted/operation-state.ts";
import type { Json } from "../src/hosted/production-state.ts";

function hasDirectNestedArray(value: unknown): boolean {
 if (Array.isArray(value)) return value.some((entry) => Array.isArray(entry) || hasDirectNestedArray(entry));
 return !!value && typeof value === "object" && Object.values(value).some(hasDirectNestedArray);
}
/** Firestore refuses a field name matching __.*__, at the top level and inside maps: "field name __x__ is reserved". */
function reservedFieldNames(value: unknown): string[] {
 if (Array.isArray(value)) return value.flatMap(reservedFieldNames);
 if (!value || typeof value !== "object") return [];
 return Object.entries(value).flatMap(([key, entry]) => [...(/^__.*__$/.test(key) ? [key] : []), ...reservedFieldNames(entry)]);
}
const examples = [
 { status: "pending", productionId: "p", payload: { tracks: [[0, 1], [2, [3, 4]]], point: [1, 2, 3], empty: [[], {}] } },
 { state: { "backlot_array_v1": [1, 2], "backlot_object_v1": { text: "é 🐈" }, nested: [{ "backlot_array_v1": [] }] } },
 { numeric: [0, -1.5, 1e20], bool: [true, false, null], object: { "": "empty key" } },
];
describe("Firestore JSON document codec", () => {
 test("round-trips nested V2 arrays, empty arrays, unicode and reserved-key collisions", () => {
  for (const example of examples) {
   const encoded = encodeFirestoreDocument(example);
   expect(hasDirectNestedArray(encoded)).toBe(false);
   expect(JSON.parse(JSON.stringify(decodeFirestoreDocument(encoded)))).toEqual(example);
  }
  const query = encodeFirestoreDocument(examples[0]);
  expect(query.status).toBe("pending"); expect(query.productionId).toBe("p");
 });
 test("emits no field name Firestore reserves, at any depth", () => {
  for (const example of examples) expect(reservedFieldNames(encodeFirestoreDocument(example))).toEqual([]);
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
  expect(() => encodeFirestoreDocument({ backlot_codec_v1: 1 })).toThrow("reserved");
 });
});
