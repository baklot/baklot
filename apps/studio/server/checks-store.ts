import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { IsolatedMediaClient, type IsolatedMediaClientOptions } from "../../../packages/bridge/src/isolated-media.ts";
import type { ArtifactDigest } from "../../../packages/core/src/domain.ts";
import type { GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { GcsArtifactStore, withArtifactScope, type ArtifactCacheOptions } from "../../../packages/core/src/gcs-store.ts";
import { isStudioCheckConfirmer } from "../../../packages/core/src/studio/check-confirmers.ts";
import { checkConfirmationSchema } from "../../../packages/core/src/studio/check-confirmation.ts";
import { mediaControlsSchema } from "../../../packages/core/src/studio/media-controls.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioCheckSources } from "../../../packages/pipeline/src/hosted/studio/control-sets.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioMeasurePort } from "../../../packages/pipeline/src/hosted/studio/instruments/media/port.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import type { StudioServerDeps } from "./deps.ts";
import { keysOf } from "./interpreter.ts";
import { studioMeasurePortOf } from "./measure-port.ts";
import { studioModelPortOf } from "./model-port.ts";
import { accountPath, type StudioAccountRecord } from "./identity.ts";

export const STUDIO_CHECKS_MAX_BYTES = 256 * 1024 * 1024;
export const STUDIO_CHECKS_ARTIFACT_PREFIX = "store-v2";
export const STUDIO_CHECKS_CANDIDATES = resolve(import.meta.dir, "../../../manifests/studio-controls/candidates");
export const STUDIO_CHECKS_RELEASED = resolve(import.meta.dir, "../../../manifests/studio-controls/media");
export const STUDIO_CHECKS_CONFIRMATIONS = resolve(import.meta.dir, "../../../manifests/studio-controls/confirmations");
export const STUDIO_CHECKS_CONFIRMERS = resolve(import.meta.dir, "../../../manifests/studio-controls/confirmers.json");
const FILE = /^([a-z][a-z0-9-]*)\.(document|image|photoreal|cel_animation|audio)\.json$/;
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/** The GCS key both the store and the CI fetcher use for this content digest. */
export function studioChecksObjectKey(digest: string): string {
 if (!DIGEST.test(digest)) throw new Error("invalid checks digest");
 const hex = digest.slice(7);
 return `${STUDIO_CHECKS_ARTIFACT_PREFIX}/sha256/${hex.slice(0, 2)}/${hex}`;
}

type NamedFile = { readonly sha256: string; readonly mediaType: string; readonly bytes: number };
type FileRecord = NamedFile & { readonly format: "studio-check-file-v1" };
export class StudioChecksFileRefused extends Error {
 constructor(readonly code: "not_named" | "digest_mismatch" | "too_large") { super(code); this.name = "StudioChecksFileRefused"; }
}

/** Read the candidates from the image, never facts supplied by a browser. */
export async function studioChecksFilesNamed(candidatesDir: string): Promise<ReadonlyMap<string, NamedFile>> {
 let names: string[];
 try { names = await readdir(candidatesDir); }
 catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map(); throw error; }
 const files = new Map<string, NamedFile>();
 for (const name of names.sort()) {
  const match = FILE.exec(name);
  if (!match) continue;
  const parsed = mediaControlsSchema.parse(JSON.parse(await readFile(join(candidatesDir, name), "utf8")));
  if (parsed.instrument !== match[1] || parsed.medium !== match[2]) throw new Error("checks candidate name does not match its contents");
  for (const control of parsed.controls) for (const file of control.subject.media) {
   const previous = files.get(file.sha256);
   if (previous && (previous.bytes !== file.bytes || previous.mediaType !== file.mediaType)) throw new Error("checks candidates disagree about a file");
   files.set(file.sha256, { sha256: file.sha256, bytes: file.bytes, mediaType: file.mediaType });
  }
 }
 return files;
}

export interface StudioChecksStoreOptions {
 readonly db: StateDatabase;
 readonly bucket: string;
 readonly driver: GcsStorageDriver;
 readonly cacheDir: string;
 readonly cache?: ArtifactCacheOptions;
 readonly candidatesDir?: string;
 readonly releasedDir?: string;
 readonly confirmationsDir?: string;
 readonly confirmers?: unknown;
}

export interface StudioChecksStore {
 readonly sources: StudioCheckSources;
 readonly artifact: GcsArtifactStore;
 readonly media: Pick<StudioMediaStore, "stat" | "readRange">;
 readonly candidatesDir: string;
 file(digest: string): Promise<Uint8Array | null>;
 put(digest: string, bytes: Uint8Array): Promise<void>;
 dispose(): Promise<void>;
}

export interface StudioChecksRuntime {
 readonly store: StudioChecksStore;
 readonly measure: StudioMeasurePort;
 readonly releaseOverride?: StudioGateRelease;
}

export function createStudioChecksRuntime(
 deps: StudioServerDeps,
 options: StudioChecksStoreOptions & { readonly inspection: IsolatedMediaClientOptions; readonly releaseOverride?: StudioGateRelease },
): StudioChecksRuntime {
 const store = createStudioChecksStore(options);
 const worker = new IsolatedMediaClient(store.artifact, options.inspection);
 return {
  store,
  measure: studioMeasurePortOf({ db: deps.db, media: store.media, worker, model: { port: studioModelPortOf(deps.vendorFetch), keys: keysOf(deps) }, offers: () => deps.catalog ?? [], clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS }),
  ...(options.releaseOverride === undefined ? {} : { releaseOverride: options.releaseOverride }),
 };
}

export function createStudioChecksStore(options: StudioChecksStoreOptions): StudioChecksStore {
 const candidatesDir = options.candidatesDir ?? STUDIO_CHECKS_CANDIDATES;
 const releasedDir = options.releasedDir ?? (options.candidatesDir === undefined ? STUDIO_CHECKS_RELEASED : join(candidatesDir, "__no_released__"));
 const confirmationsDir = options.confirmationsDir ?? (options.candidatesDir === undefined ? STUDIO_CHECKS_CONFIRMATIONS : join(candidatesDir, "__no_confirmations__"));
 const artifact = new GcsArtifactStore({ bucket: options.bucket, storageDriver: options.driver, localCacheDir: options.cacheDir, prefix: STUDIO_CHECKS_ARTIFACT_PREFIX, immutableWrites: true, ...(options.cache === undefined ? {} : { cache: options.cache }) });
 const confirmers = async (): Promise<unknown> => {
  if (options.confirmers !== undefined) return options.confirmers;
  try { return JSON.parse(await readFile(STUDIO_CHECKS_CONFIRMERS, "utf8")); }
  catch (error) { if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return null; throw error; }
 };
 const promoted = async (instrument: string, medium: string): Promise<Uint8Array | null> => {
  try {
   const name = `${instrument}.${medium}.json`;
   const [bytes, confirmationText] = await Promise.all([readFile(join(releasedDir, name)), readFile(join(confirmationsDir, name), "utf8")]);
   const manifest = mediaControlsSchema.safeParse(JSON.parse(bytes.toString("utf8")));
   const confirmation = checkConfirmationSchema.safeParse(JSON.parse(confirmationText));
   if (!manifest.success || !confirmation.success || manifest.data.instrument !== instrument || manifest.data.medium !== medium || confirmation.data.instrument !== instrument || confirmation.data.medium !== medium || confirmation.data.manifestDigest !== `sha256:${createHash("sha256").update(bytes).digest("hex")}`) return null;
   const value = confirmation.data;
   if (studioDigest({ schema: "studio-check-confirmation-v1", instrument, medium, manifestDigest: value.manifestDigest, runId: value.runId, runDigest: value.runDigest, checks: value.checks, judge: value.judge }) !== value.recordDigest) return null;
   return bytes;
  } catch (error) {
   if (error instanceof SyntaxError || (error instanceof Error && "code" in error && error.code === "ENOENT")) return null;
   throw error;
  }
 };
 const releasedFilesNamed = async (): Promise<ReadonlyMap<string, NamedFile>> => {
  let names: string[];
  try { names = await readdir(releasedDir); }
  catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return new Map(); throw error; }
  const files = new Map<string, NamedFile>();
  for (const name of names) {
   const match = FILE.exec(name);
   if (!match || !match[1] || !match[2]) continue;
   const bytes = await promoted(match[1], match[2]);
   if (bytes === null) continue;
   const manifest = mediaControlsSchema.parse(JSON.parse(Buffer.from(bytes).toString("utf8")));
   for (const control of manifest.controls) for (const item of control.subject.media) {
    const previous = files.get(item.sha256);
    if (previous && (previous.bytes !== item.bytes || previous.mediaType !== item.mediaType)) throw new Error("released checks disagree about a file");
    files.set(item.sha256, { sha256: item.sha256, bytes: item.bytes, mediaType: item.mediaType });
   }
  }
  return files;
 };
 const record = async (digest: string): Promise<FileRecord | null> => DIGEST.test(digest) ? options.db.get<FileRecord>(`studioCheckFiles/${digest.slice(7)}`) : null;
 const file = async (digest: string): Promise<Uint8Array | null> => {
  const stored = await record(digest);
  if (stored === null || stored.format !== "studio-check-file-v1" || stored.sha256 !== digest || stored.bytes > STUDIO_CHECKS_MAX_BYTES) return null;
  return withArtifactScope({ untilMs: Date.now() + 300_000 }, async () => {
   const item = await artifact.get(digest as ArtifactDigest);
   if (item === null || item.bytes !== stored.bytes || item.mediaType !== stored.mediaType) return null;
   const bytes = await readFile(item.path);
   return bytes.length === stored.bytes && `sha256:${createHash("sha256").update(bytes).digest("hex")}` === digest ? bytes : null;
  });
 };
 const sources: StudioCheckSources = {
  async candidate(instrument, medium) {
   if (!/^[a-z][a-z0-9-]*$/.test(instrument) || !["document", "image", "photoreal", "cel_animation", "audio"].includes(medium)) return null;
   try { return await readFile(join(candidatesDir, `${instrument}.${medium}.json`)); }
   catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return promoted(instrument, medium); throw error; }
  },
  file,
  async allowed(actor, tx) {
   const account = await tx.get<StudioAccountRecord>(accountPath(actor.accountId));
   return account?.format === "studio-account-v1" && isStudioCheckConfirmer(await confirmers(), account.email);
  },
 };
 const media: Pick<StudioMediaStore, "stat" | "readRange"> = {
  async stat(address, digest) {
   if (address.productionId !== "studio-checks" || !await options.db.transaction(tx => sources.allowed({ kind: "person", accountId: address.accountId }, tx))) return null;
   const named = (await studioChecksFilesNamed(candidatesDir)).get(digest) ?? (await releasedFilesNamed()).get(digest);
   const stored = await record(digest);
   if (!named || !stored || stored.format !== "studio-check-file-v1" || stored.sha256 !== digest || stored.bytes !== named.bytes || stored.mediaType !== named.mediaType) return null;
   return { digest, bytes: stored.bytes, mediaType: stored.mediaType, durationSeconds: null };
  },
  async readRange(address, digest, range, signal) {
   if (signal?.aborted || await media.stat(address, digest) === null) return null;
   const bytes = await file(digest);
   if (signal?.aborted || bytes === null || !Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end < range.start || range.end >= bytes.length) return null;
   return bytes.subarray(range.start, range.end + 1);
  },
 };
 return {
  sources, artifact, media, file, candidatesDir,
  async put(digest: string, bytes: Uint8Array): Promise<void> {
   const named = (await studioChecksFilesNamed(candidatesDir)).get(digest);
   if (!named) throw new StudioChecksFileRefused("not_named");
   if (named.bytes > STUDIO_CHECKS_MAX_BYTES || bytes.byteLength > STUDIO_CHECKS_MAX_BYTES) throw new StudioChecksFileRefused("too_large");
   if (`sha256:${createHash("sha256").update(bytes).digest("hex")}` !== digest || bytes.byteLength !== named.bytes) throw new StudioChecksFileRefused("digest_mismatch");
   await withArtifactScope({ untilMs: Date.now() + 300_000 }, async () => { await artifact.put(bytes, named.mediaType); });
   const current = (await studioChecksFilesNamed(candidatesDir)).get(digest);
   if (!current || current.bytes !== named.bytes || current.mediaType !== named.mediaType) throw new StudioChecksFileRefused("not_named");
   await options.db.transaction(async tx => {
    const path = `studioCheckFiles/${digest.slice(7)}`;
    const existing = await tx.get<FileRecord>(path);
    if (existing === null) tx.create(path, { format: "studio-check-file-v1", ...named } satisfies FileRecord);
    else if (existing.format !== "studio-check-file-v1" || existing.sha256 !== digest || existing.bytes !== named.bytes || existing.mediaType !== named.mediaType) throw new Error("checks file record conflicts with its candidate");
   });
  },
  dispose: () => artifact.dispose(),
 };
}

