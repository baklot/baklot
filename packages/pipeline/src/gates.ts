import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadPipeline } from "./load.ts";
import type { PipelineSpec, StationSlug } from "./schema.ts";

let cachedDefaultSpec: PipelineSpec | null = null;

export function resolveDefaultFactoryDir(): string {
  // Check relative to cwd
  const cwdFactory = resolve(process.cwd(), "factories/film");
  if (existsSync(cwdFactory)) {
    return cwdFactory;
  }
  // Check relative to this file
  const relativeFactory = resolve(import.meta.dir, "../../../factories/film");
  if (existsSync(relativeFactory)) {
    return relativeFactory;
  }
  return cwdFactory;
}

export function getDefaultPipelineSpec(): PipelineSpec {
  if (cachedDefaultSpec) {
    return cachedDefaultSpec;
  }
  const factoryDir = resolveDefaultFactoryDir();
  const res = loadPipeline(factoryDir);
  if (!res.ok) {
    const errorDetails = res.problems
      .map((p) => `${p.file} [${p.field}]: ${p.reason}`)
      .join("; ");
    throw new Error(`Failed to load default pipeline spec from '${factoryDir}': ${errorDetails}`);
  }
  cachedDefaultSpec = res.spec;
  return res.spec;
}

export function clearPipelineCache(): void {
  cachedDefaultSpec = null;
}

/**
 * Returns the required gates that must pass before a station may close.
 *
 * Derived from the station's frontmatter rather than hardcoded.
 *
 * @param stationSlug The slug of the station (e.g. "intent", "produce", "deliver")
 * @param spec Optional PipelineSpec. If omitted, the default factory spec is used.
 */
export function requiredGates(
  stationSlug: StationSlug | string,
  spec?: PipelineSpec
): readonly string[] {
  const activeSpec = spec ?? getDefaultPipelineSpec();
  const station = activeSpec.stations.find((s) => s.slug === stationSlug);
  return station?.gates ?? [];
}

/**
 * Returns a mapping of all station slugs to their required gates for a pipeline.
 */
export function stationGatesMap(
  spec?: PipelineSpec
): Record<string, readonly string[]> {
  const activeSpec = spec ?? getDefaultPipelineSpec();
  const map: Record<string, readonly string[]> = {};
  for (const station of activeSpec.stations) {
    map[station.slug] = station.gates;
  }
  return map;
}
