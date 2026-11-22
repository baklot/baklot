import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryGcsStorageDriver } from "../../../core/src/gcs-driver.ts";
import { hostedArtifactLayerGrantPath, hostedArtifactLayerSourceGrantPath, hostedArtifactProductionGrantPath } from "../../src/hosted/artifact-grants.ts";
import { MemoryStateDatabase } from "../../src/hosted/memory-state.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../src/hosted/studio/media-store.ts";
import { placeStudioProduction, readStudioPlacement } from "../../src/hosted/studio/projects.ts";
import { seedStudioStarter } from "../../src/hosted/studio/starter.ts";

const ACCOUNT = "layer-media-owner";
const ADDRESS = { accountId: ACCOUNT, productionId: "layer-production" };
const OTHER = { accountId: ACCOUNT, productionId: "other-production" };
const PERSON = { kind: "person" as const, accountId: ACCOUNT };
const RANGE = { start: 1, end: 4 };

class HeldDriver extends MemoryGcsStorageDriver {
  hold = false;
  readonly entered = Promise.withResolvers<void>();
  readonly release = Promise.withResolvers<void>();
  override async downloadRange(bucket: string, path: string, range: { readonly start: number; readonly end: number }, generation: number, signal?: AbortSignal) {
    if (this.hold) {
      this.hold = false;
      this.entered.resolve();
      await this.release.promise;
    }
    return super.downloadRange(bucket, path, range, generation, signal);
  }
}

async function world() {
  const directory = await mkdtemp(join(tmpdir(), "studio-layer-media-"));
  const db = new MemoryStateDatabase();
  await seedStudioStarter(db, ADDRESS, PERSON);
  await placeStudioProduction(db, OTHER, PERSON, { client: { projectId: "own" }, part: null }, "film");
  const placement = await readStudioPlacement(db, ADDRESS);
  const project = placement?.chain.at(-1);
  if (project === undefined || project.projectId === "own") throw new Error("starter series missing");
  const layer = { kind: "project" as const, projectId: project.projectId };
  const driver = new HeldDriver();
  const store = createStudioMediaStore({ db, driver, bucket: "layer-media", cacheDir: directory, probe: async () => ({ durationSeconds: 1 }) });
  return { db, driver, store, layer, async close() { await store.dispose?.(); await rm(directory, { recursive: true, force: true }); } };
}

describe("project-layer media grants", () => {
  test("stores one verified object with a layer and request grant, without a production grant", async () => {
    const w = await world();
    try {
      const bytes = Buffer.from("shared reference pixels");
      const owner = { accountId: ACCOUNT, layer: w.layer, requestId: "request-one" };
      const media = await w.store.putLayer(owner, bytes, "image/png");
      expect(await w.store.putLayer(owner, bytes, "image/png")).toEqual(media);
      expect(await w.db.get(hostedArtifactLayerGrantPath(ACCOUNT, media.digest, w.layer))).toEqual({ digest: media.digest, layer: w.layer });
      expect(await w.db.get(hostedArtifactLayerSourceGrantPath(ACCOUNT, media.digest, w.layer, owner.requestId))).toEqual({ digest: media.digest, layer: w.layer, requestId: owner.requestId });
      expect(await w.db.get(hostedArtifactProductionGrantPath(ACCOUNT, media.digest, ADDRESS.productionId))).toBeNull();
      expect(await w.store.statLayer(ACCOUNT, w.layer, media.digest)).toEqual(media);
      expect(Buffer.from((await w.store.readRangeLayer(ACCOUNT, w.layer, media.digest, RANGE))!).toString()).toBe("hare");
      expect(await w.store.stat(ADDRESS, media.digest)).toEqual(media);
      expect(Buffer.from((await w.store.readRange(ADDRESS, media.digest, RANGE))!).toString()).toBe("hare");
      expect(await w.store.stat(OTHER, media.digest)).toBeNull();
      expect(await w.store.stat({ accountId: "another-account", productionId: ADDRESS.productionId }, media.digest)).toBeNull();
      expect(await w.store.statLayer(ACCOUNT, { kind: "project", projectId: "own" }, media.digest)).toBeNull();
      expect(await w.store.statLayer("another-account", w.layer, media.digest)).toBeNull();
      await w.db.transaction(async (tx) => tx.delete(hostedArtifactLayerGrantPath(ACCOUNT, media.digest, w.layer)));
      expect(await w.store.statLayer(ACCOUNT, w.layer, media.digest)).toBeNull();
      expect(await w.store.readRange(ADDRESS, media.digest, RANGE)).toBeNull();
    } finally { await w.close(); }
  });
  test("refuses a forged layer grant rather than repairing it or exposing the bytes", async () => {
    const w = await world();
    try {
      const owner = { accountId: ACCOUNT, layer: w.layer, requestId: "request-forged" };
      const media = await w.store.putLayer(owner, Buffer.from("private shared mark"), "image/png");
      const path = hostedArtifactLayerGrantPath(ACCOUNT, media.digest, w.layer);
      await w.db.transaction(async (tx) => tx.set(path, { digest: media.digest, layer: { kind: "project", projectId: "own" } }));
      expect(await w.store.statLayer(ACCOUNT, w.layer, media.digest)).toBeNull();
      expect(await w.store.stat(ADDRESS, media.digest)).toBeNull();
      await expect(w.store.putLayer(owner, Buffer.from("private shared mark"), "image/png")).rejects.toThrow("media layer grant conflict");
      expect(await w.db.get(path)).toEqual({ digest: media.digest, layer: { kind: "project", projectId: "own" } });
    } finally { await w.close(); }
  });


  test("rechecks a layer grant after a range download and rejects replaced object bytes", async () => {
    const w = await world();
    try {
      const media = await w.store.putLayer({ accountId: ACCOUNT, layer: w.layer, requestId: "request-two" }, Buffer.from("reference content"), "image/png");
      w.driver.hold = true;
      const pending = w.store.readRangeLayer(ACCOUNT, w.layer, media.digest, RANGE);
      await w.driver.entered.promise;
      await w.db.transaction(async (tx) => tx.delete(hostedArtifactLayerGrantPath(ACCOUNT, media.digest, w.layer)));
      w.driver.release.resolve();
      expect(await pending).toBeNull();
      await w.store.putLayer({ accountId: ACCOUNT, layer: w.layer, requestId: "request-three" }, Buffer.from("reference content"), "image/png");
      const hex = media.digest.slice(7);
      await w.driver.upload("layer-media", `${STUDIO_MEDIA_PREFIX}/sha256/${hex.slice(0, 2)}/${hex}`, Buffer.alloc(media.bytes, 1));
      expect(await w.store.readRangeLayer(ACCOUNT, w.layer, media.digest, RANGE)).toBeNull();
    } finally { w.driver.release.resolve(); await w.close(); }
  });
});
