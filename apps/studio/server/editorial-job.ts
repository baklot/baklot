import { tmpdir } from "node:os";
import { join } from "node:path";
import { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../../../packages/bridge/src/isolated-media.ts";
import { CloudGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { GcsArtifactStore, withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { runStudioEditorialRender, type StudioEditorialRenderRuntime } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { studioWorkerRuntimeOf } from "./app.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import { parseAssemblyOrigin } from "./config.ts";
import { readStudioMediaJobEnvironment } from "./media-job.ts";
import { deployedEditorialRuntime } from "./editorial-jobs.ts";
import { keysOf } from "./interpreter.ts";
import { studioMeasurePortOf } from "./measure-port.ts";
import { cloudRunMediaJobs } from "./media-jobs.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";
import { studioModelPortOf } from "./model-port.ts";

const EDITORIAL_JOB_TIMEOUT_MS = 3600 * 1000;
const RENDER_ID = /^render_[0-9a-f]{32}$/;

/** The job is started with `--account <id> --production <id> --render <id>`, and with nothing else. */
export function readStudioEditorialJobArguments(args: readonly string[]): { readonly address: StudioAddress; readonly renderId: string } {
  if (args.length !== 6 || args[0] !== "--account" || args[2] !== "--production" || args[4] !== "--render") {
    throw new Error("Expected --account, --production and --render");
  }
  const accountId = args[1]!, productionId = args[3]!, renderId = args[5]!;
  if (!accountId || Buffer.byteLength(accountId, "utf8") > 500 || !productionId || Buffer.byteLength(productionId, "utf8") > 500 || !RENDER_ID.test(renderId)) {
    throw new Error("Invalid editorial job arguments");
  }
  return { address: { accountId, productionId }, renderId };
}

/** The render worker the job calls. Required, as an https origin. */
export function readStudioEditorialAssemblyUrl(env: Readonly<Record<string, string | undefined>>): string {
  const value = env["STUDIO_ASSEMBLY_URL"]?.trim();
  if (!value) throw new Error("STUDIO_ASSEMBLY_URL is required");
  return parseAssemblyOrigin(value);
}

/** Job names and secret reference are required for follow-on work; malformed configuration never starts a job. */
export function readEditorialContinuationSettings(env: Readonly<Record<string, string | undefined>>) {
  const job = (name: string) => {
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(env[name]?.trim() ?? "");
    if (!match) throw new Error(`${name} must be a region and job name`);
    return { region: match[1]!, job: match[2]! };
  };
  const work = env["STUDIO_WORK_JOB"]?.trim() ?? "";
  if (!/^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/jobs\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(work)) {
    throw new Error("STUDIO_WORK_JOB must be a Cloud Run job resource");
  }
  const vault = env["STUDIO_VAULT_MASTER_SECRET"]?.trim() ?? "";
  if (!/^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/secrets\/[A-Za-z0-9_-]+\/versions\/[A-Za-z0-9_-]+$/.test(vault)) {
    throw new Error("STUDIO_VAULT_MASTER_SECRET must be a secret version");
  }
  return { media: job("STUDIO_MEDIA_JOB"), editorial: job("STUDIO_EDITORIAL_JOB"), work, vault };
}

/** Exits 0 when the render finished or was already settled. Any other outcome exits 1, so the run is retried or reported. */
export async function executeStudioEditorialJob(rt: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, runner: string): Promise<0 | 1> {
  const run = await runStudioEditorialRender(rt, address, renderId, { runner });
  if (run.disposition === "finished" || run.disposition === "settled") return 0;
  console.error(JSON.stringify({ event: "editorial_render_not_finished", disposition: run.disposition, renderId, detail: run.detail ?? null }));
  return 1;
}

export async function main(env: Readonly<Record<string, string | undefined>> = process.env, args: readonly string[] = process.argv.slice(2)): Promise<0 | 1> {
  const settings = readStudioMediaJobEnvironment(env);
  const assemblyUrl = readStudioEditorialAssemblyUrl(env);
  const continuation = readEditorialContinuationSettings(env);
  const { address, renderId } = readStudioEditorialJobArguments(args);
  loadStudioStageRegistry();
  const secrets = new SecretManagerServiceClient();
  let vaultMaster: Uint8Array;
  try {
    const [version] = await secrets.accessSecretVersion({ name: continuation.vault });
    const data = version.payload?.data;
    if (!data) throw new Error("the STUDIO_VAULT_MASTER_SECRET payload must be 32 bytes");
    vaultMaster = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    if (vaultMaster.byteLength !== 32) throw new Error("the STUDIO_VAULT_MASTER_SECRET payload must be 32 bytes");
  } finally {
    await secrets.close();
  }
  const firestore = new Firestore({ projectId: settings.project, databaseId: settings.database });
  try {
    const db = new FirestoreStateDatabase(firestore);
    const driver = new CloudGcsStorageDriver();
    const cacheDir = join(tmpdir(), "baklot-studio-editorial");
    const source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
    const client = new IsolatedMediaClient(source, { decoderServiceUrl: settings.inspectionUrl });
    const store = createStudioMediaStore({ db, bucket: settings.bucket, driver, cacheDir, probe: isolatedStudioMediaProbe(client), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
    try {
      const clock = { now: () => Date.now() };
      const measure = studioMeasurePortOf({ db, media: store, worker: client, model: { port: studioModelPortOf(fetch), keys: keysOf({ db, vaultMaster, clock }) }, clock: clock.now, maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
      const media = { store, tool: isolatedReviewMediaTool(client, store), measure,
        jobs: cloudRunMediaJobs({ project: settings.project, ...continuation.media, fetch }),
        notify: async () => { throw new Error("review notifications are unavailable in the editorial job"); } };
      const editorial = deployedEditorialRuntime({ project: settings.project, ...continuation.editorial, assemblyUrl }, { fetch });
      const workDispatcher = createCloudRunJobDispatcher({ job: continuation.work, fetch });
      const rt = studioWorkerRuntimeOf({ db, clock, media, editorial, workDispatcher });
      return await withArtifactScope({ untilMs: Date.now() + EDITORIAL_JOB_TIMEOUT_MS }, () => executeStudioEditorialJob({ ...rt, media, editorial }, address, renderId, settings.runner));
    } finally {
      await store.dispose?.();
    }
  } finally {
    await firestore.terminate();
  }
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error("Studio editorial job failed", error);
    process.exitCode = 1;
  });
}
