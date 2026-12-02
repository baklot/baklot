import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchStudioCloudRunJob } from "../../../packages/bridge/src/cloud-run-job.ts";
import { localInspectionRunner } from "../../../packages/bridge/src/local-inspection.ts";
import { outsideArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { DeliveryWork } from "../../../packages/core/src/studio/delivery-work.ts";
import { readStudioActJournal } from "../../../packages/pipeline/src/hosted/studio/act-journal-store.ts";
import { deliverStudioJournalAct } from "../../../packages/pipeline/src/hosted/studio/act-journal.ts";
import { studioDigest } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { runStudioDeliveryWork } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import type { StudioDeliveryJobs } from "../../../packages/pipeline/src/hosted/studio/delivery-ports.ts";
import { studioRuntimeOf } from "./app.ts";
import type { StudioServerDeps, VendorFetch } from "./deps.ts";
import { runStudioDeliveryJob } from "./delivery-job.ts";
import { localJobEnv, localJobsOpen, trackLocalJob } from "./local-jobs.ts";
import { localStudioMediaStorage } from "./media-runtime.ts";

const DELIVERY_JOB_TIMEOUT_SECONDS = 3600;

export { studioMasterToolOf } from "./delivery-runtime.ts";

/** Starts only the named delivery work. A refusal or uncertain send remains retryable. */
export function cloudRunDeliveryJobs(input: { readonly project: string; readonly region: string; readonly job: string; readonly fetch: VendorFetch; readonly token?: () => Promise<string> }): StudioDeliveryJobs {
  const job = `projects/${input.project}/locations/${input.region}/jobs/${input.job}`;
  return {
    async start(target) {
      try {
        const result = await launchStudioCloudRunJob({ taskTimeoutSeconds: DELIVERY_JOB_TIMEOUT_SECONDS, fetch: input.fetch, ...(input.token === undefined ? {} : { getAccessToken: input.token }) },
          job, ["--account", target.accountId, "--production", target.productionId, "--work", target.workId]);
        return result.kind === "accepted";
      } catch { return false; }
    },
  };
}

/** Test hooks for local in-memory delivery proofs. */
export interface LocalDeliveryTestHooks {
  readonly beforeClaim?: (target: Parameters<StudioDeliveryJobs["start"]>[0]) => Promise<void>;
  readonly putFault?: (input: { readonly mediaType: string }) => Error | null;
  readonly onRunError?: (target: Parameters<StudioDeliveryJobs["start"]>[0], error: unknown) => void;
  readonly execute?: Parameters<typeof runStudioDeliveryWork>[3]["execute"];
  readonly afterRun?: (target: Parameters<StudioDeliveryJobs["start"]>[0]) => Promise<void>;
  readonly deliverJournal?: boolean;
  readonly onRunEnd?: (target: Parameters<StudioDeliveryJobs["start"]>[0]) => void;
}

export function localDeliveryJobs(depsOf: () => StudioServerDeps, testOnly?: LocalDeliveryTestHooks): StudioDeliveryJobs {
  return {
    async start(target) {
      const deps = depsOf();
      const runtime = studioRuntimeOf(deps);
      const storage = deps.media === undefined ? null : localStudioMediaStorage(deps.media);
      if (storage === null || runtime.delivery === undefined || !localJobsOpen(deps)) return false;
      const address = { accountId: target.accountId, productionId: target.productionId };
      const runner = `local-${randomUUID()}`;
      const run = async (): Promise<void> => {
        const result: { record?: DeliveryWork } = {};
        await testOnly?.beforeClaim?.(target);
        await runStudioDeliveryJob(localJobEnv({ deps }, "studio-delivery", runner),
          ["--account", address.accountId, "--production", address.productionId, "--work", target.workId], {
            openDatabase: () => deps.db,
            storage: { driver: storage.driver, cacheDir: join(tmpdir(), `baklot-studio-local-delivery-${randomUUID()}`), privateCacheRoot: true },
            inspection: { localRunner: localInspectionRunner(storage.inspectionRunner) },
            clock: deps.clock,
            ...(runtime.release === undefined ? {} : { release: runtime.release }),
            ...(testOnly?.execute === undefined ? {} : { execute: testOnly.execute }),
            ...(testOnly?.putFault === undefined ? {} : { putFault: testOnly.putFault }),
            onRecord: (value) => { result.record = value; },
          });
        await testOnly?.afterRun?.(target);
        const record = result.record;
        if (testOnly?.deliverJournal === false || record?.runner !== runner || (record.state !== "finished" && record.state !== "failed")) return;
        const act = { kind: "work_finished", workId: target.workId } as const;
        const entry = (await readStudioActJournal(deps.db, address))?.entries[studioDigest(act)];
        if (entry !== undefined) await deliverStudioJournalAct(runtime, address, entry, record.epoch ?? null);
      };
      const running = outsideArtifactScope(run).catch((error: unknown) => {
        testOnly?.onRunError?.(target, error);
        console.error("Delivery work failed", error);
      }).finally(() => testOnly?.onRunEnd?.(target));
      trackLocalJob(deps, running);
      return true;
    },
  };
}
