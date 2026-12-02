import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { holdArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { localInspectionRunner } from "../../../packages/bridge/src/local-inspection.ts";
import { withStudioLiveFeed } from "../../../packages/pipeline/src/hosted/studio/live-feed.ts";
import type { StudioWorkDispatcher } from "../../../packages/pipeline/src/hosted/studio/agent-ports.ts";
import type { EditorialJobInjection } from "./editorial-job.ts";
import type { StudioServerDeps } from "./deps.ts";
import { localStudioMediaStorage, studioMediaWithJobMail } from "./media-runtime.ts";
import { startDeployedWork, type DeployedWorkInjection } from "./work-main.ts";
import { localStudioToolPort } from "../../../packages/pipeline/src/hosted/studio/local-tool-port.ts";
import { localReleaseScopeOf } from "./local-release.ts";

/** The deployed jobs a local stack can run in process, each through the entry function its deployed `main()` calls. */
export type LocalJobProcess = "studio-work" | "studio-editorial" | "studio-delivery";

/** Whether an artifact scope is active in this context: holding one refuses when there is none. */
function insideArtifactScope(): boolean {
  try { holdArtifactScope(Promise.resolve()); return true; } catch { return false; }
}
if (insideArtifactScope()) throw new Error("local-jobs.ts was first loaded inside an artifact scope, which a job started from it would carry for the life of the process");
/**
 * The context of this module's load, which no artifact scope is part of: a job started through it is a top-level operation, as a deployed
 * job is a process of its own. Every import of this module is static, so it is first loaded at the top of a process; the check above
 * refuses a load that happens inside a scope instead of carrying that scope for the life of the process.
 */
const TOP_LEVEL = AsyncLocalStorage.snapshot();

const LOCAL_PROJECT = "local-studio";
const LOCAL_MEDIA_BUCKET = "studio-local-media";

/**
 * A complete environment for one job entry on the local stack. Every value only identifies a platform resource: the injected clients
 * carry the traffic, so none of these names is ever dialled. The mail group is present exactly when the stack has mail.
 */
export function localJobEnv(stack: { readonly deps: StudioServerDeps }, process: LocalJobProcess, runner?: string): Record<string, string> {
  const { deps } = stack;
  return {
    STUDIO_PUBLIC_ORIGIN: "https://studio.local.test",
    STUDIO_GCP_PROJECT: LOCAL_PROJECT,
    STUDIO_FIRESTORE_DATABASE: "local",
    STUDIO_VAULT_MASTER_SECRET: `projects/${LOCAL_PROJECT}/secrets/studio-vault-master/versions/1`,
    STUDIO_SOURCE_REVISION: deps.config.sourceRevision,
    STUDIO_WORK_JOB: `projects/${LOCAL_PROJECT}/locations/local/jobs/studio-work`,
    STUDIO_RENDER_URL: "https://render.local.test",
    STUDIO_MEDIA_BUCKET: deps.media === undefined ? LOCAL_MEDIA_BUCKET : localStudioMediaStorage(deps.media)?.bucket ?? LOCAL_MEDIA_BUCKET,
    STUDIO_INSPECTION_URL: "https://inspection.local.test",
    STUDIO_MEDIA_JOB: "local/studio-media",
    STUDIO_DELIVERY_JOB: "local/studio-delivery",
    STUDIO_EDITORIAL_JOB: "local/studio-editorial",
    STUDIO_ASSEMBLY_URL: "https://assembly.local.test",
    CLOUD_RUN_EXECUTION: runner ?? `${process}-local-${randomUUID()}`,
    ...(deps.mail === undefined ? {} : {
      STUDIO_MAIL_FROM: deps.mail.from,
      STUDIO_RESEND_KEY_SECRET: `projects/${LOCAL_PROJECT}/secrets/studio-resend-key/versions/1`,
    }),
  };
}

/** The clients the in-process editorial job runs on: the stack's store, its media driver, its inspection runner and its launchers. */
export function localEditorialInjection(deps: StudioServerDeps): EditorialJobInjection {
  const storage = deps.media === undefined ? null : localStudioMediaStorage(deps.media);
  if (storage === null || deps.editorial === undefined) throw new Error("editorial runtime is unavailable");
  const localRelease = localReleaseScopeOf(deps);
  return {
    openDatabase: () => deps.db,
    vaultMaster: async () => deps.vaultMaster,
    storage: { driver: storage.driver, cacheDir: join(tmpdir(), `baklot-studio-local-job-${randomUUID()}`), privateCacheRoot: true },
    inspection: { localRunner: localInspectionRunner(storage.inspectionRunner) },
    worker: deps.editorial.worker,
    // A stack with no dispatcher of its own still binds the work port the environment names: it starts the work job in process.
    launchers: { media: deps.media!.jobs, editorial: deps.editorial.jobs, work: deps.workDispatcher ?? fallbackDispatcherOf(deps) },
    fetch: deps.vendorFetch,
    clock: deps.clock,
    ...(localRelease === undefined ? {} : { localRelease }),
  };
}

/** The clients the in-process work job runs on. The media runtime is the stack's own, with review mail sent over the deps the job composed. */
function localWorkInjection(deps: StudioServerDeps, dispatcher: StudioWorkDispatcher, flush: { live?: { flushLive(): Promise<void> } }): DeployedWorkInjection {
  if (deps.media === undefined || deps.editorial === undefined) throw new Error("the work job needs the stack's media and editorial runtimes");
  const media = deps.media;
  const editorial = deps.editorial;
  return {
    // The job's writes leave an entry in the production's live feed, as the deployed main() makes them do.
    openDatabase: () => {
      const live = withStudioLiveFeed(deps.db, { clock: () => deps.clock.now() });
      flush.live = live;
      return live;
    },
    secrets: {
      async access(name) {
        if (name !== localJobEnv({ deps }, "studio-work").STUDIO_VAULT_MASTER_SECRET) throw new Error("the local stack serves only the vault master");
        return deps.vaultMaster;
      },
    },
    clock: deps.clock,
    vendorFetch: deps.vendorFetch,
    media: (base) => studioMediaWithJobMail(base, media),
    ...(deps.delivery === undefined ? {} : { delivery: deps.delivery }),
    editorial,
    mail: deps.mail ?? null,
    // The render tool port the environment binds is served in process: no worker connection and no Google credential.
    renderTool: localStudioToolPort(media.store),
    workDispatcher: dispatcher,
  };
}

/**
 * What a local stack replaces in the work job. `bind` stands where the model is scripted. `env` changes the environment the job reads,
 * which is how a proof shows that a port is bound by its environment alone.
 */
export interface LocalWorkOptions {
  readonly bind?: DeployedWorkInjection["bind"];
  readonly env?: (env: Record<string, string>) => Record<string, string>;
}

export interface LocalWorkDispatcher extends StudioWorkDispatcher {
  /** Resolves once every job this dispatcher started has ended. A test reads the store after it. */
  settled(): Promise<void>;
  /** Refuses every launch from now on, then waits for what is running, successors the running jobs request included (they are refused). */
  close(): Promise<void>;
  /** How many jobs this dispatcher has started. */
  started(): number;
}

/**
 * Starts the work job the way Cloud Run would: the permit is checked at the send edge, then the job's entry runs in the
 * background with the arguments a deployed launch sends. `depsOf` is read at each launch, so a stack can name its deps after this exists.
 */
export function localWorkDispatcher(depsOf: () => StudioServerDeps, options: LocalWorkOptions = {}): LocalWorkDispatcher {
  const running = new Set<Promise<void>>();
  let closing = false;
  let launched = 0;
  const dispatcher: LocalWorkDispatcher = {
    async dispatch(address, permit) {
      const deps = depsOf();
      const registry = registryOf(deps);
      if (closing || registry.closing) throw new Error("the local stack is closing");
      // Admitted: the launch is pending in the stack's one tracker before its first await, so a close that begins while its permit is being checked waits for it.
      const admitted = Promise.withResolvers<void>();
      running.add(admitted.promise);
      registry.running.add(admitted.promise);
      const release = () => { running.delete(admitted.promise); registry.running.delete(admitted.promise); admitted.resolve(); };
      try {
        await permit.authorize();
        if (permit.now() >= permit.deadlineMs) throw new Error("agent launch permit expired");
        const flush: { live?: { flushLive(): Promise<void> } } = {};
        // A deployed launch is a new process with no artifact scope of the caller's; the caller's scope (a render's, a request's) may have closed by now.
        const started = TOP_LEVEL(async () => {
          try {
            const env = localJobEnv({ deps }, "studio-work");
            // The arguments a deployed launch sends; the dispatcher test keeps them equal to what createCloudRunJobDispatcher sends for the same permit.
            const args = ["--account", address.accountId, "--production", address.productionId, "--attempt", permit.attemptId, "--epoch", permit.epoch ?? "none"];
            await startDeployedWork(options.env === undefined ? env : options.env(env), args, { ...localWorkInjection(deps, dispatcher, flush), ...(options.bind === undefined ? {} : { bind: options.bind }) });
          } catch (error) {
            console.error("Local work job failed", error);
          } finally {
            await flush.live?.flushLive().catch((error: unknown) => { console.error("Local work job live feed flush failed", error); });
          }
        });
        launched++;
        void started.finally(release);
      } catch (error) {
        release();
        throw error;
      }
    },
    async settled() {
      while (running.size > 0) await Promise.all([...running]);
    },
    async close() {
      closing = true;
      await dispatcher.settled();
    },
    started: () => launched,
  };
  return dispatcher;
}

interface LocalJobRegistry {
  closing: boolean;
  readonly running: Set<Promise<void>>;
  fallback?: LocalWorkDispatcher;
}
const REGISTRIES = new WeakMap<StudioServerDeps, LocalJobRegistry>();

function registryOf(deps: StudioServerDeps): LocalJobRegistry {
  let registry = REGISTRIES.get(deps);
  if (registry === undefined) {
    registry = { closing: false, running: new Set() };
    REGISTRIES.set(deps, registry);
  }
  return registry;
}

/** The work dispatcher an editorial job gets on a stack that has none of its own: one per stack, so closing the stack can reach it. */
function fallbackDispatcherOf(deps: StudioServerDeps): LocalWorkDispatcher {
  const registry = registryOf(deps);
  registry.fallback ??= localWorkDispatcher(() => deps);
  return registry.fallback;
}

/** Whether the stack still takes jobs. A local editorial render starts only while it does. */
export function localJobsOpen(deps: StudioServerDeps): boolean {
  return !registryOf(deps).closing;
}

/** Keeps a job the stack started in the background in the set that closing waits for. */
export function trackLocalJob(deps: StudioServerDeps, job: Promise<void>): void {
  const registry = registryOf(deps);
  const tracked = job.finally(() => { registry.running.delete(tracked); });
  registry.running.add(tracked);
}

/**
 * Closes the stack's local jobs in this order: no new launch is taken (editorial renders and the fallback work dispatcher refuse), then
 * what is running is awaited, and only then may the caller dispose the stores those jobs use.
 */
export async function closeLocalJobs(deps: StudioServerDeps): Promise<void> {
  const registry = registryOf(deps);
  registry.closing = true;
  // Admission is sealed: what is in the set was admitted before, and nothing new joins it (a job running now that asks for another is refused).
  while (registry.running.size > 0) await Promise.all([...registry.running]);
}
