import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { PipelineSpec } from "../../../schema.ts";

const text = z.string().min(1);
const station = z.object({ slug: z.enum(["intent", "produce", "deliver"]), label: text, description: text, kills: text, lockedArtifact: text, inputs: z.array(text), workers: z.array(text).min(3), reviewers: z.array(text), gates: z.array(text), body: z.string().optional() }).strict();
const pipeline = z.object({ id: text, description: text, defaultRubricPack: text, scaleGuidance: z.object({ spot: text, episode: text, feature: text }).strict(), stations: z.array(station).length(3) }).strict();

export function readPackPipeline(root: string, id: "film" | "audio"): PipelineSpec {
 const path = join(root, "content", "pipeline", `${id}.json`);
 let value: unknown;
 try { value = JSON.parse(readFileSync(path, "utf8")); }
 catch { throw new Error(`pipeline ${id} is missing or invalid`); }
 const parsed = pipeline.safeParse(value);
 if (!parsed.success || parsed.data.id !== id || parsed.data.stations.some((s, i) => s.slug !== ["intent", "produce", "deliver"][i])) throw new Error(`pipeline ${id} is invalid`);
 return parsed.data;
}
