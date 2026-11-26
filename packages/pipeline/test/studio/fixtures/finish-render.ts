import { runStudioEditorialRender, type StudioEditorialRenderRun, type StudioEditorialRenderRuntime } from "../../../src/hosted/studio/editorial/renders.ts";
import type { StudioAddress } from "../../../src/hosted/studio/controller-core.ts";

/** The renderer gives a record this many attempts: the claim after the last one fails the record without running. */
const ATTEMPTS = 3;

/**
 * Runs one render to its end the way the job port does. A run that answers `retry` has put the record back on the queue,
 * so the next run is the next attempt; any other answer but `finished` ends the loop. A render that does not finish fails
 * with what every run answered, so a failure names its cause and is never mistaken for a pass.
 */
export async function finishEditorialRender(render: StudioEditorialRenderRuntime, address: StudioAddress, renderId: string, runner: string): Promise<StudioEditorialRenderRun> {
  const answers: string[] = [];
  for (let attempt = 1; attempt <= ATTEMPTS; attempt++) {
    const run = await runStudioEditorialRender(render, address, renderId, { runner: `${runner}-${attempt}` });
    answers.push(run.detail === undefined ? run.disposition : `${run.disposition} (${run.detail})`);
    if (run.disposition === "retry") console.error(`render ${renderId} attempt ${attempt} answered retry: ${run.detail ?? "no detail"}`);
    if (run.disposition === "finished") return run;
    if (run.disposition !== "retry") break;
  }
  throw new Error(`the render ${renderId} did not finish: ${answers.join("; ")}`);
}
