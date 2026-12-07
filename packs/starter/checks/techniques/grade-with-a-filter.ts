import type { StudioTechniqueImplementation } from "@baklot/pipeline/src/hosted/studio/techniques.ts";

export const run: StudioTechniqueImplementation["run"] = async (_runtime, _address, { job }) => {
  if (job.ask.kind !== "grade-with-a-filter") throw new Error("Expected a grade request");
  return { tools: [], models: [], outputs: [], measurements: [{ guarantee: "one-filter-every-shot", status: "pending" }] };
};
