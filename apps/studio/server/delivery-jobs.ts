import { randomUUID } from "node:crypto";
import { outsideArtifactScope, withArtifactScope } from "../../../packages/core/src/gcs-store.ts";
import type { DeliveryWork } from "../../../packages/core/src/studio/delivery-work.ts";
import { afterStudioAct } from "../../../packages/pipeline/src/hosted/studio/after-act.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import { runStudioDeliveryWork } from "../../../packages/pipeline/src/hosted/studio/delivery/work.ts";
import type { StudioDeliveryJobs, StudioMasterTool } from "../../../packages/pipeline/src/hosted/studio/delivery-ports.ts";
import type { StudioMediaRuntime } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { localStudioMediaJob } from "./media-runtime.ts";

/** A delivery run holds the artifact scope this long: the job's task timeout (spec 4.9, 3600 s). */
const DELIVERY_JOB_TIMEOUT_SECONDS = 3600;

/** The master tool over a media runtime's decoder client, or null where that runtime cannot reach the worker. */
export function studioMasterToolOf(media: StudioMediaRuntime): StudioMasterTool | null {
  const tool = media.tool;
  if (tool === null || tool === undefined || tool.master === undefined) return null;
  return { master: (input, out) => tool.master!(input, out) };
}

/**
 * Runs delivery work in this process on the local stack, the way the deployed job does. The start does not wait: the run
 * claims the record, makes what it names and writes `finished` or `failed`. Once it ends, the next step is woken like any
 * finished work, so the package work starts when the masters are made. A start that cannot reach a runtime leaves the
 * record queued and answers false. The run starts outside any artifact scope: a package queued by the masters' finish is
 * started from inside the masters job's scope, which has ended by the time the package runs.
 */
export interface LocalDeliveryTestHooks {
  readonly beforeClaim?: (target: Parameters<StudioDeliveryJobs["start"]>[0]) => Promise<void>;
  readonly putFault?: (input: { readonly mediaType: string }) => Error | null;
  readonly onRunError?: (target: Parameters<StudioDeliveryJobs["start"]>[0], error: unknown) => void;
  readonly execute?: Parameters<typeof runStudioDeliveryWork>[3]["execute"];
  readonly afterRun?: (target: Parameters<StudioDeliveryJobs["start"]>[0]) => Promise<void>;
  readonly onRunEnd?: (target: Parameters<StudioDeliveryJobs["start"]>[0]) => void;
}

export function localDeliveryJobs(runtimeOf: () => StudioRuntime, testOnly?: LocalDeliveryTestHooks): StudioDeliveryJobs {
  return {
    async start(target) {
      const runtime = runtimeOf();
      if (runtime.media === undefined || runtime.delivery === undefined) return false;
      const media = runtime.media;
      const delivery = runtime.delivery;
      const run = async (): Promise<void> => {
        const owned = "jobs" in media && "tool" in media ? await localStudioMediaJob(media) : null;
        const originalMedia = owned?.media ?? media;
        const jobMedia = testOnly?.putFault === undefined ? originalMedia : {
          ...originalMedia,
          store: new Proxy(originalMedia.store, {
            get(store, key) {
              if (key === "put") return (...args: Parameters<typeof store.put>) => {
                const fault = testOnly.putFault!({ mediaType: args[2] });
                if (fault !== null) throw fault;
                return store.put(...args);
              };
              const value = Reflect.get(store, key, store);
              return typeof value === "function" ? value.bind(store) : value;
            },
          }),
        };
        const jobRuntime: StudioRuntime = { ...runtime, media: jobMedia, delivery: { ...delivery, tool: owned === null ? delivery.tool : studioMasterToolOf(originalMedia) } };
        const address = { accountId: target.accountId, productionId: target.productionId };
        const runner = `local-${randomUUID()}`;
        let record: DeliveryWork;
        try {
          await testOnly?.beforeClaim?.(target);
          record = await withArtifactScope({ untilMs: Date.now() + DELIVERY_JOB_TIMEOUT_SECONDS * 1000 }, async () =>
            runStudioDeliveryWork(jobRuntime, address, target.workId, { runner, ...(testOnly?.execute === undefined ? {} : { execute: testOnly.execute }) }));
        } finally {
          await owned?.dispose();
        }
        await testOnly?.afterRun?.(target);
        if (record.runner === runner && (record.state === "finished" || record.state === "failed")) {
          await afterStudioAct(runtime, address, { kind: "work_finished", workId: target.workId }, record.epoch ?? null);
        }
      };
      void outsideArtifactScope(run).catch((error: unknown) => {
        testOnly?.onRunError?.(target, error);
        console.error("Delivery work failed", error);
      }).finally(() => testOnly?.onRunEnd?.(target));
      return true;
    },
  };
}
