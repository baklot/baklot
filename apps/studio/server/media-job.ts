import { providersAgentReadiness } from "../../../packages/pipeline/src/hosted/studio/agent-readiness.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Firestore } from "@google-cloud/firestore";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../../../packages/bridge/src/isolated-media.ts";
import { createIsProvenFromRegistry, loadControlsRegistry, type IsProvenPredicate } from "../../../packages/core/src/measurability.ts";
import { validateReviewMediaRecord, validateReviewMediaState } from "../../../packages/core/src/studio/review-media.ts";
import { CloudGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import { hostedProductionPath } from "../../../packages/pipeline/src/hosted/production-state.ts";
import { canonicalStateJson } from "../../../packages/pipeline/src/hosted/state-values.ts";
import { afterStudioAct } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { runStudioReviewMedia, type StudioReviewJobDisposition, type StudioReviewJobRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";
import { studioAgentReviewSource } from "./agent-review-source.ts";
import { cloudRunMediaJobs } from "./media-jobs.ts";

export interface StudioMediaJobEnvironment {
  readonly project: string;
  readonly database: string;
  readonly bucket: string;
  readonly inspectionUrl: string;
  readonly runner: string;
  readonly workJob?: string;
  readonly mediaJob?: { readonly region: string; readonly job: string };
}

/** Validate the whole environment before opening Firestore or Cloud Storage. */
export function readStudioMediaJobEnvironment(env: Readonly<Record<string, string | undefined>>): StudioMediaJobEnvironment {
  function required(name: string): string {
    const value = env[name]?.trim();
    if (!value) throw new Error(`${name} is required`);
    return value;
  }
  const project = required("STUDIO_GCP_PROJECT");
  if (!/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(project)) throw new Error("STUDIO_GCP_PROJECT must be a Google Cloud project id");
  const database = required("STUDIO_FIRESTORE_DATABASE");
  if (!/^(?:\(default\)|[a-z][a-z0-9-]{2,61}[a-z0-9])$/.test(database)) throw new Error("STUDIO_FIRESTORE_DATABASE must be a Firestore database id");
  const bucket = required("STUDIO_MEDIA_BUCKET");
  if (!/^[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]$/.test(bucket)) throw new Error("STUDIO_MEDIA_BUCKET must be a Cloud Storage bucket name");
  const value = required("STUDIO_INSPECTION_URL");
  let url: URL;
  try { url = new URL(value); } catch { throw new Error("STUDIO_INSPECTION_URL must be an https origin"); }
  if (url.protocol !== "https:" || url.pathname !== "/" || url.search || url.hash || url.username || url.password) throw new Error("STUDIO_INSPECTION_URL must be an https origin");
  const runner = required("CLOUD_RUN_EXECUTION");
  if (Buffer.byteLength(runner, "utf8") > 500) throw new Error("CLOUD_RUN_EXECUTION is too long");
  const workJob = env["STUDIO_WORK_JOB"]?.trim();
  if (workJob && !/^projects\/(?:[a-z][a-z0-9-]{4,28}[a-z0-9]|[0-9]+)\/locations\/[a-z0-9]+(?:-[a-z0-9]+)*\/jobs\/[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(workJob)) throw new Error("STUDIO_WORK_JOB must be a Cloud Run job resource name");
  const mediaJobValue = env["STUDIO_MEDIA_JOB"]?.trim();
  const match = mediaJobValue ? /^([a-z0-9]+(?:-[a-z0-9]+)*)\/([a-z](?:[a-z0-9-]{0,61}[a-z0-9])?)$/.exec(mediaJobValue) : null;
  if (mediaJobValue && match === null) throw new Error("STUDIO_MEDIA_JOB must be a region and job name");
  const mediaJob = match === null ? undefined : { region: match[1]!, job: match[2]! };
  return { project, database, bucket, inspectionUrl: url.origin, runner, ...(workJob ? { workJob } : {}), ...(mediaJob === undefined ? {} : { mediaJob }) };
}

export function readStudioMediaJobArguments(args: readonly string[]): { readonly address: StudioAddress; readonly id: string } {
  if (args.length !== 6 || args[0] !== "--account" || args[2] !== "--production" || args[4] !== "--record") throw new Error("Expected --account, --production and --record");
  const accountId = args[1]!, productionId = args[3]!, id = args[5]!;
  if (!accountId || Buffer.byteLength(accountId, "utf8") > 500 || !productionId || Buffer.byteLength(productionId, "utf8") > 500 || !/^rm_[a-f0-9]{40}$/.test(id)) {
    throw new Error("Invalid media job arguments");
  }
  return { address: { accountId, productionId }, id };
}

/** A settled finished execution may claim an undelivered signal, never repeat a claimed one. */
export async function executeStudioMediaJob(rt: StudioReviewJobRuntime & StudioRuntime, address: StudioAddress, id: string, runner: string, afterAct: typeof afterStudioAct = afterStudioAct): Promise<0 | 1> {
  if (!/^rm_[a-f0-9]{40}$/.test(id)) throw new Error("Invalid media job record");
  const claim: { disposition: StudioReviewJobDisposition | null } = { disposition: null };
  const state = await runStudioReviewMedia(rt, address, id, { runner, onDisposition: (value) => { claim.disposition = value; } });
  if (claim.disposition === "busy" || claim.disposition === "lost") return 0;
  if (claim.disposition === "settled" && state.state !== "finished") return 0;
  if ((claim.disposition !== "claimed" && claim.disposition !== "settled" && claim.disposition !== "committed") || state.state !== "finished" || state.outputs === null) return 1;
  const outputs = state.outputs;
  const root = `${hostedProductionPath(address.accountId, address.productionId)}/reviewMedia/${id}`;
  const event = await rt.db.transaction(async (tx) => {
    const [record, rawStored, fence, generation] = await Promise.all([
      tx.get<unknown>(root),
      tx.get<unknown>(`${root}/state/current`),
      tx.get<unknown>(`${root}/signal/media-ready`),
      tx.get<{ readonly schemaVersion: number; readonly generation: number }>(`${root}/claim/current`),
    ]);
    const checked = validateReviewMediaRecord(record);
    const validState = validateReviewMediaState(rawStored);
    if (!checked.valid || checked.value.id !== id || checked.value.productionId !== address.productionId ||
        !validState.valid || validState.value.state !== "finished" || validState.value.outputs === null ||
        state.runner === null || state.attempt < 1 || validState.value.runner !== state.runner ||
        validState.value.attempt !== state.attempt ||
        canonicalStateJson(validState.value.outputs) !== canonicalStateJson(outputs) ||
        generation?.schemaVersion !== 1 || !Number.isSafeInteger(generation.generation) || generation.generation < 1 || fence !== null) return null;
    tx.create(`${root}/signal/media-ready`, { schemaVersion: 1, runner: state.runner, attempt: state.attempt, generation: generation.generation, timelineDigest: outputs.timeline.digest });
    return { kind: "media_ready" as const, stageId: checked.value.stageId, version: checked.value.version };
  });
  if (event !== null) {
    try { await afterAct(rt, address, event); }
    catch (error) { console.error("Review media completion dispatch failed", error); }
  }
  return 0;
}

export async function main(env: Readonly<Record<string, string | undefined>> = process.env, args: readonly string[] = process.argv.slice(2)): Promise<0 | 1> {
  const settings = readStudioMediaJobEnvironment(env);
  const { address, id } = readStudioMediaJobArguments(args);
  const firestore = new Firestore({ projectId: settings.project, databaseId: settings.database });
  try {
    // K17: wrap this database in withStudioLiveFeed when the import lane supplies it.
    const db = new FirestoreStateDatabase(firestore);
    const driver = new CloudGcsStorageDriver();
    const cacheDir = join(tmpdir(), "baklot-studio-media");
    // This store is independent of the measured store: probing a put must not recurse.
    const source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
    const client = new IsolatedMediaClient(source, { decoderServiceUrl: settings.inspectionUrl });
    const store = createStudioMediaStore({ db, bucket: settings.bucket, driver, cacheDir, probe: isolatedStudioMediaProbe(client) });
    let predicate: IsProvenPredicate | undefined;
    return await executeStudioMediaJob({
      db, leaseMs: 30_000, maxClockSkewMs: 1_000, isProven: (gate, kind, medium) => {
        predicate ??= createIsProvenFromRegistry(loadControlsRegistry());
        return predicate(gate, kind, medium);
      }, agentReadiness: providersAgentReadiness, interpreter: null, media: {
        store, tool: isolatedReviewMediaTool(client, store),
        jobs: settings.mediaJob === undefined ? { async start() { return false; } } : cloudRunMediaJobs({ project: settings.project, ...settings.mediaJob, fetch }),
        async notify() { throw new Error("review notifications are not available in the media worker"); },
      },
      agentReviewSource: studioAgentReviewSource,
      ...(settings.workJob === undefined ? {} : { workDispatcher: createCloudRunJobDispatcher({ job: settings.workJob }) }),
    }, address, id, settings.runner);
  } finally {
    await firestore.terminate();
  }
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error("Studio media job failed", error);
    process.exitCode = 1;
  });
}
