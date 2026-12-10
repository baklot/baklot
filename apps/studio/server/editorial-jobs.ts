import { randomUUID } from "node:crypto";
import { startStudioCloudRunJob } from "../../../packages/bridge/src/cloud-run-job.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { StudioEditorialRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { VendorFetch, StudioServerDeps } from "./deps.ts";
import { EDITORIAL_JOB_MAX_RETRIES, runStudioEditorialJob } from "./editorial-job.ts";
import { localEditorialInjection, localJobEnv, localJobsOpen, trackLocalJob } from "./local-jobs.ts";
import { programWorkerFromAssemblyUrl } from "./program-tool.ts";

/** A render runs at most this long: the editorial job's task timeout (L-EDIT 5.6). */
const EDITORIAL_JOB_TIMEOUT_SECONDS = 3600;

/** The validated settings for the deployed editorial port. The region and job come split, as config reads them. */
export interface StudioEditorialJobSettings {
  readonly project: string;
  readonly region: string;
  readonly job: string;
  readonly assemblyUrl: string;
}

/** Starts the editorial job for one render. The job reads the record and does the work; this request only starts it. */
export function cloudRunEditorialJobs(input: {
  readonly project: string;
  readonly region: string;
  readonly job: string;
  readonly fetch: VendorFetch;
  readonly token?: () => Promise<string>;
  readonly apiOrigin?: string;
}): StudioEditorialRuntime["jobs"] {
  const job = `projects/${input.project}/locations/${input.region}/jobs/${input.job}`;
  return {
    async start(target) {
      try {
        await startStudioCloudRunJob({
          taskTimeoutSeconds: EDITORIAL_JOB_TIMEOUT_SECONDS,
          fetch: input.fetch,
          ...(input.token === undefined ? {} : { getAccessToken: input.token }),
          ...(input.apiOrigin === undefined ? {} : { apiOrigin: input.apiOrigin }),
        }, job, ["--account", target.accountId, "--production", target.productionId, "--render", target.renderId]);
        return true;
      } catch {
        return false;
      }
    },
  };
}
/** Observes a local render's entire job, including its continuation, without changing launch admission. */
export type LocalEditorialJobObserver = (
  target: Parameters<StudioEditorialRuntime["jobs"]["start"]>[0],
  completion: Promise<void>,
) => void;


/**
 * Runs the render in this process on the local stack through `runStudioEditorialJob`, the entry the deployed job runs, with the
 * deployed job's attempts: Cloud Run starts a task again after an exit of 1 up to `max_retries` times, and so does this. A run that
 * answers anything but `finished` prints what it answered; a render that is still queued after its last run waits for a relaunch, as it does
 * deployed. The start does not wait for the render. `afterFinished` is the wake: it runs once the render has finished, so the stage that asked
 * for it can record the result (the animatic does).
 */
export function localEditorialJobs(depsOf: () => StudioServerDeps, afterFinished?: (target: { readonly accountId: string; readonly productionId: string; readonly renderId: string }) => Promise<void>, observe?: LocalEditorialJobObserver): StudioEditorialRuntime["jobs"] {
  return {
    async start(target) {
      // A stack that is closing takes no new render: what is running is waited for, and nothing starts behind it.
      if (!localJobsOpen(depsOf())) return false;
      // One scope holds every run and the wake: a deployed run is a new process with no scope, while here each run would otherwise
      // inherit the scope of the request that started it, which has closed by the time a second run starts.
      const completion = withArtifactScope({ untilMs: Date.now() + EDITORIAL_JOB_TIMEOUT_SECONDS * 1000 * (1 + EDITORIAL_JOB_MAX_RETRIES) }, async () => {
        for (let attempt = 0; attempt <= EDITORIAL_JOB_MAX_RETRIES; attempt++) {
          const deps = depsOf();
          const code = await runStudioEditorialJob(
            localJobEnv({ deps }, "studio-editorial", `local-${randomUUID()}`),
            ["--account", target.accountId, "--production", target.productionId, "--render", target.renderId],
            localEditorialInjection(deps),
          ).catch((error: unknown) => { console.error("Editorial render failed", error); return 1 as const; });
          if (code === 0) {
            await afterFinished?.(target);
            return;
          }
        }
        throw new Error(`Editorial render ${target.renderId} exhausted its attempts`);
      });
      observe?.(target, completion);
      trackLocalJob(depsOf(), completion.catch((error: unknown) => { console.error("Editorial render failed", error); }));
      return true;
    },
  };
}

/** The deployed server's editorial port: the worker it reads through, and the Cloud Run job it starts. */
export function deployedEditorialRuntime(
  settings: StudioEditorialJobSettings,
  input: { readonly fetch: VendorFetch; readonly token?: () => Promise<string> },
): StudioEditorialRuntime {
  return {
    worker: programWorkerFromAssemblyUrl(settings.assemblyUrl),
    jobs: cloudRunEditorialJobs({
      project: settings.project, region: settings.region, job: settings.job, fetch: input.fetch,
      ...(input.token === undefined ? {} : { token: input.token }),
    }),
  };
}
