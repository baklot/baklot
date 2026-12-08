import type { StudioPackCode } from "@baklot/pipeline/src/hosted/studio/pack/api.ts";
import { run as grade } from "./grade-with-a-filter.ts";
import { run as music } from "./fit-music-to-picture.ts";
import { run as timing } from "./time-cut-to-narration.ts";

export const techniques: StudioPackCode["techniques"] = {
  "grade-with-a-filter": { module: "checks/techniques/grade-with-a-filter.ts", export: "run", digest: "sha256:02af9a0e81e563aba288b13197e442b8d156bd5fbf301dee261e1f52d8425e9a", run: grade },
  "fit-music-to-picture": { module: "checks/techniques/fit-music-to-picture.ts", export: "run", digest: "sha256:4207b1646369f808ce78052a10e7051cc8f45aaeebc9d8451e36b2a36875607f", run: music },
  "time-cut-to-narration": { module: "checks/techniques/time-cut-to-narration.ts", export: "run", digest: "sha256:60ad6051e76a6ca1618b1a441b7c5b235695dd4e182b60b1611cb6676ee75108", run: timing },
};
