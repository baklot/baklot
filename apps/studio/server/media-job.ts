import { tmpdir } from "node:os";
import { join } from "node:path";
import { Firestore } from "@google-cloud/firestore";
import { IsolatedMediaClient, isolatedStudioMediaProbe } from "../../../packages/bridge/src/isolated-media.ts";
import { CloudGcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { GcsArtifactStore } from "../../../packages/core/src/gcs-store.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import { withStudioLiveFeed } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { runStudioReviewMedia, type StudioReviewJobDisposition, type StudioReviewJobRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";

export interface StudioMediaJobEnvironment {
  readonly project: string;
  readonly database: string;
  readonly bucket: string;
  readonly inspectionUrl: string;
  readonly runner: string;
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
  return { project, database, bucket, inspectionUrl: url.origin, runner };
}

export function readStudioMediaJobArguments(args: readonly string[]): {
  readonly address: StudioAddress; readonly id: string; readonly launch?: { readonly epoch: string | null; readonly attemptId: string };
} {
  if ((args.length !== 6 && args.length !== 10) || args[0] !== "--account" || args[2] !== "--production" || args[4] !== "--record") throw new Error("Expected --account, --production and --record");
  const accountId = args[1]!, productionId = args[3]!, id = args[5]!;
  if (!accountId || Buffer.byteLength(accountId, "utf8") > 500 || !productionId || Buffer.byteLength(productionId, "utf8") > 500 || !/^rm_[a-f0-9]{40}$/.test(id)) {
    throw new Error("Invalid media job arguments");
  }
  if (args.length === 6) return { address: { accountId, productionId }, id };
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
  if (args[6] !== "--epoch" || args[8] !== "--launch" || (args[7] !== "none" && !uuid.test(args[7] ?? "")) || !uuid.test(args[9] ?? "")) {
    throw new Error("Invalid media job launch");
  }
  return { address: { accountId, productionId }, id, launch: { epoch: args[7] === "none" ? null : args[7]!, attemptId: args[9]! } };
}

/** Finishing installs its verified media and journal entry in one transaction. */
export async function executeStudioMediaJob(rt: StudioReviewJobRuntime, address: StudioAddress, id: string, runner: string, launch?: { readonly epoch: string | null; readonly attemptId: string }): Promise<0 | 1> {
  if (!/^rm_[a-f0-9]{40}$/.test(id)) throw new Error("Invalid media job record");
  const claim: { disposition: StudioReviewJobDisposition | null } = { disposition: null };
  const state = await runStudioReviewMedia(rt, address, id, {
    runner, ...(launch === undefined ? {} : { epoch: launch.epoch, launchAttempt: launch.attemptId }),
    onDisposition: (value) => { claim.disposition = value; },
  });
  if (claim.disposition === "busy" || claim.disposition === "lost") return 0;
  if (claim.disposition === "settled") return 0;
  return (claim.disposition === "claimed" || claim.disposition === "committed") && state.state === "finished" && state.outputs !== null ? 0 : 1;
}

/** The runtime the deployed media job runs one review under: the store, the tool and the skew bound, and no clock, so the job reads the wall clock. The composition test compares the local launcher's runtime with it. */
export function studioMediaJobRuntimeOf(db: StudioReviewJobRuntime["db"], media: StudioReviewJobRuntime["media"]): StudioReviewJobRuntime {
  return { db, maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS, media };
}

export async function main(env: Readonly<Record<string, string | undefined>> = process.env, args: readonly string[] = process.argv.slice(2)): Promise<0 | 1> {
  const settings = readStudioMediaJobEnvironment(env);
  const { address, id, launch } = readStudioMediaJobArguments(args);
  const firestore = new Firestore({ projectId: settings.project, databaseId: settings.database });
  // The job's writes leave an entry in the production's live feed, so a page open on it learns that its media is ready.
  const db = withStudioLiveFeed(new FirestoreStateDatabase(firestore), { clock: () => Date.now() });
  try {
    const driver = new CloudGcsStorageDriver();
    const cacheDir = join(tmpdir(), "baklot-studio-media");
    // This store is independent of the measured store: probing a put must not recurse.
    const source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true });
    const client = new IsolatedMediaClient(source, { decoderServiceUrl: settings.inspectionUrl });
    const store = createStudioMediaStore({ db, bucket: settings.bucket, driver, cacheDir, probe: isolatedStudioMediaProbe(client), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
    return await executeStudioMediaJob(studioMediaJobRuntimeOf(db, { store, tool: isolatedReviewMediaTool(client, store) }), address, id, settings.runner, launch);
  } finally {
    // The feed's entries are written after the job's transactions commit: they land before the connection goes.
    await db.flushLive();
    await firestore.terminate();
  }
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error("Studio media job failed", error);
    process.exitCode = 1;
  });
}
