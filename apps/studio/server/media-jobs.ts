import { randomUUID } from "node:crypto";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { startStudioCloudRunJob } from "../../../packages/bridge/src/cloud-run-job.ts";
import type { StudioMediaJobs } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioReviewJobRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { executeStudioMediaJob } from "./media-job.ts";
import type { VendorFetch } from "./deps.ts";

const MEDIA_JOB_TIMEOUT_SECONDS = 3600;

/** One Run Admin request per start; the review engine owns retries. */
export function cloudRunMediaJobs(input: {
  readonly project: string;
  readonly region: string;
  readonly job: string;
  readonly fetch: VendorFetch;
  readonly token?: () => Promise<string>;
  readonly apiOrigin?: string;
}): StudioMediaJobs {
  const job = `projects/${input.project}/locations/${input.region}/jobs/${input.job}`;
  return {
    async start(target) {
      try {
        await startStudioCloudRunJob({
          taskTimeoutSeconds: MEDIA_JOB_TIMEOUT_SECONDS,
          fetch: input.fetch,
          ...(input.token === undefined ? {} : { getAccessToken: input.token }),
          ...(input.apiOrigin === undefined ? {} : { apiOrigin: input.apiOrigin }),
          sendPermit: { deadlineMs: target.deadlineMs, authorize: target.authorize, now: target.now },
        }, job, ["--account", target.accountId, "--production", target.productionId, "--record", target.id, "--epoch", target.epoch ?? "none", "--launch", target.attemptId]);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Local stacks launch the same engine in the background, without a Cloud Run request. */
export function localMediaJobs(rt: StudioReviewJobRuntime, cleanup?: () => Promise<void>): StudioMediaJobs {
  return {
    async start(target) {
      try {
        await target.authorize();
        if (target.now() >= target.deadlineMs) throw new Error("review launch permit expired");
      } catch { await cleanup?.(); return false; }
      void withArtifactScope({ untilMs: Date.now() + MEDIA_JOB_TIMEOUT_SECONDS * 1000 }, () =>
        executeStudioMediaJob(rt, { accountId: target.accountId, productionId: target.productionId }, target.id, `local-${randomUUID()}`, { epoch: target.epoch, attemptId: target.attemptId }))
        .catch((error: unknown) => { console.error("Review media job failed", error); })
        .finally(() => cleanup?.())
        .catch((error: unknown) => { console.error("Review media job cleanup failed", error); });
      return true;
    },
  };
}
