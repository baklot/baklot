import type { StudioTechniqueImplementation } from "@baklot/pipeline/src/hosted/studio/techniques.ts";

export const run: StudioTechniqueImplementation["run"] = async (_runtime, _address, { job }) => {
  if (job.ask.kind !== "time-cut-to-narration") throw new Error("Expected a narration timing request");
  return { tools: [], models: [], outputs: [], measurements: [{ guarantee: "lines-land-on-shots", status: "pending" }] };
};
