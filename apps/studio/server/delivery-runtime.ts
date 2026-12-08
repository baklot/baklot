import type { IsolatedMediaClient } from "../../../packages/bridge/src/isolated-media.ts";
import type { StudioGateRelease } from "../../../packages/core/src/studio/gate-release.ts";
import type { StateDatabase } from "../../../packages/pipeline/src/hosted/production-state.ts";
import type { StudioRuntime } from "../../../packages/pipeline/src/hosted/studio/contract.ts";
import type { StudioMasterTool } from "../../../packages/pipeline/src/hosted/studio/delivery-ports.ts";
import type { StudioMediaRuntime, StudioMediaStore } from "../../../packages/pipeline/src/hosted/studio/media-ports.ts";
import { STUDIO_GATE_RELEASE } from "../../../packages/pipeline/src/hosted/studio/release-data.ts";
import { studioWorkerRuntimeOf } from "./app.ts";
import { STUDIO_MAX_CLOCK_SKEW_MS } from "./clock.ts";
import type { StudioClock } from "./deps.ts";
import { localMediaJobs } from "./media-jobs.ts";
import { isolatedReviewMediaTool } from "./media-tool.ts";
import { studioMeasurePortOf } from "./measure-port.ts";
import { studioModelPortOf } from "./model-port.ts";

/**
 * The shared runtime of the delivery job. The job entry, its local launcher and the deployed canary build it here, so no
 * module imports the entry that imports it.
 */

/** The master tool over a media runtime's decoder client, or null where that runtime cannot reach the worker. */
export function studioMasterToolOf(media: StudioMediaRuntime): StudioMasterTool | null {
  const tool = media.tool;
  if (tool === null || tool === undefined || tool.master === undefined) return null;
  return { master: (input, out) => tool.master!(input, out) };
}

/** The delivery job has a review runner in its own process and no cloud launcher or signing capability. */
export function studioDeliveryJobRuntimeOf(input: {
  readonly db: StateDatabase; readonly clock: StudioClock; readonly store: StudioMediaStore; readonly client: IsolatedMediaClient;
  readonly track: (run: Promise<unknown>) => void; readonly release?: StudioGateRelease;
}): StudioRuntime {
  const tool = isolatedReviewMediaTool(input.client, input.store);
  const measure = studioMeasurePortOf({ db: input.db, media: input.store, worker: input.client,
    model: { port: studioModelPortOf((request, init) => fetch(request, init)), keys: async () => null }, offers: () => [],
    clock: () => input.clock.now(), maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS });
  const jobs = localMediaJobs({ db: input.db, maxClockSkewMs: STUDIO_MAX_CLOCK_SKEW_MS, media: { store: input.store, tool } }, undefined, input.track);
  const media = { store: input.store, tool, jobs, measure, notify: async () => undefined };
  const delivery = { signer: null, jobs: { start: async () => false }, tool: studioMasterToolOf(media) };
  return { ...studioWorkerRuntimeOf({ db: input.db, clock: input.clock, media, measure, delivery }), release: input.release ?? STUDIO_GATE_RELEASE() };
}
