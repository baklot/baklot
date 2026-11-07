import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPipeline } from "./load.ts";
import type { PipelineSpec, StationSlug } from "./schema.ts";

export const GATE_COMMANDS: Readonly<Record<string, readonly string[]>> = {
 plan: [
  "packages/cli/src/verbs/gate.ts plan",
  "packages/cli/src/essay-film/run.ts plan",
 ],
 board: ["packages/cli/src/essay-film/run.ts board"],
 greenlight: ["packages/cli/src/essay-film/greenlight.ts"],
 animatic: [
  "packages/cli/src/essay-film/run.ts animatic",
  "packages/cli/src/essay-film/run.ts animatic-score",
  "packages/cli/src/essay-film/run.ts animatic-deliver",
 ],
 screening: ["packages/cli/src/essay-film/screen.ts"],
 technical: ["packages/cli/src/verbs/gate.ts technical"],
 review: ["packages/cli/src/verbs/gate.ts review"],
 assembly: ["packages/cli/src/verbs/gate.ts assembly"],
 package: ["packages/cli/src/verbs/gate.ts package"],
} as const;

export const DECLARED_GATES = Object.keys(GATE_COMMANDS) as readonly string[];

export function isDeclaredGate(gate: string): boolean {
 return Object.prototype.hasOwnProperty.call(GATE_COMMANDS, gate);
}

let cachedDefaultSpec: PipelineSpec | null = null;

export function resolveDefaultFactoryDir(): string {
 const configured = process.env.BACKLOT_FACTORY_DIR;
 if (configured !== undefined) {
  if (!configured.trim()) throw new Error("BACKLOT_FACTORY_DIR must not be empty");
  return resolve(configured);
 }
 // Check relative to cwd
 const cwdFactory = resolve(process.cwd(), "factories/film");
 if (existsSync(cwdFactory)) {
  return cwdFactory;
 }
 // Check relative to this file
 const relativeFactory = resolve(dirname(fileURLToPath(import.meta.url)), "../../../factories/film");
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
