import { tmpdir } from "node:os";
import { join } from "node:path";
import { Firestore } from "@google-cloud/firestore";
import { IsolatedMediaClient, isolatedStudioMediaProbe, type IsolatedMediaClientOptions } from "../../../packages/bridge/src/isolated-media.ts";
import { CloudGcsStorageDriver, type GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { destroyPrivateArtifactCacheRoot, GcsArtifactStore, withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import type { DeliveryWork } from "../../../packages/core/src/studio/delivery-work.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { studioStoredBytesOf } from "../../../packages/pipeline/src/hosted/studio/delivery/stored-bytes.ts";
import { runStudioDeliveryWork } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import { withStudioLiveFeed } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import type { StudioClock } from "./deps.ts";
import { studioDeliveryJobRuntimeOf } from "./delivery-runtime.ts";
import { readStudioMediaJobEnvironment } from "./media-job.ts";
import { runDeliveryCanary } from "./canary/delivery/canary.ts";

export { studioDeliveryJobRuntimeOf } from "./delivery-runtime.ts";

const DELIVERY_JOB_TIMEOUT_MS = 3600_000;

export interface StudioDeliveryJobArguments { readonly address: StudioAddress; readonly workId: string }

/** Validate the whole argument list before opening any platform client. */
export function readStudioDeliveryJobArguments(args: readonly string[]): StudioDeliveryJobArguments | "check" | "canary" {
  if (args.length === 1 && args[0] === "--check") return "check";
  if (args.length === 1 && args[0] === "--canary") return "canary";
  if (args.length !== 6 || args[0] !== "--account" || args[2] !== "--production" || args[4] !== "--work") throw new Error("Expected --account, --production and --work");
  const accountId = args[1]!, productionId = args[3]!, workId = args[5]!;
  if (!accountId || Buffer.byteLength(accountId, "utf8") > 500 || !productionId || Buffer.byteLength(productionId, "utf8") > 500 || !/^dw_[a-f0-9]{64}$/.test(workId)) throw new Error("Invalid delivery job arguments");
  return { address: { accountId, productionId }, workId };
}

export interface DeliveryJobInjection {
  openDatabase(project: string, database: string): StateDatabase;
  readonly storage: { readonly driver: GcsStorageDriver; readonly cacheDir: string; readonly privateCacheRoot?: true };
  readonly inspection: IsolatedMediaClientOptions;
  readonly clock?: StudioClock;
  /** Test-only fixtures may replace the release or the work implementation, not the job's ports. */
  readonly release?: StudioGateRelease;
  readonly execute?: Parameters<typeof runStudioDeliveryWork>[3]["execute"];
  readonly putFault?: (input: { readonly mediaType: string }) => Error | null;
  readonly onRecord?: (record: DeliveryWork) => void;
  close?(): Promise<void>;
}

/** Validate without opening a store, accessing a secret, or starting work. */
export function checkStudioDeliveryComposition(env: Readonly<Record<string, string | undefined>>, print: (line: string) => void = console.log): 0 | 1 {
  let media = false;
  let error: string | undefined;
  try { readStudioMediaJobEnvironment(env); media = true; }
  catch (caught) { error = caught instanceof Error ? caught.message : "the environment is invalid"; }
  print(JSON.stringify({ event: "studio_job_composition", process: "studio-delivery", ports: { media }, ...(error === undefined ? {} : { error }) }));
  return media ? 0 : 1;
}

/** The same entry runs in Cloud Run and in the local stack. */
export async function runStudioDeliveryJob(env: Readonly<Record<string, string | undefined>>, args: readonly string[], injected: DeliveryJobInjection): Promise<0 | 1> {
  const parsed = readStudioDeliveryJobArguments(args);
  if (parsed === "check") return checkStudioDeliveryComposition(env);
  const settings = readStudioMediaJobEnvironment(env);
  if (parsed === "canary") return runDeliveryCanary(settings.inspectionUrl, injected.inspection);
  loadStudioStageRegistry();
  const clock = injected.clock ?? { now: () => Date.now() };
  const db = withStudioLiveFeed(injected.openDatabase(settings.project, settings.database), { clock: () => clock.now() });
  const { driver, cacheDir } = injected.storage;
  const privateRoot = injected.storage.privateCacheRoot === true;
  let source: GcsArtifactStore | undefined;
  let store: StudioMediaStore | undefined;
  const running: Promise<unknown>[] = [];
  try {
    source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, ...(privateRoot ? { privateCacheRoot: true } : {}) });
    const client = new IsolatedMediaClient(source, injected.inspection);
    store = createStudioMediaStore({ db, bucket: settings.bucket, driver, cacheDir, ...(privateRoot ? { privateCacheRoot: true } : {}), probe: isolatedStudioMediaProbe(client), clock: () => clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
    const owned = store;
    const mediaStore = injected.putFault === undefined ? owned : new Proxy(owned, { get(target, key) {
      if (key === "put") return (...args: Parameters<typeof target.put>) => {
        const fault = injected.putFault!({ mediaType: args[2] });
        if (fault !== null) throw fault;
        return target.put(...args);
      };
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    } });
    const rt = studioDeliveryJobRuntimeOf({ db, clock, store: mediaStore, client, track: (run) => running.push(run), ...(injected.release === undefined ? {} : { release: injected.release }) });
    const record = await withArtifactScope({ untilMs: Date.now() + DELIVERY_JOB_TIMEOUT_MS }, async () => {
      try {
        // The job reads stored bytes to check them (an audit export) and has no way to sign: `bytes` can stat and hash, nothing more.
        return await runStudioDeliveryWork(rt, parsed.address, parsed.workId, { runner: settings.runner, bytes: studioStoredBytesOf(driver, settings.bucket), ...(injected.execute === undefined ? {} : { execute: injected.execute }) });
      } finally {
        while (running.length > 0) await Promise.all(running.splice(0));
      }
    });
    injected.onRecord?.(record);
    return record.state === "failed" && record.runner === settings.runner ? 1 : 0;
  } finally {
    while (running.length > 0) await Promise.all(running.splice(0));
    await store?.dispose?.();
    await db.flushLive();
    if (privateRoot) {
      await source?.dispose();
      await destroyPrivateArtifactCacheRoot(cacheDir);
    }
    await injected.close?.();
  }
}

export async function main(env: Readonly<Record<string, string | undefined>> = process.env, args: readonly string[] = process.argv.slice(2)): Promise<0 | 1> {
  const parsed = readStudioDeliveryJobArguments(args);
  if (parsed === "check") return checkStudioDeliveryComposition(env);
  const settings = readStudioMediaJobEnvironment(env);
  let firestore: Firestore | undefined;
  return runStudioDeliveryJob(env, args, {
    openDatabase: (project, database) => {
      firestore = new Firestore({ projectId: project, databaseId: database });
      return new FirestoreStateDatabase(firestore);
    },
    storage: { driver: new CloudGcsStorageDriver(), cacheDir: join(tmpdir(), "baklot-studio-delivery") },
    inspection: { decoderServiceUrl: settings.inspectionUrl },
    close: async () => { await firestore?.terminate(); },
  });
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error("Studio delivery job failed", error);
    process.exitCode = 1;
  });
}
