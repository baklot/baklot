import type { StudioTechniqueImplementation } from "@baklot/pipeline/src/hosted/studio/techniques.ts";

export const run: StudioTechniqueImplementation["run"] = async (_runtime, _address, { job }) => {
  if (job.ask.kind !== "fit-music-to-picture") throw new Error("Expected a music fitting request");
  return { tools: [], models: [], outputs: [], measurements: [{ guarantee: "music-fits-picture", status: "pending" }] };
};
