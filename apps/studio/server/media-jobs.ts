import { randomUUID } from "node:crypto";
import { startStudioCloudRunJob } from "../../../packages/bridge/src/cloud-run-job.ts";
import { runStudioReviewMedia, type StudioMediaJobs, type StudioReviewJobRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import type { VendorFetch } from "./deps.ts";

const MEDIA_JOB_TIMEOUT_SECONDS = 3600;

/** One Run Admin request per start; the review engine owns retries. */
export function cloudRunMediaJobs(input: {
  readonly project: string;
  readonly region: string;
  readonly job: string;
  readonly fetch: VendorFetch;
  readonly token: () => Promise<string>;
  readonly apiOrigin?: string;
}): StudioMediaJobs {
  const job = `projects/${input.project}/locations/${input.region}/jobs/${input.job}`;
  return {
    async start(target) {
      try {
        await startStudioCloudRunJob({
          taskTimeoutSeconds: MEDIA_JOB_TIMEOUT_SECONDS,
          fetch: input.fetch as typeof fetch,
          getAccessToken: input.token,
          ...(input.apiOrigin === undefined ? {} : { apiOrigin: input.apiOrigin }),
        }, job, ["--account", target.accountId, "--production", target.productionId, "--record", target.id]);
        return true;
      } catch {
        return false;
      }
    },
  };
}

/** Local stacks launch the same engine in the background, without a Cloud Run request. */
export function localMediaJobs(rt: StudioReviewJobRuntime): StudioMediaJobs {
  return {
    async start(target) {
      void runStudioReviewMedia(rt, target, target.id, { runner: `local-${randomUUID()}` }).catch((error: unknown) => {
        console.error("Review media job failed", error);
      });
      return true;
    },
  };
}
