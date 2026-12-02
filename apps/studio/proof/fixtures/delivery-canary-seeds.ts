import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import type { GcsObjectMetadata } from "../../../../packages/core/src/gcs-driver.ts";
import { MemoryStateDatabase } from "../../../../packages/pipeline/src/hosted/memory-state.ts";
import { CUT_UNIT } from "../../../../packages/pipeline/src/hosted/studio/contract.ts";
import { ADDRESS, runGate } from "../../../../packages/pipeline/test/studio/fixtures/produce-flow.ts";
import { startStudioLocalStack } from "../../server/local-stack.ts";
import { localStudioMediaStorage } from "../../server/media-runtime.ts";
import { testBundleDirectory } from "../../test/bundle.ts";
import { acceptDeliveryFixtureStage, seedDeliveryCut, writeDeliveryFixturePrograms, writeDeliveryFixtureSpecifications } from "./delivery-production.ts";

/**
 * Regenerates the committed seeds of the deployed delivery canary, `apps/studio/server/canary/delivery/<medium>/`.
 * Each medium is the lane's film world (`seedDeliveryCut`) at Master format accepted: the picture medium makes its
 * picture master, the sound medium its sound master against the podcast specification. Run it with
 * `bun apps/studio/proof/fixtures/delivery-canary-seeds.ts`; the canary itself never runs this file.
 */

export const CANARY_DIRECTORY = new URL("../../server/canary/delivery/", import.meta.url);
const PODCAST_SPECIFICATION = new URL("../../../../contracts/studio/documents/master-spec/valid-podcast-sound.json", import.meta.url);

export interface CanarySeed {
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly release: unknown;
  readonly documents: readonly (readonly [string, unknown])[];
  readonly objects: readonly { readonly key: string; readonly name: string; readonly sha256: string; readonly contentType: string | null; readonly metadata: Record<string, string> | null }[];
}

/** One medium's seed and the bytes of its program files, named as the seed refers to them. */
export async function buildCanarySeed(medium: "picture" | "sound"): Promise<{ readonly seed: CanarySeed; readonly files: Readonly<Record<string, Uint8Array>> }> {
  const db = new MemoryStateDatabase();
  const world = await seedDeliveryCut(db, medium === "picture" ? "picture" : "sound");
  const local = await startStudioLocalStack({ db, bundleDir: await testBundleDirectory(), clock: { now: () => Date.now() } });
  try {
    local.setRelease(world.release);
    for (const id of ["picture", "mix", "titles-captions"] as const) await acceptDeliveryFixtureStage(world, id);
    await writeDeliveryFixturePrograms(world, local);
    const soundtrack = medium === "sound" ? [{ id: "soundtrack", content: JSON.parse(await readFile(PODCAST_SPECIFICATION, "utf8")) }] : undefined;
    await writeDeliveryFixtureSpecifications(world, soundtrack);
    await runGate(db, world.release, CUT_UNIT, "assembly", "instrument");
    await runGate(db, world.release, CUT_UNIT, "assembly", "agent");
    await acceptDeliveryFixtureStage(world, "master-spec");

    const documents = [...(db as unknown as { documents: Map<string, unknown> }).documents.entries()];
    const { bucket, driver } = localStudioMediaStorage(local.deps.media!)!;
    const store = (driver as unknown as { store: Map<string, { bytes: Uint8Array; metadata: GcsObjectMetadata }> }).store;
    const objects: CanarySeed["objects"][number][] = [];
    const files: Record<string, Uint8Array> = {};
    for (const [path, entry] of store) {
      if (!path.startsWith(`${bucket}/`)) continue;
      const key = path.slice(bucket.length + 1);
      const name = key.slice(key.lastIndexOf("/") + 1);
      if (!/^[a-f0-9]{64}(\.meta\.json)?$/.test(name)) throw new Error(`the delivery canary has an unexpected object ${key}`);
      files[name] = entry.bytes;
      objects.push({ key, name, sha256: createHash("sha256").update(entry.bytes).digest("hex"), contentType: entry.metadata.contentType ?? null, metadata: entry.metadata.metadata ?? null });
    }
    return { seed: { address: ADDRESS, release: world.release, documents, objects }, files };
  } finally {
    await local.close();
  }
}

export async function writeCanarySeeds(): Promise<void> {
  for (const medium of ["picture", "sound"] as const) {
    const { seed, files } = await buildCanarySeed(medium);
    const directory = new URL(`${medium}/`, CANARY_DIRECTORY);
    await mkdir(directory, { recursive: true });
    await writeFile(new URL("seed.json", directory), JSON.stringify(seed));
    for (const [name, bytes] of Object.entries(files)) await writeFile(new URL(name, directory), bytes);
    console.log(JSON.stringify({ event: "delivery_canary_seed", medium, documents: seed.documents.length, objects: seed.objects.length }));
  }
}

if (import.meta.main) await writeCanarySeeds();
