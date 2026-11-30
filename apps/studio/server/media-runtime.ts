import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { spawn } from "node:child_process";
import { join } from "node:path";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../../../packages/bridge/src/isolated-media.ts";
import { localInspectionRunner, localStudioMediaProbe, type LocalInspectionRunnerOptions } from "../../../packages/bridge/src/local-inspection.ts";
import { CloudGcsStorageDriver, MemoryGcsStorageDriver, type GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { destroyPrivateArtifactCacheRoot, GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaRuntime, StudioMediaStore, StudioReviewOpened } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { readStudioTitle } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import { studioRuntimeOf } from "./app.ts";
import type { DeployedEnvironment } from "./config.ts";
import type { StudioServerDeps } from "./deps.ts";
import { accountPath, digestOf, type StudioAccountRecord } from "./identity.ts";
import { reviewReadyMail } from "./invitation-mail.ts";
import { createResendSender, ResendRefusal } from "./mail.ts";
import { cloudRunMediaJobs, localMediaJobs } from "./media-jobs.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";
import { studioMeasurePortOf } from "./measure-port.ts";
import { keysOf } from "./interpreter.ts";
import { studioModelPortOf } from "./model-port.ts";

/** The long-lived Studio server shares one scoped artifact cache across its stores. */
export const STUDIO_ARTIFACT_CACHE_MAX_BYTES = 1_073_741_824;
export const STUDIO_ARTIFACT_CACHE = { maxBytes: STUDIO_ARTIFACT_CACHE_MAX_BYTES, requireScope: true } as const;

interface LocalMediaJob {
  readonly media: StudioMediaRuntime;
  dispose(): Promise<void>;
}
const LOCAL_MEDIA_JOB_FACTORIES = new WeakMap<StudioMediaRuntime, () => Promise<LocalMediaJob>>();

/** What a job started on the local stack reads the stack's media through: the stack's own in-memory driver and its inspection runner options. */
export interface LocalStudioMediaStorage {
  readonly driver: GcsStorageDriver;
  readonly bucket: string;
  readonly inspectionRunner: LocalInspectionRunnerOptions;
}
const LOCAL_MEDIA_STORAGE = new WeakMap<StudioMediaRuntime, LocalStudioMediaStorage>();

export function localStudioMediaStorage(media: StudioMediaRuntime): LocalStudioMediaStorage | null {
  return LOCAL_MEDIA_STORAGE.get(media) ?? null;
}

/** The editorial and media workers share the same uncached, job-private store construction. */
export function localStudioMediaJob(media: StudioMediaRuntime): Promise<LocalMediaJob | null> {
  const create = LOCAL_MEDIA_JOB_FACTORIES.get(media);
  return create === undefined ? Promise.resolve(null) : create();
}

export async function notifyStudioReviewOpened(deps: StudioServerDeps, event: StudioReviewOpened): Promise<void> {
  if (deps.mail === undefined) return;
  const [owner, title] = await Promise.all([
    deps.db.get<StudioAccountRecord>(accountPath(event.address.accountId)),
    readStudioTitle(deps.db, event.address),
  ]);
  if (!owner || title === null) throw new Error("Review notification has no owner or title");
  const people = Object.values(event.version.eligibleReviewersByRole).flatMap((list) => list ?? []);
  const ids = [...new Set(people.filter((person) => person.kind === "person" && person.accountId !== event.address.accountId).map((person) => person.accountId))];
  const sender = createResendSender({ apiKey: deps.mail.apiKey, fetch: deps.vendorFetch });
  const stageLabel = loadStudioStageRegistry().byId[event.stageId].label;
  const stageUrl = `${deps.config.publicOrigin}/studio/${encodeURIComponent(event.address.productionId)}/${encodeURIComponent(event.stageId)}`;
  await Promise.all(ids.map(async (id) => {
    const account = await deps.db.get<StudioAccountRecord>(accountPath(id));
    if (!account || account.email === owner.email) return;
    try {
      await sender.send({ from: deps.mail!.from, to: account.email, ...reviewReadyMail({ ownerEmail: owner.email, title, stageLabel, stageUrl }) });
    } catch (error) {
      const reason = error instanceof ResendRefusal ? error.resendName : error instanceof Error ? error.name : "unknown";
      console.log(JSON.stringify({ event: "review_mail_refused", reason, address: digestOf(account.email).slice(0, 16) }));
    }
  }));
}

export function deployedStudioMediaRuntime(deps: StudioServerDeps, settings: NonNullable<DeployedEnvironment["media"]>, input: { readonly project: string; readonly token?: () => Promise<string>; readonly driver?: GcsStorageDriver }): StudioMediaRuntime {
  const driver = input.driver ?? new CloudGcsStorageDriver();
  const cacheDir = join(tmpdir(), "baklot-studio-media");
  const source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, cache: STUDIO_ARTIFACT_CACHE });
  const client = new IsolatedMediaClient(source, { decoderServiceUrl: settings.inspectionUrl });
  const store = createStudioMediaStore({ db: deps.db, bucket: settings.bucket, driver, cacheDir, cache: STUDIO_ARTIFACT_CACHE, probe: isolatedStudioMediaProbe(client), clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
  return {
    store, tool: isolatedReviewMediaTool(client, store),
    measure: studioMeasurePortOf({ db: deps.db, media: store, worker: client, model: { port: studioModelPortOf(deps.vendorFetch), keys: keysOf(deps) }, offers: () => deps.catalog ?? [], clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS }),
    jobs: cloudRunMediaJobs({ project: input.project, region: settings.region, job: settings.job, ...(input.token === undefined ? {} : { token: input.token }), fetch: deps.vendorFetch }), notify: (event) => notifyStudioReviewOpened(deps, event),
  };
}

/** `inspectionSpawn` lets a test run the decoder with other tools on its path; it is for local stacks and tests only. */
export function localStudioMediaRuntime(deps: StudioServerDeps, options: { readonly inspectionSpawn?: typeof spawn } = {}): StudioMediaRuntime {
  const runnerOptions: LocalInspectionRunnerOptions = options.inspectionSpawn === undefined ? {} : { spawnChild: options.inspectionSpawn };
  const driver = new MemoryGcsStorageDriver();
  const bucket = "studio-local-media";
  const cacheDir = join(tmpdir(), `baklot-studio-local-media-${randomUUID()}`);
  const source = new GcsArtifactStore({ bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, cache: STUDIO_ARTIFACT_CACHE });
  const store = createStudioMediaStore({ db: deps.db, bucket, driver, cacheDir, cache: STUDIO_ARTIFACT_CACHE, probe: localStudioMediaProbe(source), clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
  const client = new IsolatedMediaClient(source, { localRunner: localInspectionRunner(runnerOptions) });
  const tool = isolatedReviewMediaTool(client, store);
  const createJob = async (): Promise<LocalMediaJob> => {
    const jobCacheDir = join(tmpdir(), `baklot-studio-local-job-${randomUUID()}`);
    const jobSource = new GcsArtifactStore({ bucket, storageDriver: driver, localCacheDir: jobCacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, privateCacheRoot: true });
    let jobStore: StudioMediaStore | undefined;
    try {
      jobStore = createStudioMediaStore({ db: deps.db, bucket, driver, cacheDir: jobCacheDir, privateCacheRoot: true, probe: localStudioMediaProbe(jobSource), clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
      const ownedStore = jobStore;
      const jobTool = isolatedReviewMediaTool(new IsolatedMediaClient(jobSource, { localRunner: localInspectionRunner(runnerOptions) }), ownedStore);
      return { media: { ...media, store: ownedStore, tool: jobTool }, async dispose() {
        await ownedStore.dispose!();
        await jobSource.dispose();
        await destroyPrivateArtifactCacheRoot(jobCacheDir);
      } };
    } catch (error) {
      if (jobStore !== undefined) await jobStore.dispose!();
      await jobSource.dispose();
      await destroyPrivateArtifactCacheRoot(jobCacheDir);
      throw error;
    }
  };
  const media: StudioMediaRuntime = {
    store, tool,
    measure: studioMeasurePortOf({ db: deps.db, media: store, worker: client, model: { port: studioModelPortOf(deps.vendorFetch), keys: keysOf(deps) }, offers: () => deps.catalog ?? [], clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS }),
    jobs: {
      start: async (target) => {
        const job = await createJob();
        try { return await localMediaJobs({ ...studioRuntimeOf(deps), media: job.media }, () => job.dispose()).start(target); }
        catch (error) { await job.dispose(); throw error; }
      }
    },
    notify: (event) => notifyStudioReviewOpened(deps, event),
  };
  LOCAL_MEDIA_JOB_FACTORIES.set(media, createJob);
  LOCAL_MEDIA_STORAGE.set(media, { driver, bucket, inspectionRunner: runnerOptions });
  return media;
}
