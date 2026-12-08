import { packRoot } from "./pack-link.ts";
import { readPackPipeline } from "./pack/pipeline-spec.ts";
import type { PipelineSpec } from "../../schema.ts";

export function studioPipelineFor(medium: "picture" | "audio"): PipelineSpec {
 return readPackPipeline(packRoot(), medium === "audio" ? "audio" : "film");
}
