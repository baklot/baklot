import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { buildStudioSourceLedger } from "../../src/hosted/studio/reels.ts";
import { f3MediaDigest, seedF3 } from "./fixtures/produce-production.ts";

describe("source ledger media verification", () => {
 test("reads every distinct file once, records a byte mismatch and persists the result", async () => {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 19);
  const seeded = await seedF3(db, { clock });
  const data = new Map(seeded.mediaIds.map((id) => [f3MediaDigest(id), Buffer.from(JSON.stringify({ f3Media: id }))] as const));
  for (const [digest, bytes] of data) expect(`sha256:${createHash("sha256").update(bytes).digest("hex")}`).toBe(digest);
  const damaged = f3MediaDigest("board-study/SH02");
  const counts = new Map<string, number>();
  const store: StudioMediaStore = {
   async stat(_address, digest) {
    const bytes = data.get(digest);
    return bytes === undefined ? null : { digest, bytes: bytes.length, mediaType: "image/png", durationSeconds: null };
   },
   async readRange(_address, digest, range) {
    const bytes = data.get(digest);
    if (bytes === undefined) return null;
    counts.set(digest, (counts.get(digest) ?? 0) + 1);
    const result = Buffer.from(bytes.subarray(range.start, range.end + 1));
    if (digest === damaged && result.length > 0) result[0] = result[0]! ^ 1;
    return result;
   },
   async put() { throw new Error("unexpected media write"); },
   artifactStore() { throw new Error("unexpected media write"); },
  };
  const rt = { db, clock, media: { store } } as unknown as StudioRuntime;
  const ledger = await buildStudioSourceLedger(rt, seeded.address);
  expect(ledger.files).toHaveLength(seeded.mediaIds.length);
  expect(ledger.files.find((file) => file.digest === damaged)?.matched).toBe(false);
  expect(ledger.files.filter((file) => file.digest !== damaged).every((file) => file.matched)).toBe(true);
  expect([...counts.values()].every((count) => count === 1)).toBe(true);
  const path = `${hostedProductionPath(seeded.address.accountId, seeded.address.productionId)}/sourceLedger/current`;
  expect(await db.get(path)).toEqual(ledger);
 });
});
