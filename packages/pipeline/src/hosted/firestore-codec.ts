// Firestore refuses any field name matching __.*__, at the top level and inside maps ("field name __x__ is reserved").
// Nothing in the test suite talks to a real database, so only a deployed write shows it. Keep these names plain.
const VERSION = "backlot_codec_v1";
const ARRAY = "backlot_array_v1";
const OBJECT = "backlot_object_v1";
// Firestore's 1 MiB limit includes protobuf and field-name overhead. Keep a
// conservative half-limit budget and charge each encoded node separately.
export const FIRESTORE_SAFE_DOCUMENT_BUDGET = 524_288;
export class FirestoreDocumentBudgetExceeded extends Error {
 constructor(estimate: number) {
  super(`Firestore safe document budget exceeded (${estimate} bytes; limit ${FIRESTORE_SAFE_DOCUMENT_BUDGET})`);
  this.name = "FirestoreDocumentBudgetExceeded";
 }
}
type Value = null | boolean | number | string | Value[] | { [key: string]: Value };

function encode(value: unknown, inArray: boolean, ancestors: Set<object>): Value {
 if (value === null || typeof value === "string" || typeof value === "boolean") return value;
 if (typeof value === "number" && Number.isFinite(value)) return value;
 if (typeof value !== "object" || ancestors.has(value)) throw new Error("Firestore codec requires finite acyclic JSON");
 const proto = Object.getPrototypeOf(value);
 if (!Array.isArray(value) && proto !== Object.prototype && proto !== null) throw new Error("Firestore codec requires plain JSON objects");
 ancestors.add(value);
 try {
  if (Array.isArray(value)) {
   const items = value.map((item) => encode(item, true, ancestors));
   return inArray ? { [ARRAY]: items } : items;
  }
  const source = value as Record<string, unknown>;
  const keys = Object.keys(source);
  if (keys.includes(ARRAY) || keys.includes(OBJECT)) return { [OBJECT]: keys.map((key) => ({ key, value: encode(source[key], false, ancestors) })) };
  const result: Record<string, Value> = {};
  for (const key of keys) result[key] = encode(source[key], false, ancestors);
  return result;
 } finally { ancestors.delete(value); }
}
function decode(value: unknown): Value {
 if (value === null || typeof value === "string" || typeof value === "boolean") return value;
 if (typeof value === "number" && Number.isFinite(value)) return value;
 if (Array.isArray(value)) return value.map(decode);
 if (typeof value !== "object" || value === null) throw new Error("invalid Firestore codec data");
 const source = value as Record<string, unknown>, keys = Object.keys(source);
 if (keys.length === 1 && keys[0] === ARRAY) {
  if (!Array.isArray(source[ARRAY])) throw new Error("invalid encoded array");
  return source[ARRAY].map(decode);
 }
 if (keys.length === 1 && keys[0] === OBJECT) {
  if (!Array.isArray(source[OBJECT])) throw new Error("invalid escaped object");
  const result: Record<string, Value> = Object.create(null);
  for (const entry of source[OBJECT]) {
   if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("invalid escaped property");
   const property = entry as Record<string, unknown>;
   if (typeof property.key !== "string" || Object.prototype.hasOwnProperty.call(result, property.key) || !Object.prototype.hasOwnProperty.call(property, "value")) throw new Error("invalid escaped property");
   result[property.key] = decode(property.value);
  }
  return result;
 }
 const result: Record<string, Value> = Object.create(null);
 for (const key of keys) result[key] = decode(source[key]);
 return result;
}
function nodeOverhead(value: Value): number {
 if (Array.isArray(value)) return 32 + value.reduce((sum: number, entry) => sum + nodeOverhead(entry), 0);
 if (value !== null && typeof value === "object") return 32 + Object.entries(value).reduce((sum, [key, entry]) => sum + 32 + Buffer.byteLength(key, "utf8") + nodeOverhead(entry), 0);
 return 32;
}
/** Encode a document while leaving top-level fields independently queryable.
 * The version marker distinguishes these documents from pre-codec records. */
export function encodeFirestoreDocument(value: unknown): Record<string, Value> {
 if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Firestore document must be an object");
 const source = value as Record<string, unknown>;
 if (Object.prototype.hasOwnProperty.call(source, VERSION)) throw new Error("Firestore document uses reserved codec field");
 const result: Record<string, Value> = Object.create(null);
 result[VERSION] = 1;
 for (const key of Object.keys(source)) result[key] = encode(source[key], false, new Set());
 const bytes = Buffer.byteLength(JSON.stringify(result), "utf8");
 const estimate = bytes + nodeOverhead(result);
 if (estimate > FIRESTORE_SAFE_DOCUMENT_BUDGET) throw new FirestoreDocumentBudgetExceeded(estimate);
 return result;
}
export function decodeFirestoreDocument(value: unknown): unknown {
 if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("invalid Firestore document");
 const source = value as Record<string, unknown>;
 if (!Object.prototype.hasOwnProperty.call(source, VERSION)) return value;
 if (source[VERSION] !== 1) throw new Error("unsupported Firestore codec version");
 const result: Record<string, Value> = Object.create(null);
 for (const key of Object.keys(source)) if (key !== VERSION) result[key] = decode(source[key]);
 return result;
}
