import { describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { GcsArtifactStore } from "../../core/src/gcs-store.ts";
import { MemoryGcsStorageDriver } from "../../core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../src/hosted/memory-state.ts";
import { createOwnedArtifactStore, hostedArtifactPath, hostedArtifactSourceGrantPath, readOwnedArtifact } from "../src/hosted/artifact-registry-v2.ts";

describe("hosted artifact ownership", () => {
 it("publishes only verified bytes, isolates accounts and refuses forged references", async () => {
  const dir = await mkdtemp(join(tmpdir(), "artifact-registry-"));
  try {
   const state = new MemoryStateDatabase();
   const driver = new MemoryGcsStorageDriver();
   const cas = new GcsArtifactStore({ bucket: "test", storageDriver: driver, localCacheDir: dir });
   let reads = 0;
   const tracked = { put: cas.put.bind(cas), verify: cas.verify.bind(cas), async get(digest: Parameters<typeof cas.get>[0]) { reads++; return cas.get(digest); } };
   const source = { productionId: "production", unitId: "shot-1", operation: "generation" };
   const alice = createOwnedArtifactStore({ accountId: "alice@example.com", source, state, store: tracked });
   const bob = createOwnedArtifactStore({ accountId: "bob@example.com", source, state, store: tracked });
   const item = await alice.put(Buffer.from("media"), "video/mp4");
   expect(await bob.get(item.digest)).toBeNull();
   expect(reads).toBe(0);
   expect((await alice.get(item.digest))?.digest).toBe(item.digest);
   expect((await readOwnedArtifact(state, "alice@example.com", item.digest))?.digest).toBe(item.digest);
   expect(await state.get(hostedArtifactSourceGrantPath("alice@example.com", item.digest, source))).toMatchObject({ ...source, digest: item.digest });
   const otherProduction = createOwnedArtifactStore({ accountId: "alice@example.com", source: { ...source, productionId: "other" }, state, store: tracked });
   expect(await otherProduction.get(item.digest)).toBeNull();
   const forgedPath = hostedArtifactPath("bob@example.com", item.digest);
   await state.transaction(async tx => { tx.create(forgedPath, { digest: `sha256:${"f".repeat(64)}`, mediaType: "video/mp4", bytes: 5, sources: [source], verifiedAtMs: 1 }); });
   expect(await bob.get(item.digest)).toBeNull();
   expect(reads).toBe(1);
   const failing = createOwnedArtifactStore({ accountId: "eve@example.com", source, state, store: { ...tracked, async verify() { return false; } } });
   await expect(failing.put(Buffer.from("not published"), "video/mp4")).rejects.toThrow();
   const missing = await cas.put(Buffer.from("not published"), "video/mp4");
   expect(await readOwnedArtifact(state, "eve@example.com", missing.digest)).toBeNull();
  } finally { await rm(dir, { recursive: true, force: true }); }
 });
});
