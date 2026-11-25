import { randomUUID } from "node:crypto";
import { startStudioCloudRunJob } from "../../../packages/bridge/src/cloud-run-job.ts";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { StudioEditorialRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { runStudioEditorialRender, type StudioEditorialRenderRuntime } from "../../../packages/pipeline/src/hosted/studio/editorial/renders.ts";
import type { VendorFetch } from "./deps.ts";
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

/**
 * Runs the render in this process on the local stack. The start does not wait for the render. `afterFinished` is the wake:
 * it runs once the render has finished, so the stage that asked for it can record the result (the animatic does).
 */
export function localEditorialJobs(rt: StudioEditorialRenderRuntime, afterFinished?: (target: { readonly accountId: string; readonly productionId: string; readonly renderId: string }) => Promise<void>): StudioEditorialRuntime["jobs"] {
  return {
    async start(target) {
      void withArtifactScope({ untilMs: Date.now() + EDITORIAL_JOB_TIMEOUT_SECONDS * 1000 }, async () => {
        const run = await runStudioEditorialRender(rt, { accountId: target.accountId, productionId: target.productionId }, target.renderId, { runner: `local-${randomUUID()}` });
        if (run.disposition === "finished") await afterFinished?.(target);
      }).catch((error: unknown) => { console.error("Editorial render failed", error); });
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
