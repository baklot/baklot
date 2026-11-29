import { basename, isAbsolute } from "node:path";
import { validateStudioRenderJob, validateStudioRenderOutcome } from "../../../../core/src/studio/render-job.ts";
import type { StudioRenderJob, StudioRenderOutcome, StudioToolGrantGuard, StudioToolOutputOwner } from "./agent-ports.ts";
import type { StudioRuntime } from "./contract.ts";
import { fenceStudioWorkDatabase, type StudioAddress } from "./controller-core.ts";
import { studioProductionGraphInputs } from "./l-prod-graphs.ts";
import { loadStudioToolRegistry, studioMediaInputOptions, studioRepeatedInput, studioRepeatedInputName, studioToolArgvTemplate, studioToolInputCoder, studioToolOutputSuffix } from "./tools.ts";
import { assertStudioWorkActive } from "./resume-hold.ts";

const GRAPH_COMMANDS: Readonly<Record<string, true>> = {
  "reel-picture-segment": true, "reel-picture-join": true, "reel-audio-segment": true, "reel-audio-join": true,
  "loop-palindrome": true, "loop-seam": true, "audio-envelope": true, "still-hold": true, "source-conform": true,
};

/** Accept only the receipt for the exact profiled job sent to the owner-scoped port. */
export async function runStudioRenderJob(
  rt: Pick<StudioRuntime, "db" | "tools">, address: StudioAddress, job: StudioRenderJob, owner: StudioToolOutputOwner, expectedEpoch: string | null, guard?: StudioToolGrantGuard,
): Promise<StudioRenderOutcome> {
  const fenced = await fenceStudioWorkDatabase(rt.db, address, expectedEpoch);
  if (!rt.tools) throw new Error("the render worker is unavailable");
  const registry = loadStudioToolRegistry();
  const parsed = validateStudioRenderJob(job, registry.commands);
  if (!parsed.valid) throw new Error("invalid render job");
  const command = registry.commandsById[job.command];
  if (!command || command.params.input?.kind !== "input" || typeof job.params.input !== "string") throw new Error("the render command has no media profile");
  const inputName = job.params.input;
  const repeated = studioRepeatedInput(command);
  const format = typeof job.params.format === "string" ? job.params.format : undefined;
  const names = new Set(job.inputs.map(input => input.name));
  if (names.size !== job.inputs.length) throw new Error("invalid render input bindings");
  let mediaTypes: readonly (string | undefined)[];
  if (repeated) {
    if (inputName !== repeated.name || job.inputs.length < repeated.min || job.inputs.length > repeated.max) throw new Error("invalid render input bindings");
    mediaTypes = job.inputs.map((_, index) => job.inputs.find(input => input.name === studioRepeatedInputName(repeated.name, index))?.mediaType);
  } else if (inputName.includes("%")) {
    if (!/^([^%]*)%d([^%]*)$/.test(inputName) || job.inputs.length < 1 || job.inputs.length > 16 ||
      job.inputs.some((_, index) => !names.has(studioRepeatedInputName(inputName, index)))) throw new Error("invalid render input bindings");
    const mediaType = job.inputs[0]?.mediaType;
    if (job.inputs.some(input => input.mediaType !== mediaType)) throw new Error("input sequence media types differ");
    mediaTypes = [mediaType];
  } else {
    if (job.inputs.length !== 1 || !names.has(inputName)) throw new Error("invalid render input bindings");
    mediaTypes = [job.inputs[0]?.mediaType];
  }
  for (const mediaType of mediaTypes) {
    if (studioMediaInputOptions(command, "input", mediaType, format) === null) throw new Error("the render command has no media profile");
  }
  if (command.tool === "ffmpeg" && Object.hasOwn(GRAPH_COMMANDS, command.id)) {
    const graph = job.params.graph;
    if (typeof graph !== "string" || studioProductionGraphInputs(command.id, graph) !== (repeated ? job.inputs.length : 1)) {
      throw new Error("unsafe filter parameter: graph");
    }
  }
  const template = studioToolArgvTemplate(command, mediaTypes, format);
  const expectedNames = Object.entries(command.params).filter(([, param]) => param.kind === "output")
    .map(([name]) => `${job.params[name]}${studioToolOutputSuffix(command, name)}`).sort();
  if (new Set(expectedNames).size !== expectedNames.length) throw new Error("invalid render output bindings");
  await assertStudioWorkActive(fenced.db, address, expectedEpoch);
  const outcome = await rt.tools.run(address, job, owner, expectedEpoch, guard);
  if (!validateStudioRenderOutcome(outcome).valid || outcome.jobId !== job.jobId || outcome.status !== "ok" || outcome.reason !== null ||
    outcome.tool.id !== command.tool || outcome.tool.version !== registry.byId[command.tool]?.version) throw new Error("the render outcome does not match the command");
  const actualNames = outcome.outputs.map(output => output.name).sort();
  if (JSON.stringify(actualNames) !== JSON.stringify(expectedNames) || new Set(actualNames).size !== actualNames.length ||
    outcome.outputs.some(output => output.mediaType !== (output.name.endsWith(".mp4") ? "video/mp4" : output.name.endsWith(".m4a") ? "audio/mp4" : output.name.endsWith(".png") ? "image/png" : null))) {
    throw new Error("the render outputs do not match the command");
  }
  if (outcome.argv.length !== template.length || template.some((part, index) => {
    const actual = outcome.argv[index]!;
    if (typeof part === "string") return part !== actual;
    const rule = command.params[part.param];
    if (!rule) return true;
    const value = part.file === undefined ? String(job.params[part.param]) : repeated ? studioRepeatedInputName(repeated.name, part.file) : "";
    if (rule.kind !== "input" && rule.kind !== "output") return actual !== value;
    const coder = rule.kind === "input" ? studioToolInputCoder(command, part.param) : "";
    const path = actual.startsWith(coder) ? actual.slice(coder.length) : "";
    return !isAbsolute(path) || basename(path) !== value;
  })) throw new Error("the render argv does not match the command");
  return outcome;
}
