import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPipeline } from "./load.ts";
import type { PipelineSpec, StationSlug } from "./schema.ts";

/**
 * The earlier engine's command line behind each gate. The command line is removed (slice S1) except the commands listed here that remain; a gate
 * with no command is still declared, because the station specs under factories/ name it.
 */
export const GATE_COMMANDS: Readonly<Record<string, readonly string[]>> = {
 plan: [],
 board: [],
 greenlight: [],
 animatic: [],
 screening: [],
 technical: [],
 review: [],
 assembly: [],
 package: [],
} as const;

export const DECLARED_GATES = Object.keys(GATE_COMMANDS) as readonly string[];

export function isDeclaredGate(gate: string): boolean {
 return Object.prototype.hasOwnProperty.call(GATE_COMMANDS, gate);
}

const cachedSpecs = new Map<"film" | "audio", PipelineSpec>();

export function resolveFactoryDir(factory: "film" | "audio"): string {
 const configured = factory === "film" ? process.env.BACKLOT_FACTORY_DIR : undefined;
 if (configured !== undefined) {
  if (!configured.trim()) throw new Error("BACKLOT_FACTORY_DIR must not be empty");
  return resolve(configured);
 }
 const factoryPath = `factories/${factory}`;
 const cwdFactory = resolve(process.cwd(), factoryPath);
 if (existsSync(cwdFactory)) {
  return cwdFactory;
 }
 const relativeFactory = resolve(dirname(fileURLToPath(import.meta.url)), `../../../${factoryPath}`);
 if (existsSync(relativeFactory)) {
  return relativeFactory;
 }
 return cwdFactory;
}

export function getPipelineSpec(factory: "film" | "audio"): PipelineSpec {
 const cached = cachedSpecs.get(factory);
 if (cached) {
  return cached;
 }
 const factoryDir = resolveFactoryDir(factory);
 const res = loadPipeline(factoryDir);
 if (!res.ok) {
  const errorDetails = res.problems
   .map((p) => `${p.file} [${p.field}]: ${p.reason}`)
   .join("; ");
  throw new Error(`Failed to load ${factory} pipeline spec from '${factoryDir}': ${errorDetails}`);
 }
 cachedSpecs.set(factory, res.spec);
 return res.spec;
}

export function getDefaultPipelineSpec(): PipelineSpec {
 return getPipelineSpec("film");
}

export function clearPipelineCache(): void {
 cachedSpecs.clear();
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
