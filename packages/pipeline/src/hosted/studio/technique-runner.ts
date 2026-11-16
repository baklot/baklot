import { randomBytes } from "node:crypto";
import { recordIdSchema } from "../../../../core/src/studio/common.ts";
import { STUDIO_TECHNIQUE_RUN_FORMAT, validateStudioTechniqueRun, type StudioTechniqueRun } from "../../../../core/src/studio/technique-run.ts";
import { hostedProductionPath, type StateDatabase } from "../production-state.ts";
import type { StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { selectTechnique, studioGuaranteeStatus, type StudioTechniqueAvailability, type StudioTechniqueControls, type StudioTechniqueJob, type StudioTechniqueRegistry, type TechniqueRequirement } from "./techniques.ts";
import type { StudioTechnique } from "../../../../core/src/studio/technique.ts";

export type StudioTechniqueResult = Pick<StudioTechniqueRun, "tools" | "models" | "measurements" | "outputs">;
export interface StudioTechniqueImplementation {
  readonly module: string;
  readonly export: string;
  readonly run: (rt: StudioRuntime, address: StudioAddress, input: { readonly job: StudioTechniqueJob; readonly technique: StudioTechnique; readonly requirements: readonly TechniqueRequirement[] }) => Promise<StudioTechniqueResult>;
}
export interface StudioTechniqueRunJob extends StudioTechniqueJob {
  /** The service supplies these ports. They are never assembled from production text. */
  readonly registry: StudioTechniqueRegistry;
  readonly availability: StudioTechniqueAvailability;
  readonly implementations: Readonly<Record<string, StudioTechniqueImplementation>>;
  readonly controls: StudioTechniqueControls;
}
export type StudioTechniqueRunResult =
  | { readonly kind: "held"; readonly reason: "no_technique"; readonly missing: string; readonly line: string }
  | { readonly kind: "recorded"; readonly run: StudioTechniqueRun; readonly failed: boolean };

export function studioTechniqueRunPath(address: StudioAddress, runId: string): string {
  if (!recordIdSchema.safeParse(runId).success) throw new Error("invalid technique run id");
  return `${hostedProductionPath(address.accountId, address.productionId)}/techniqueRuns/${Buffer.from(runId, "utf8").toString("base64url")}`;
}
export async function readStudioTechniqueRun(db: StateDatabase, address: StudioAddress, runId: string): Promise<StudioTechniqueRun | null> {
  const stored = await db.get<unknown>(studioTechniqueRunPath(address, runId));
  if (stored === null) return null;
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error("invalid technique run record");
  const { format, ...value } = stored as Record<string, unknown>;
  const parsed = validateStudioTechniqueRun(value);
  if (format !== STUDIO_TECHNIQUE_RUN_FORMAT || !parsed.valid || parsed.value.runId !== runId) throw new Error("invalid technique run record");
  return parsed.value;
}
/** A measured guarantee names its declared command and the matching recorded execution. */
function requireMeasurementEvidence(
  measurement: StudioTechniqueRun["measurements"][number],
  checker: { readonly tool: string; readonly command: string },
  registry: StudioTechniqueRegistry,
  tools: StudioTechniqueResult["tools"],
): void {
  if (measurement.tool !== checker.tool || measurement.command !== checker.command || !measurement.argv ||
      !measurement.values || (measurement.status === "passed" && Object.keys(measurement.values).length === 0)) {
    throw new Error(`measurement evidence missing or mismatched: ${measurement.guarantee}`);
  }
  const command = registry.tools.commandsById[`${checker.tool}/${checker.command}`];
  const tool = registry.tools.byId[checker.tool];
  const argv = measurement.argv;
  if (!command || !tool || argv.length !== command.argv.length ||
      !command.argv.every((part, index) => typeof part === "string" ? part === argv[index] : typeof argv[index] === "string" && argv[index]!.length > 0) ||
      !tools.some((record) => record.id === checker.tool && record.version === tool.version &&
        record.argv.length === argv.length && record.argv.every((arg, index) => arg === argv[index]))) {
    throw new Error(`measurement execution missing or mismatched: ${measurement.guarantee}`);
  }
}


/** Selects again for this request; no person or agent chooses the implementation. */
export async function runTechnique(rt: StudioRuntime, address: StudioAddress, job: StudioTechniqueRunJob): Promise<StudioTechniqueRunResult> {
  const choice = await selectTechnique(job, job.registry, job.availability);
  if (choice.kind === "held") return { kind: "held", reason: choice.reason, missing: choice.missing, line: choice.line };
  const declared = choice.technique.implementation;
  const implementation = job.implementations[choice.technique.id];
  if (!declared || !Object.hasOwn(job.implementations, choice.technique.id) || !implementation || implementation.module !== declared.module || implementation.export !== declared.export) {
    throw new Error(`technique implementation not registered: ${choice.technique.id}`);
  }
  const runId = `run_${randomBytes(16).toString("hex")}`;
  const clock = rt.clock ?? Date.now;
  const startedAt = new Date(clock()).toISOString();
  const result = await implementation.run(rt, address, { job, technique: choice.technique, requirements: choice.requirements });
  const measurements = result.measurements.map((measurement) => {
    const guarantee = choice.technique.guarantees.find((entry) => entry.id === measurement.guarantee);
    if (!guarantee) throw new Error(`measurement is not a technique guarantee: ${measurement.guarantee}`);
    if (guarantee.checkedBy.kind === "measurement") requireMeasurementEvidence(measurement, guarantee.checkedBy, job.registry, result.tools);
    return measurement.status === "passed" && studioGuaranteeStatus(guarantee.id, guarantee.checkedBy, job.controls, job.registry.guarantees) === "pending" ? { ...measurement, status: "pending" as const } : measurement;
  });
  for (const guarantee of choice.technique.guarantees) {
    if (!measurements.some((measurement) => measurement.guarantee === guarantee.id)) throw new Error(`technique did not record guarantee ${guarantee.id}`);
  }
  const parsed = validateStudioTechniqueRun({ schemaVersion: 1, runId, techniqueId: choice.technique.id, registryDigest: job.registry.digest,
    requirements: choice.requirements, tools: result.tools, models: result.models, measurements, outputs: result.outputs,
    startedAt, finishedAt: new Date(clock()).toISOString() });
  if (!parsed.valid) throw new Error(`invalid technique run: ${JSON.stringify(parsed.failures)}`);
  await rt.db.transaction(async (tx) => { tx.create(studioTechniqueRunPath(address, runId), { format: STUDIO_TECHNIQUE_RUN_FORMAT, ...parsed.value }); });
  return { kind: "recorded", run: parsed.value, failed: result.measurements.some((measurement) => measurement.status === "failed") };
}
