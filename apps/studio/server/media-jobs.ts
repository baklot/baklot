import { randomUUID } from "node:crypto";
import { withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import { launchStudioCloudRunJob, reconcileStudioCloudRunLaunch, studioCloudRunJobIdle } from "../../../packages/bridge/src/cloud-run-job.ts";
import type { StudioMediaJobs, StudioMediaLaunch, StudioMediaLaunchResult } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import type { StudioReviewJobRuntime } from "../../../packages/pipeline/src/hosted/studio/review-media.ts";
import { executeStudioMediaJob } from "./media-job.ts";
import type { VendorFetch } from "./deps.ts";

const MEDIA_JOB_TIMEOUT_SECONDS = 3600;

/**
 * One Run Admin request per start; the review engine owns retries. A launch records what the request established: the
 * execution an accepted reply named, a refusal that proves no execution exists, or a send that may have started one.
 * Reconcile asks the executions API what became of an earlier launch; it sends nothing and starts nothing.
 */
export function cloudRunMediaJobs(input: {
  readonly project: string;
  readonly region: string;
  readonly job: string;
  readonly fetch: VendorFetch;
  readonly token?: () => Promise<string>;
  readonly apiOrigin?: string;
}): StudioMediaJobs {
  const job = `projects/${input.project}/locations/${input.region}/jobs/${input.job}`;
  const access = {
    fetch: input.fetch,
    ...(input.token === undefined ? {} : { getAccessToken: input.token }),
    ...(input.apiOrigin === undefined ? {} : { apiOrigin: input.apiOrigin }),
  };
  const launch = async (target: StudioMediaLaunch): Promise<StudioMediaLaunchResult> => {
    const sent = await launchStudioCloudRunJob({
      taskTimeoutSeconds: MEDIA_JOB_TIMEOUT_SECONDS, ...access,
      sendPermit: { deadlineMs: target.deadlineMs, authorize: target.authorize, now: target.now },
    }, job, ["--account", target.accountId, "--production", target.productionId, "--record", target.id, "--epoch", target.epoch ?? "none", "--launch", target.attemptId]);
    if (sent.kind === "accepted") return { delivery: "accepted", execution: sent.execution };
    return { delivery: sent.kind === "unconfirmed" ? "unconfirmed" : "refused" };
  };
  return {
    async start(target) {
      try {
        return (await launch(target)).delivery === "accepted";
      } catch {
        return false;
      }
    },
    launch: async (target) => {
      try {
        return await launch(target);
      } catch {
        return { delivery: "unconfirmed" };
      }
    },
    async reconcile(request) {
      // A launch known to have been sent once is read by the execution it named, or that its worker's claim recorded, which must be the
      // one the launch named when it named one. A ticket that may have been sent more than once under one attempt id is matched against
      // every execution that carries the id: naming one says nothing of its siblings, and a sibling may still run.
      const claimed = !request.singleSend || request.runner === undefined ? null : `${job}/executions/${request.runner}`;
      if (claimed !== null && request.execution !== null && request.execution.split("/").pop() !== request.runner) return { outcome: "unknown", execution: request.execution };
      try {
        return await reconcileStudioCloudRunLaunch(access, job, { attemptId: request.attemptId, execution: request.singleSend ? request.execution ?? claimed : null });
      } catch {
        return { outcome: "unknown", execution: request.execution };
      }
    },
    idle: () => studioCloudRunJobIdle(access, job),
  };
}

/** Local stacks launch the same engine in the background, without a Cloud Run request. */
export function localMediaJobs(rt: StudioReviewJobRuntime, cleanup?: () => Promise<void>, track?: (run: Promise<unknown>) => void): StudioMediaJobs {
  return {
    async start(target) {
      try {
        await target.authorize();
        if (target.now() >= target.deadlineMs) throw new Error("review launch permit expired");
      } catch { await cleanup?.(); return false; }
      const run = withArtifactScope({ untilMs: Date.now() + MEDIA_JOB_TIMEOUT_SECONDS * 1000 }, () =>
        executeStudioMediaJob(rt, { accountId: target.accountId, productionId: target.productionId }, target.id, `local-${randomUUID()}`, { epoch: target.epoch, attemptId: target.attemptId }))
        .catch((error: unknown) => { console.error("Review media job failed", error); })
        .finally(() => cleanup?.())
        .catch((error: unknown) => { console.error("Review media job cleanup failed", error); });
      track?.(run);
      return true;
    },
  };
}
