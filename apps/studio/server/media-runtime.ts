import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../../../packages/bridge/src/isolated-media.ts";
import { localInspectionRunner, localStudioMediaProbe } from "../../../packages/bridge/src/local-inspection.ts";
import { CloudGcsStorageDriver, MemoryGcsStorageDriver, type GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import type { StudioMediaRuntime, StudioReviewOpened } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { readStudioTitle } from "../../../packages/pipeline/src/hosted/studio/views.ts";
import { studioRuntimeOf } from "./app.ts";
import type { DeployedEnvironment } from "./config.ts";
import type { StudioServerDeps } from "./deps.ts";
import { accountPath, digestOf, type StudioAccountRecord } from "./identity.ts";
import { reviewReadyMail } from "./invitation-mail.ts";
import { createResendSender, ResendRefusal } from "./mail.ts";
import { cloudRunMediaJobs, localMediaJobs } from "./media-jobs.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";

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
  const source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
  const client = new IsolatedMediaClient(source, { decoderServiceUrl: settings.inspectionUrl });
  const store = createStudioMediaStore({ db: deps.db, bucket: settings.bucket, driver, cacheDir, probe: isolatedStudioMediaProbe(client) });
  return { store, tool: null, jobs: cloudRunMediaJobs({ project: input.project, region: settings.region, job: settings.job, ...(input.token === undefined ? {} : { token: input.token }), fetch: deps.vendorFetch }), notify: (event) => notifyStudioReviewOpened(deps, event) };
}

export function localStudioMediaRuntime(deps: StudioServerDeps): StudioMediaRuntime {
  const driver = new MemoryGcsStorageDriver();
  const bucket = "studio-local-media";
  const cacheDir = join(tmpdir(), `baklot-studio-local-media-${randomUUID()}`);
  const source = new GcsArtifactStore({ bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
  const store = createStudioMediaStore({ db: deps.db, bucket, driver, cacheDir, probe: localStudioMediaProbe(source) });
  const tool = isolatedReviewMediaTool(new IsolatedMediaClient(source, { localRunner: localInspectionRunner() }), store);
  const media: StudioMediaRuntime = {
    store, tool,
    jobs: { start: (target) => localMediaJobs({ ...studioRuntimeOf(deps), media }).start(target) },
    notify: (event) => notifyStudioReviewOpened(deps, event),
  };
  return media;
}
