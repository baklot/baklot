import { describe, expect, test } from "bun:test";
import { FalPricingRepository, type FalPricingFetch } from "../src/hosted/fal-pricing.ts";
import { hostedCredentialDocumentId } from "../src/hosted/credential-identity.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";

const model = "fal-ai/flux/dev";
const authorize = async () => { };
function response(unit = "image", price = 0.025) {
 return JSON.stringify({ prices: [{ endpoint_id: model, unit_price: price, unit, currency: "USD" }], next_cursor: null, has_more: false });
}
async function setup(body = response()) {
 const db = new MemoryStateDatabase(); let now = 1000; let seen: { url: string; method: string | undefined; auth: string | null; redirect: RequestRedirect | undefined } | null = null;
 const fetcher: FalPricingFetch = async (input, init) => {
  seen = { url: String(input), method: init?.method, auth: new Headers(init?.headers).get("authorization"), redirect: init?.redirect };
  return new Response(body, { status: 200 });
 };
 const path = `providerCredentials/${hostedCredentialDocumentId("account", "fal")}`;
 await db.transaction(async (tx) => { tx.set(path, { schema: 1, revision: 3, state: "active" }); });
 const prices = new FalPricingRepository(db, "account", 100, () => now, fetcher);
 return { db, prices, path, seen: () => seen, setNow: (value: number) => { now = value; } };
}
describe("Fal first-party pricing", () => {
 test("read-only documented endpoint stores immutable account-bound estimated price", async () => {
  const f = await setup(); const evidence = await f.prices.refresh(model, 3, "credential", authorize);
  expect(f.seen()).toEqual({ url: `https://api.fal.ai/v1/models/pricing?endpoint_id=${encodeURIComponent(model)}`, method: undefined, auth: "Key credential", redirect: "error" });
  const current = await f.db.transaction((tx) => f.prices.currentInTransaction(tx, model, 3));
  expect(current.evidence.digest).toBe(evidence.digest); expect(current.estimatedMicros).toBe(25000);
  await expect(f.db.transaction((tx) => f.prices.currentInTransaction(tx, model, 4))).rejects.toThrow("stale or invalid");
  f.setNow(1100);
  await expect(f.db.transaction((tx) => f.prices.currentInTransaction(tx, model, 3))).rejects.toThrow("stale or invalid");
 });
 test("unknown units, extra rows, credential rotation and other accounts fail closed", async () => {
  const f = await setup(response("megapixel"));
  await expect(f.prices.refresh(model, 3, "credential", authorize)).rejects.toThrow("unsupported");
  const many = await setup(JSON.stringify({ prices: [{ endpoint_id: model, unit_price: 1, unit: "image", currency: "USD" }, { endpoint_id: model, unit_price: 2, unit: "image", currency: "USD" }], next_cursor: null, has_more: false }));
  await expect(many.prices.refresh(model, 3, "credential", authorize)).rejects.toThrow("ambiguous");
  const rotated = await setup();
  await rotated.db.transaction(async (tx) => { tx.set(rotated.path, { schema: 1, revision: 4, state: "active" }); });
  await expect(rotated.prices.refresh(model, 3, "credential", authorize)).rejects.toThrow("credential changed");
  const other = new FalPricingRepository(rotated.db, "other", 100, () => 1000);
  await expect(rotated.db.transaction((tx) => other.currentInTransaction(tx, model, 3))).rejects.toThrow("unavailable");
 });
 test("rounds sub-micro dollar amounts upward and rejects invalid prices", async () => {
  const f = await setup(response("image", 0.0000001)); await f.prices.refresh(model, 3, "credential", authorize);
  expect((await f.db.transaction((tx) => f.prices.currentInTransaction(tx, model, 3))).estimatedMicros).toBe(1);
  const bad = await setup(response("image", 0)); await expect(bad.prices.refresh(model, 3, "credential", authorize)).rejects.toThrow("invalid fal price");
 });
 test("lease loss between fetch and publication cannot install price evidence", async () => {
  const f = await setup(); let checks = 0;
  await expect(f.prices.refresh(model, 3, "credential", async () => {
   checks++;
   if (checks === 2) throw new Error("lease expired");
  })).rejects.toThrow("lease expired");
  expect(checks).toBe(2);
  await expect(f.db.transaction((tx) => f.prices.currentInTransaction(tx, model, 3))).rejects.toThrow("unavailable");
 });
 test("rejects oversized streaming responses before publishing evidence", async () => {
  const db = new MemoryStateDatabase(); let cancelled = false; let chunks = 0; let signal: AbortSignal | null | undefined;
  await db.transaction(async (tx) => { tx.set(`providerCredentials/${hostedCredentialDocumentId("account", "fal")}`, { schema: 1, revision: 3, state: "active" }); });
  const fetcher: FalPricingFetch = async (_input, init) => {
   signal = init?.signal;
   return new Response(new ReadableStream<Uint8Array>({
    pull(controller) { chunks++; controller.enqueue(new Uint8Array(40_000)); },
    cancel() { cancelled = true; },
   }));
  };
  const prices = new FalPricingRepository(db, "account", 100, () => 1000, fetcher);
  await expect(prices.refresh(model, 3, "credential", authorize)).rejects.toThrow("too large");
  expect(cancelled).toBe(true);
  expect(chunks).toBeLessThan(4);
  expect(signal).toBeInstanceOf(AbortSignal);
  await expect(db.transaction((tx) => prices.currentInTransaction(tx, model, 3))).rejects.toThrow("unavailable");
 });
});
