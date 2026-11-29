import { getPipelineSpec } from "../../gates.ts";
import type { PipelineSpec } from "../../schema.ts";

export function studioPipelineFor(medium: "picture" | "audio"): PipelineSpec {
 return getPipelineSpec(medium === "audio" ? "audio" : "film");
}
