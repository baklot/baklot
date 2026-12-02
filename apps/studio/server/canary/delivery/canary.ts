import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IsolatedMediaClient, isolatedStudioMediaProbe, type IsolatedMediaClientOptions } from "../../../../../packages/bridge/src/isolated-media.ts";
import { MemoryGcsStorageDriver } from "../../../../../packages/core/src/gcs-driver.ts";
import { destroyPrivateArtifactCacheRoot, GcsArtifactStore, withArtifactScope } from "../../../../../packages/core/src/gcs-store.ts";
import { validateStudioGateRelease, type StudioGateRelease } from "../../../../../packages/core/src/studio/gate-release.ts";
import { readStudioArtifact } from "../../../../../packages/pipeline/src/hosted/studio/artifact-store.ts";
import { MemoryStateDatabase } from "../../../../../packages/pipeline/src/hosted/memory-state.ts";
import type { StateDatabase } from "../../../../../packages/pipeline/src/hosted/production-state.ts";
import { buildStudioAuditExport } from "../../../../../packages/pipeline/src/hosted/studio/delivery/archive.ts";
import { checkStudioAuditExportMedia } from "../../../../../packages/pipeline/src/hosted/studio/delivery/archive-check.ts";
import { studioStoredBytesOf } from "../../../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import { advanceStudioDeliveryWork, runStudioDeliveryWork } from "../../../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "../../clock.ts";
import { studioDeliveryJobRuntimeOf } from "../../delivery-runtime.ts";

/**
 * The deployed delivery job's canary: a picture master and a sound master made from committed seeds (see
 * `delivery-canary-seeds.ts`, which regenerates them), through the job's own runtime, with the live inspection worker.
 * It writes to a memory database and a memory bucket only, and each master must match its own specification. It then builds the audit export of
 * that production, in memory, and checks every file the export names against the bucket: the export engine runs on the deployed image with no
 * network and no new write site.
 */

const BUCKET = "studio-canary-media";
const MEDIUMS = ["picture", "sound"] as const;
type Medium = (typeof MEDIUMS)[number];

interface CanaryObject { readonly key: string; readonly name: string; readonly sha256: string; readonly contentType: string | null; readonly metadata: Record<string, string> | null }
interface CanarySeed {
  readonly address: { readonly accountId: string; readonly productionId: string };
  readonly release: unknown;
  readonly documents: readonly (readonly [string, unknown])[];
  readonly objects: readonly CanaryObject[];
}

function fail(message: string): never { throw new Error(`delivery canary: ${message}`); }
function record(value: unknown, what: string): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) fail(`${what} is not an object`);
  return value as Record<string, unknown>;
}
function text(value: unknown, what: string): string {
  if (typeof value !== "string" || value.length === 0) fail(`${what} is not a non-empty string`);
  return value;
}

/** The seed is read by hand: this module imports nothing outside the deployed image's own dependencies. */
function readSeed(value: unknown): CanarySeed {
  const root = record(value, "the seed");
  const address = record(root.address, "address");
  if (!Array.isArray(root.documents) || !Array.isArray(root.objects)) fail("the seed has no documents or objects");
  const objects = root.objects.map((item, index): CanaryObject => {
    const object = record(item, `object ${index}`);
    const name = object.name;
    if (typeof name !== "string" || !/^[a-f0-9]{64}(\.meta\.json)?$/.test(name)) fail(`object ${index} is not a store object`);
    const sha256 = text(object.sha256, `object ${index} sha256`);
    if (!/^[a-f0-9]{64}$/.test(sha256)) fail(`object ${index} sha256 is malformed`);
    return { key: text(object.key, `object ${index} key`), name, sha256, contentType: typeof object.contentType === "string" ? object.contentType : null,
      metadata: object.metadata === null || object.metadata === undefined ? null : record(object.metadata, `object ${index} metadata`) as Record<string, string> };
  });
  const documents = root.documents.map((entry, index) => {
    if (!Array.isArray(entry) || entry.length !== 2 || typeof entry[0] !== "string") fail(`document ${index} is malformed`);
    return [entry[0], entry[1]] as const;
  });
  return { address: { accountId: text(address.accountId, "address.accountId"), productionId: text(address.productionId, "address.productionId") }, release: root.release, documents, objects };
}

/** A master is measured against its specification: the container, codecs, raster, rate, loudness and each sidecar it names. */
export function assertMasterMatches(medium: Medium, spec: Record<string, unknown>, facts: Record<string, unknown>, files: readonly { readonly kind: string }[]): void {
  const loudness = record(spec.loudness, "loudness");
  const lufs = Number(facts.integratedLufs), range = Number(facts.loudnessRangeLu), peak = Number(facts.truePeakDbfs);
  if (Math.abs(lufs - Number(loudness.targetLufs)) > Number(loudness.toleranceLu)) fail(`${medium} loudness ${lufs} is outside the specification`);
  if (loudness.maxLoudnessRangeLu !== null && range > Number(loudness.maxLoudnessRangeLu)) fail(`${medium} loudness range ${range} exceeds the specification`);
  if (peak > Number(loudness.maxTruePeakDbfs)) fail(`${medium} true peak ${peak} exceeds the specification`);
  if (facts.container !== spec.container) fail(`${medium} container ${String(facts.container)} differs from ${String(spec.container)}`);
  if (medium === "picture") {
    const raster = record(spec.raster, "raster"), audio = record(spec.audio, "audio");
    if (facts.videoCodec !== spec.codec || facts.width !== raster.width || facts.height !== raster.height || facts.fps !== spec.fps) fail("the picture master differs from its specification");
    if (facts.audioCodec !== audio.codec || facts.sampleRate !== audio.sampleRate || facts.channels !== audio.channels) fail("the picture master audio differs from its specification");
    if (spec.captionFormat === "webvtt" && !files.some((file) => file.kind === "captions")) fail("the picture master has no captions file");
  } else {
    if (facts.audioCodec !== spec.codec || facts.sampleRate !== spec.sampleRate || facts.channels !== spec.channels) fail("the sound master differs from its specification");
    if (spec.transcript !== "none" && !files.some((file) => file.kind === "transcript")) fail("the sound master has no transcript");
    if (spec.chapters !== "none" && !files.some((file) => file.kind === "chapters")) fail("the sound master has no chapters");
  }
}

/**
 * The production's audit export is built from what the masters job left, in memory, and its files are checked against the bucket. No file may differ from its
 * digest, and every file the job just made is named by the export and found. The seed carries the records of earlier stages without all of their files, so a
 * file the seed never held is missing, and that is not what is checked here.
 */
async function exportFixture(medium: Medium, db: StateDatabase, driver: MemoryGcsStorageDriver, address: CanarySeed["address"], release: StudioGateRelease, made: readonly string[]): Promise<void> {
  const built = await buildStudioAuditExport(db, address, { release });
  const check = await checkStudioAuditExportMedia(studioStoredBytesOf(driver, BUCKET), built.value);
  if (check.mismatched.length > 0) fail(`the ${medium} export names ${check.mismatched.length} files that do not match their digest`);
  const named = new Set(built.value.media.map((item) => item.digest));
  const lost = made.filter((digest) => !named.has(digest) || check.missing.includes(digest));
  if (made.length === 0 || lost.length > 0) fail(`the ${medium} export does not name and find the ${lost.length} of ${made.length} files the job made`);
}

/** The masters job runs from the committed seed with the live worker, and the master matches its specification. */
async function masterFixture(medium: Medium, inspection: IsolatedMediaClientOptions, exported: () => void): Promise<void> {
  const directory = new URL(`./${medium}/`, import.meta.url);
  const seed = readSeed(JSON.parse(await readFile(new URL("seed.json", directory), "utf8")));
  const release = validateStudioGateRelease(seed.release);
  if (!release.valid) fail(`the ${medium} seed has an invalid release`);
  const db: StateDatabase = new MemoryStateDatabase();
  await db.transaction(async (tx) => { for (const [path, value] of seed.documents) tx.set(path, value as never); });
  const driver = new MemoryGcsStorageDriver();
  const programs = seed.objects.filter((object) => !object.name.endsWith(".meta.json"));
  for (const object of programs) {
    const bytes = await readFile(new URL(object.name, directory));
    if (createHash("sha256").update(bytes).digest("hex") !== object.sha256) fail(`the ${medium} program digest changed`);
    await driver.upload(BUCKET, object.key, bytes, { ...(object.contentType === null ? {} : { contentType: object.contentType }), ...(object.metadata === null ? {} : { metadata: object.metadata }) });
  }
  // The store reads an object only with its marker, and the marker records the object's upload time, so each marker is written at upload.
  for (const marker of seed.objects.filter((object) => object.name.endsWith(".meta.json"))) {
    const uploaded = await driver.stat(BUCKET, marker.key.slice(0, -".meta.json".length));
    if (uploaded === null || uploaded.updated === undefined) fail(`the ${medium} program has no upload time`);
    const sealed = record(JSON.parse(await readFile(new URL(marker.name, directory), "utf8")), "marker");
    await driver.upload(BUCKET, marker.key, JSON.stringify({ ...sealed, createdAt: uploaded.updated }), { contentType: "application/json" });
  }
  const cacheDir = join(tmpdir(), `studio-delivery-canary-${randomUUID()}`);
  const source = new GcsArtifactStore({ bucket: BUCKET, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, privateCacheRoot: true });
  const client = new IsolatedMediaClient(source, inspection);
  const clock = { now: () => Date.now() };
  const store = createStudioMediaStore({ db, bucket: BUCKET, driver, cacheDir, privateCacheRoot: true, probe: isolatedStudioMediaProbe(client), clock: clock.now, maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
  const tracked: Promise<unknown>[] = [];
  try {
    const runtime = studioDeliveryJobRuntimeOf({ db, clock, store, client, release: release.value, track: (run) => tracked.push(run) });
    await withArtifactScope({ untilMs: Date.now() + 3600_000 }, async () => {
      const ids = await advanceStudioDeliveryWork(runtime, seed.address, { kind: "state", cause: "delivery-canary" });
      if (ids.length !== 1) fail(`the ${medium} seed did not queue one masters job`);
      const work = await runStudioDeliveryWork(runtime, seed.address, ids[0]!, { runner: `canary-${randomUUID()}` });
      if (work.state !== "finished" || work.outputs?.kind !== "masters" || work.outputs.masters.length !== 1) fail(`the ${medium} masters job ended ${work.state} with ${work.outputs?.kind ?? "no"} outputs: ${JSON.stringify(work.failure ?? null)}`);
      const output = work.outputs.masters[0]!;
      const spec = await readStudioArtifact(db, { ...seed.address, artifactId: `master-spec/${output.deliverableId}` });
      if (!spec) fail(`the ${medium} seed has no specification for ${output.deliverableId}`);
      assertMasterMatches(medium, record(spec.content, "specification"), record(output.facts, "facts"), output.files);
      await Promise.all(tracked);
      try {
        await exportFixture(medium, db, driver, seed.address, release.value, [output.master.digest, ...output.files.map((file) => file.digest)]);
        exported();
      } catch (error) { console.error(JSON.stringify({ event: "studio_delivery_canary_failure", medium, stage: "export", message: error instanceof Error ? error.message : String(error) })); }
    });
  } finally {
    await store.dispose?.();
    await source.dispose();
    await destroyPrivateArtifactCacheRoot(cacheDir);
  }
}

/** The composition's deployed form: picture and sound masters from the live inspection worker, one JSON line, 0 or 1. */
export async function runDeliveryCanary(inspectionUrl: string, options: IsolatedMediaClientOptions = {}): Promise<0 | 1> {
  const inspection = options.localRunner === undefined ? { ...options, decoderServiceUrl: inspectionUrl } : options;
  const results: Record<Medium, "pass" | "fail"> = { picture: "fail", sound: "fail" };
  const exportResults: Record<Medium, "pass" | "fail"> = { picture: "fail", sound: "fail" };
  for (const medium of MEDIUMS) {
    try { await masterFixture(medium, inspection, () => { exportResults[medium] = "pass"; }); results[medium] = "pass"; }
    catch (error) { console.error(JSON.stringify({ event: "studio_delivery_canary_failure", medium, message: error instanceof Error ? error.message : String(error) })); }
  }
  const exported = exportResults.picture === "pass" && exportResults.sound === "pass" ? "pass" : "fail";
  console.log(JSON.stringify({ event: "studio_delivery_canary", picture: results.picture, sound: results.sound, export: exported }));
  return results.picture === "pass" && results.sound === "pass" && exported === "pass" ? 0 : 1;
}
