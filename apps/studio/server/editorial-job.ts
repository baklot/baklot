import { tmpdir } from "node:os";
import { join } from "node:path";
import { Firestore } from "@google-cloud/firestore";
import { SecretManagerServiceClient } from "@google-cloud/secret-manager";
import { createCloudRunJobDispatcher } from "../../../packages/bridge/src/cloud-run-job.ts";
import { IsolatedMediaClient, isolatedStudioMediaProbe, type IsolatedMediaClientOptions } from "../../../packages/bridge/src/isolated-media.ts";
import { CloudGcsStorageDriver, type GcsStorageDriver } from "../../../packages/core/src/gcs-driver.ts";
import { destroyPrivateArtifactCacheRoot, GcsArtifactStore, withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { FirestoreStateDatabase } from "../../../packages/pipeline/src/hosted/firestore-state.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioWorkDispatcher } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import type { StudioEditorialRuntime, StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioAddress } from "../../../packages/pipeline/src/hosted/studio/controller-core.ts";
import { runStudioEditorialRender, type StudioEditorialRenderRuntime } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import { withStudioLiveFeed } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioMediaJobs, StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { createStudioMediaStore, STUDIO_MEDIA_PREFIX } from "../../../packages/pipeline/src/hosted/studio/media-store.ts";
import { loadStudioStageRegistry } from "../../../packages/pipeline/src/hosted/studio/stage-registry.ts";
import { studioWorkerRuntimeOf } from "./app.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import { parseAssemblyOrigin } from "./config.ts";
import type { StudioClock, VendorFetch } from "./deps.ts";
import { readStudioMediaJobEnvironment } from "./media-job.ts";
import { deployedEditorialRuntime } from "./editorial-jobs.ts";
import { keysOf } from "./interpreter.ts";
import { studioMeasurePortOf } from "./measure-port.ts";
import { cloudRunMediaJobs } from "./media-jobs.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";
import { studioModelPortOf } from "./model-port.ts";
import type { LocalReleaseScope } from "./local-release.ts";

const EDITORIAL_JOB_TIMEOUT_MS = 3600 * 1000;
const RENDER_ID = /^render_[0-9a-f]{32}$/;

/**
 * The retries Cloud Run gives a failed editorial task: `max_retries` of the job in infra/studio/editorial.tf, which a test keeps equal.
 * A run is attempted once and again at most this many times; the local launcher gives a render the same number.
 */
export const EDITORIAL_JOB_MAX_RETRIES = 1;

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

/** What the editorial job's entry needs from its platform. The deployed `main()` passes the GCP clients; a local stack passes its own. */
export interface EditorialJobInjection {
  openDatabase(project: string, database: string): StateDatabase;
  vaultMaster(): Promise<Uint8Array>;
  readonly storage: { readonly driver: GcsStorageDriver; readonly cacheDir: string; readonly privateCacheRoot?: true };
  /** Deployed: `{ decoderServiceUrl }`. Local: `{ localRunner }`. */
  readonly inspection: IsolatedMediaClientOptions;
  /** Local: the program runner. Deployed: the assembly service named by STUDIO_ASSEMBLY_URL. */
  readonly worker?: StudioEditorialRuntime["worker"];
  /** Each launcher a local stack replaces is a client of a port the environment already binds. */
  readonly launchers?: {
    readonly media?: StudioMediaJobs;
    readonly editorial?: StudioEditorialRuntime["jobs"];
    readonly work?: StudioWorkDispatcher;
  };
  readonly fetch: VendorFetch;
  readonly clock?: StudioClock;
  /** Only local in-memory stacks supply a scope; deployed jobs use the shipped release. */
  readonly localRelease?: LocalReleaseScope;
  close?(): Promise<void>;
}

/** Reads one account's stored provider key for a credential revision, as the measure port asks for it. */
export type StudioEditorialKeyReader = (accountId: string, provider: string, credentialRevision: number) => Promise<string | null>;

/** The runtime one editorial render runs under: the media, editorial and work ports the job's environment names. */
export function studioEditorialJobRuntimeOf(input: {
  readonly db: StateDatabase;
  readonly clock: StudioClock;
  readonly store: StudioMediaStore;
  readonly client: IsolatedMediaClient;
  readonly keys: StudioEditorialKeyReader;
  readonly fetch: VendorFetch;
  readonly editorial: StudioEditorialRuntime;
  readonly mediaJobs: StudioMediaJobs;
  readonly workDispatcher?: StudioWorkDispatcher;
  readonly localRelease?: LocalReleaseScope;
}): StudioEditorialRenderRuntime & StudioRuntime {
  const measure = studioMeasurePortOf({ db: input.db, media: input.store, worker: input.client, model: { port: studioModelPortOf(input.fetch), keys: input.keys }, clock: () => input.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
  const media = { store: input.store, tool: isolatedReviewMediaTool(input.client, input.store), measure,
    jobs: input.mediaJobs,
    notify: async () => { throw new Error("review notifications are unavailable in the editorial job"); } };
  const rt = studioWorkerRuntimeOf({ db: input.db, clock: input.clock, media, editorial: input.editorial, ...(input.workDispatcher === undefined ? {} : { workDispatcher: input.workDispatcher }) });
  const runtime = { ...rt, media, editorial: input.editorial };
  if (input.localRelease !== undefined) Object.defineProperty(runtime, "release", { enumerable: true, get: () => input.localRelease!.read() });
  return runtime;
}

/**
 * The one editorial job entry. The deployed `main()` and the local launcher both run it, so the runtime, the live feed and the exit
 * code are the deployed job's whichever one starts it. Exit 0: the render finished or was already settled. 1: it did not.
 */
export async function runStudioEditorialJob(env: Readonly<Record<string, string | undefined>>, args: readonly string[], injected: EditorialJobInjection): Promise<0 | 1> {
  const settings = readStudioMediaJobEnvironment(env);
  const assemblyUrl = readStudioEditorialAssemblyUrl(env);
  const continuation = readEditorialContinuationSettings(env);
  const { address, renderId } = readStudioEditorialJobArguments(args);
  loadStudioStageRegistry();
  const vaultMaster = await injected.vaultMaster();
  if (vaultMaster.byteLength !== 32) throw new Error("the STUDIO_VAULT_MASTER_SECRET payload must be 32 bytes");
  const clock: StudioClock = injected.clock ?? { now: () => Date.now() };
  // The job's writes leave an entry in the production's live feed, so a page open on the stage learns that its render finished.
  const db = withStudioLiveFeed(injected.openDatabase(settings.project, settings.database), { clock: () => clock.now() });
  const { driver, cacheDir } = injected.storage;
  const privateRoot = injected.storage.privateCacheRoot === true;
  let source: GcsArtifactStore | undefined;
  let store: StudioMediaStore | undefined;
  try {
    source = new GcsArtifactStore({ bucket: settings.bucket, storageDriver: driver, localCacheDir: cacheDir, prefix: STUDIO_MEDIA_PREFIX, immutableWrites: true, ...(privateRoot ? { privateCacheRoot: true } : {}) });
    const client = new IsolatedMediaClient(source, injected.inspection);
    store = createStudioMediaStore({ db, bucket: settings.bucket, driver, cacheDir, ...(privateRoot ? { privateCacheRoot: true } : {}), probe: isolatedStudioMediaProbe(client), clock: () => clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
    const deployedEditorial = deployedEditorialRuntime({ project: settings.project, ...continuation.editorial, assemblyUrl }, { fetch: injected.fetch });
    const editorial: StudioEditorialRuntime = {
      worker: injected.worker ?? deployedEditorial.worker,
      jobs: injected.launchers?.editorial ?? deployedEditorial.jobs,
    };
    const workDispatcher = injected.launchers?.work ?? createCloudRunJobDispatcher({ job: continuation.work, fetch: injected.fetch });
    const rt = studioEditorialJobRuntimeOf({
      db, clock, store, client, keys: keysOf({ db, vaultMaster, clock }), fetch: injected.fetch, editorial,
      mediaJobs: injected.launchers?.media ?? cloudRunMediaJobs({ project: settings.project, ...continuation.media, fetch: injected.fetch }),
      ...(workDispatcher === undefined ? {} : { workDispatcher }),
      ...(injected.localRelease === undefined ? {} : { localRelease: injected.localRelease }),
    });
    return await withArtifactScope({ untilMs: Date.now() + EDITORIAL_JOB_TIMEOUT_MS }, () => executeStudioEditorialJob(rt, address, renderId, settings.runner));
  } finally {
    await store?.dispose?.();
    // The feed's entries are written after the job's transactions commit: they land before the connection goes.
    await db.flushLive();
    if (privateRoot) {
      await source?.dispose();
      await destroyPrivateArtifactCacheRoot(cacheDir);
    }
    await injected.close?.();
  }
}

/**
 * `--check`: validates the environment with the readers the run uses and prints each group it binds as one JSON line. Every group is
 * required, so any that does not read answers 1. It opens no store, reads no secret and starts no job.
 */
export function checkStudioEditorialComposition(env: Readonly<Record<string, string | undefined>>, print: (line: string) => void = console.log): 0 | 1 {
  const groups = {
    media: () => readStudioMediaJobEnvironment(env),
    assembly: () => readStudioEditorialAssemblyUrl(env),
    continuation: () => readEditorialContinuationSettings(env),
  };
  const ports: Record<keyof typeof groups, boolean> = { media: false, assembly: false, continuation: false };
  const errors: string[] = [];
  for (const [name, read] of Object.entries(groups) as [keyof typeof groups, () => unknown][]) {
    try { read(); ports[name] = true; }
    catch (error) { errors.push(error instanceof Error ? error.message : `${name} is invalid`); }
  }
  print(JSON.stringify({ event: "studio_job_composition", process: "studio-editorial", ports, ...(errors.length === 0 ? {} : { errors }) }));
  return errors.length === 0 ? 0 : 1;
}

export async function main(env: Readonly<Record<string, string | undefined>> = process.env, args: readonly string[] = process.argv.slice(2)): Promise<0 | 1> {
  if (args.length === 1 && args[0] === "--check") return checkStudioEditorialComposition(env);
  const settings = readStudioMediaJobEnvironment(env);
  let firestore: Firestore | undefined;
  return runStudioEditorialJob(env, args, {
    openDatabase: (project, database) => {
      firestore = new Firestore({ projectId: project, databaseId: database });
      return new FirestoreStateDatabase(firestore);
    },
    async vaultMaster() {
      const secrets = new SecretManagerServiceClient();
      try {
        const [version] = await secrets.accessSecretVersion({ name: readEditorialContinuationSettings(env).vault });
        const data = version.payload?.data;
        if (!data) throw new Error("the STUDIO_VAULT_MASTER_SECRET payload must be 32 bytes");
        return typeof data === "string" ? Buffer.from(data, "utf8") : data;
      } finally {
        await secrets.close();
      }
    },
    storage: { driver: new CloudGcsStorageDriver(), cacheDir: join(tmpdir(), "baklot-studio-editorial") },
    inspection: { decoderServiceUrl: settings.inspectionUrl },
    fetch: (input, init) => fetch(input, init),
    close: async () => { await firestore?.terminate(); },
  });
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }).catch((error: unknown) => {
    console.error("Studio editorial job failed", error);
    process.exitCode = 1;
  });
}
