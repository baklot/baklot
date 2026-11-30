import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import type { spawn } from "node:child_process";
import { join } from "node:path";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../../../packages/bridge/src/isolated-media.ts";
import { localInspectionRunner, localStudioMediaProbe, type LocalInspectionRunnerOptions } from "../../../packages/bridge/src/local-inspection.ts";
import { CloudGcsStorageDriver, MemoryGcsStorageDriver, type GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { destroyPrivateArtifactCacheRoot, GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaRuntime, StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { deliverReviewNotices, ReviewNoticeRefused, withReviewNoticeSender, type ReviewNoticeSender } from "../../../packages/pipeline/src/hosted/studio/review-notices.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { readStudioTitle } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import { studioRuntimeOf } from "./app.ts";
import type { DeployedEnvironment } from "./config.ts";
import type { StudioServerDeps } from "./deps.ts";
import { accountPath, type StudioAccountRecord } from "./identity.ts";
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

/** The editorial and media workers share the same uncached, job-private store construction. */
export function localStudioMediaJob(media: StudioMediaRuntime): Promise<LocalMediaJob | null> {
  const create = LOCAL_MEDIA_JOB_FACTORIES.get(media);
  return create === undefined ? Promise.resolve(null) : create();
}

/**
 * One person's "a review is open" mail for one version, as `deliverReviewNotices` asks for it. The content is built here from the
 * version, so a retry says what the first try said. A refusal throws and is retried from the version's notice record; it is not
 * swallowed here. Resend's key is a second guard: a send it recognises as already accepted counts as sent.
 */
export function studioReviewNoticeSender(deps: StudioServerDeps): ReviewNoticeSender {
  return async ({ address, stageId, accountId, key }) => {
    if (deps.mail === undefined) return "skipped";
    const [owner, title, account] = await Promise.all([
      deps.db.get<StudioAccountRecord>(accountPath(address.accountId)),
      readStudioTitle(deps.db, address),
      deps.db.get<StudioAccountRecord>(accountPath(accountId)),
    ]);
    if (!owner || title === null) throw new ReviewNoticeRefused("no_owner_or_title");
    if (!account || account.email === owner.email) return "skipped";
    const stageLabel = loadStudioStageRegistry().byId[stageId].label;
    const stageUrl = `${deps.config.publicOrigin}/studio/${encodeURIComponent(address.productionId)}/${encodeURIComponent(stageId)}`;
    try {
      await createResendSender({ apiKey: deps.mail.apiKey, fetch: deps.vendorFetch })
        .send({ from: deps.mail.from, to: account.email, idempotencyKey: key, ...reviewReadyMail({ ownerEmail: owner.email, title, stageLabel, stageUrl }) });
    } catch (error) {
      if (!(error instanceof ResendRefusal)) throw new ReviewNoticeRefused(error instanceof Error ? error.name : "unknown");
      // The key was used on a request with other content: the mail was accepted before, so nothing is owed.
      if (error.resendName === "invalid_idempotent_request") return "sent";
      throw new ReviewNoticeRefused(error.resendName);
    }
    return "sent";
  };
}

/** The media port's `notify`, kept because the port's type asks for it: it delivers the version's notices, the same way the opener and the sweep do. */
function reviewNotify(deps: StudioServerDeps): StudioMediaRuntime["notify"] {
  return async (event) => { await deliverReviewNotices({ db: deps.db, clock: () => deps.clock.now() }, event.address, studioReviewNoticeSender(deps), event.version.version); };
}

export function deployedStudioMediaRuntime(deps: StudioServerDeps, settings: NonNullable<DeployedEnvironment["media"]>, input: { readonly project: string; readonly token?: () => Promise<string>; readonly driver?: GcsStorageDriver }): StudioMediaRuntime {
  const driver = input.driver ?? new CloudGcsStorageDriver();
  const cacheDir = join(tmpdir(), "baklot-studio-media");
  const source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, cache: STUDIO_ARTIFACT_CACHE });
  const client = new IsolatedMediaClient(source, { decoderServiceUrl: settings.inspectionUrl });
  const store = createStudioMediaStore({ db: deps.db, bucket: settings.bucket, driver, cacheDir, cache: STUDIO_ARTIFACT_CACHE, probe: isolatedStudioMediaProbe(client), clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
  return withReviewNoticeSender<StudioMediaRuntime>({
    store, tool: isolatedReviewMediaTool(client, store),
    measure: studioMeasurePortOf({ db: deps.db, media: store, worker: client, model: { port: studioModelPortOf(deps.vendorFetch), keys: keysOf(deps) }, offers: () => deps.catalog ?? [], clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS }),
    jobs: cloudRunMediaJobs({ project: input.project, region: settings.region, job: settings.job, ...(input.token === undefined ? {} : { token: input.token }), fetch: deps.vendorFetch }), notify: reviewNotify(deps),
  }, studioReviewNoticeSender(deps));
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
  const media = withReviewNoticeSender<StudioMediaRuntime>({
    store, tool,
    measure: studioMeasurePortOf({ db: deps.db, media: store, worker: client, model: { port: studioModelPortOf(deps.vendorFetch), keys: keysOf(deps) }, offers: () => deps.catalog ?? [], clock: () => deps.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS }),
    jobs: {
      start: async (target) => {
        const job = await createJob();
        try { return await localMediaJobs({ ...studioRuntimeOf(deps), media: job.media }, () => job.dispose()).start(target); }
        catch (error) { await job.dispose(); throw error; }
      }
    },
    notify: reviewNotify(deps),
  }, studioReviewNoticeSender(deps));
  LOCAL_MEDIA_JOB_FACTORIES.set(media, createJob);
  return media;
}
