import type { StudioEditorialMediaFacts } from "../../../../../core/src/studio/editorial-render.ts";
import type { StudioTechniqueRun } from "../../../../../core/src/studio/technique-run.ts";
import type { StudioRuntime } from "../contract.ts";
import type { StudioAddress } from "../controller-core.ts";
import type { StudioTimingSheet } from "../techniques/time-cut-to-narration.ts";
import { readEditorialRender } from "./render-read.ts";

/** Preserve the worker's recorded probe argv and the exact facts used by the timing sheet. */
export async function timingProbeMeasurements(rt: StudioRuntime, address: StudioAddress, timing: StudioTimingSheet, facts: ReadonlyMap<string, StudioEditorialMediaFacts>): Promise<StudioTechniqueRun["measurements"]> {
  const status = timing.ok ? "pending" as const : "failed" as const;
  const renderIds = [...new Set([...facts.values()].map((fact) => fact.renderId))];
  const records = await Promise.all(renderIds.map((id) => readEditorialRender(rt.db, address, id)));
  const renders = new Map(renderIds.map((id, index) => [id, records[index]]));
  return [...facts.values()].map((fact) => {
    const render = renders.get(fact.renderId);
    const probe = render?.state === "finished" ? render.outcome?.measurements.find((item) => item.id === "probe" && item.input === fact.digest) : undefined;
    if (!probe) throw new Error(`the recorded probe command for ${fact.digest} is unavailable`);
    return {
      guarantee: "lines-land-on-shots" as const, tool: "ffprobe", command: probe.command, argv: probe.argv,
      values: { inputDigest: fact.digest, renderId: fact.renderId, frames: fact.frames, rate: fact.rate,
        durationSeconds: fact.durationSeconds, timing, probe: probe.values }, status,
    };
  });
}
