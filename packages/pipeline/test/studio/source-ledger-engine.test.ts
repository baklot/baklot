import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { hostedProductionPath } from "../../src/hosted/production-state.ts";
import { canonicalStateJson } from "../../src/hosted/state-values.ts";
import { readStudioArtifact } from "../../src/hosted/studio/artifact-store.ts";
import { readStudioBoardIndex } from "../../src/hosted/studio/board-index-record.ts";
import type { StudioRuntime } from "../../src/hosted/studio/contract.ts";
import type { StudioMediaStore } from "../../src/hosted/studio/media-ports.ts";
import { buildStudioSourceLedger } from "../../src/hosted/studio/reels.ts";
import { f3MediaDigest, seedF3 } from "./fixtures/produce-production.ts";

async function world(options: { readonly damaged?: string; readonly unavailable?: string; readonly reason?: "not_granted" | "object_missing" | "unreadable"; readonly noIntegrity?: boolean } = {}) {
  const db = new MemoryStateDatabase();
  const clock = () => Date.UTC(2026, 10, 19);
  const seeded = await seedF3(db, { clock });
  const data = new Map(seeded.mediaIds.filter((id) => id !== "board").map((id) => [f3MediaDigest(id), Buffer.from(JSON.stringify({ f3Media: id }))] as const));
  const board = await readStudioArtifact(db, { ...seeded.address, artifactId: "board" });
  if (board === null) throw new Error("fixture board is missing");
  const index = await readStudioBoardIndex(db, seeded.address, board.pointer.revision, board.pointer.digest);
  if (index === null) throw new Error("fixture board index is missing");
  data.set(board.pointer.digest, Buffer.from(canonicalStateJson(index)));
  const counts = new Map<string, number>();
  const store: StudioMediaStore = {
    async stat() { throw new Error("ledger must use the integrity result"); },
    async readRange() { throw new Error("ledger must not read raw media"); },
    async put() { throw new Error("unexpected media write"); },
    async putLayer() { throw new Error("unexpected media write"); },
    async statLayer() { throw new Error("unexpected media read"); },
    async readRangeLayer() { throw new Error("unexpected media read"); },
    artifactStore() { throw new Error("unexpected media write"); },
    ...(options.noIntegrity ? {} : {
      async checkIntegrity(_address: { readonly accountId: string; readonly productionId: string }, digest: string) {
        counts.set(digest, (counts.get(digest) ?? 0) + 1);
        const bytes = data.get(digest);
        if (!bytes || digest === options.unavailable) return { kind: "unavailable" as const, reason: options.reason ?? "unreadable" };
        const observed = Buffer.from(bytes);
        if (digest === options.damaged) observed[0] = observed[0]! ^ 1;
        const actual = `sha256:${createHash("sha256").update(observed).digest("hex")}`;
        return { kind: actual === digest ? "matched" as const : "mismatch" as const, bytes: observed.length, mediaType: "image/png" };
      },
    }),
  };
  const rt = { db, clock, media: { store } } as unknown as StudioRuntime;
  const path = `${hostedProductionPath(seeded.address.accountId, seeded.address.productionId)}/sourceLedger/current`;
  return { db, seeded, data, counts, rt, path };
}

describe("source ledger media verification", () => {
  test("checks each distinct file once, records a digest mismatch and persists it", async () => {
    const damaged = f3MediaDigest("board-study/SH02");
    const w = await world({ damaged });
    const ledger = await buildStudioSourceLedger(w.rt, w.seeded.address, null);
    expect(ledger.files).toHaveLength(w.seeded.mediaIds.length);
    expect(ledger.files.find((file) => file.digest === damaged)?.matched).toBe(false);
    expect(ledger.files.filter((file) => file.digest !== damaged).every((file) => file.matched)).toBe(true);
    expect(w.counts.size).toBe(w.data.size);
    expect([...w.counts.values()].every((count) => count === 1)).toBe(true);
    expect(await w.db.get(w.path)).toEqual(ledger);
  });

  test("refuses unavailable media without writing a ledger", async () => {
    for (const reason of ["not_granted", "object_missing", "unreadable"] as const) {
      const w = await world({ unavailable: f3MediaDigest("board-study/SH02"), reason });
      await expect(buildStudioSourceLedger(w.rt, w.seeded.address, null)).rejects.toThrow(`source ledger media is unavailable: board-study/SH02 (${reason})`);
      expect(await w.db.get(w.path)).toBeNull();
    }
  });

  test("refuses a media port without an integrity method", async () => {
    const w = await world({ noIntegrity: true });
    await expect(buildStudioSourceLedger(w.rt, w.seeded.address, null)).rejects.toThrow("the media store cannot check file integrity");
    expect(await w.db.get(w.path)).toBeNull();
  });
});
