import { randomBytes } from "node:crypto";
import { isAbsolute } from "node:path";
import { digestSchema, recordIdSchema, type ArtifactRef } from "../../../../core/src/studio/common.ts";
import { STUDIO_TECHNIQUE_RUN_FORMAT, validateStudioTechniqueRun, type StudioTechniqueRun } from "../../../../core/src/studio/technique-run.ts";
import { hostedProductionPath, type StateDatabase } from "../production-state.ts";
import { readStudioArtifact } from "./artifact-store.ts";
import { studioArtifactPointerPath, type StudioRuntime } from "./contract.ts";
import { fenceStudioWorkDatabase, sameStudioCommitFence, studioCommitFence, type StudioAddress } from "./controller-core.ts";
import { studioCandidate } from "./evaluation.ts";
import { resolveStudioSelector, studioArtifactInputDigest } from "./graph.ts";
import { loadStageBindingSource } from "./stage-calls.ts";
import { loadStudioStageRegistry } from "./stage-registry.ts";
import { selectTechnique, studioGuaranteeStatus, studioTechniqueAskSchema, type StudioTechniqueAvailability, type StudioTechniqueBasePublication, type StudioTechniqueControls, type StudioTechniqueImplementation, type StudioTechniqueJob, type StudioTechniqueRegistry, type StudioTechniqueResult } from "./techniques.ts";
import { studioMediaInputOptions, studioToolArgvTemplate, studioToolInputCoder } from "./tools.ts";
import { loadStudioPack } from "./pack/load.ts";

export interface StudioTechniqueRunJob extends StudioTechniqueJob {
  /** The service supplies these ports. They are never assembled from production text. */
  readonly registry: StudioTechniqueRegistry;
  readonly availability: StudioTechniqueAvailability;
  readonly implementations?: Readonly<Record<string, StudioTechniqueImplementation>>;
  readonly controls: StudioTechniqueControls;
  /** The work epoch this run was authorized under. A later pause, archive or epoch stops the run before its first tool call. */
  readonly expectedEpoch: string | null;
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
  // A measurement record does not carry its input MIME; accept only an exact
  // profile allowed for this command, without claiming the record binds the MIME.
  const matchesCommand = command && ["image/png", "image/jpeg", "image/webp", "video/mp4", "audio/mp4", "audio/wav", "audio/x-wav", "audio/mpeg", "audio/flac", "audio/x-flac"].some(mediaType => {
    let options: readonly string[] | null;
    try { options = studioMediaInputOptions(command, "input", mediaType); }
    catch { return false; }
    const template = studioToolArgvTemplate(command, [mediaType]);
    return argv.length === template.length && template.every((part, index) => {
      const actual = argv[index];
      if (typeof part === "string") return part === actual;
      if (typeof actual !== "string" || actual.length === 0) return false;
      if (command.tool === "ffmpeg" && command.id === "transcribe-audio" && part.param === "format") {
        const whitelist = options?.indexOf("-format_whitelist") ?? -1;
        return whitelist >= 0 && actual === options?.[whitelist + 1];
      }
      const coder = command.params[part.param]?.kind === "input" ? studioToolInputCoder(command, part.param) : "";
      return coder === "" || (actual.startsWith(coder) && isAbsolute(actual.slice(coder.length)));
    });
  });
  if (!command || !tool || !matchesCommand ||
    !tools.some((record) => record.id === checker.tool && record.version === tool.version &&
      record.argv.length === argv.length && record.argv.every((arg, index) => arg === argv[index]))) {
    throw new Error(`measurement execution missing or mismatched: ${measurement.guarantee}`);
  }
}
/** Old runs remain readable, but only the active implementation and registry make them current. */
export function studioTechniqueRunCurrent(run: StudioTechniqueRun, registry: StudioTechniqueRegistry, implementations: Readonly<Record<string, StudioTechniqueImplementation>>): boolean {
  const declared = registry.byId[run.techniqueId]?.implementation;
  const implementation = Object.hasOwn(implementations, run.techniqueId) ? implementations[run.techniqueId] : undefined;
  return run.registryDigest === registry.digest && run.implementationDigest !== undefined &&
    !!declared && !!implementation && digestSchema.safeParse(implementation.digest).success &&
    implementation.module === declared.module && implementation.export === declared.export && run.implementationDigest === implementation.digest;
}

/** A mechanical base is the current candidate, or the accepted take used by an input stage. */
async function assertMechanicalBase(rt: StudioRuntime, address: StudioAddress, stage: StudioTechniqueJob["stage"], base: ArtifactRef): Promise<string> {
  const match = /^take\/([A-Za-z0-9][A-Za-z0-9._~-]*)\/([1-9][0-9]*)$/.exec(base.artifactId);
  if (!match || (stage !== "takes" && stage !== "cut" && stage !== "picture")) throw new Error("the mechanical base must be a take for this stage");
  const stageInputs: readonly string[] = loadStudioStageRegistry().byId[stage].inputs;
  if (stage !== "takes" && !stageInputs.includes("takes")) throw new Error("the stage does not use takes");
  const source = await loadStageBindingSource(rt.db, address, rt.release);
  const view = await source.productionView();
  const snapshot = view.state.artifacts.get(base.artifactId);
  const current = await readStudioArtifact(rt.db, { ...address, artifactId: base.artifactId });
  if (!snapshot || snapshot.type !== "take" || snapshot.revision !== base.revision || snapshot.digest !== base.digest ||
    !current || current.pointer.type !== "take" || current.pointer.revision !== base.revision || current.pointer.digest !== base.digest || current.content !== null) {
    throw new Error("the technique base is not current");
  }
  const candidate = studioCandidate(view.state, "take", match[1]!);
  if (!candidate.ok || !candidate.current || candidate.artifactId !== base.artifactId || candidate.digest !== base.digest) throw new Error("the take is not the current candidate");
  if (stage !== "takes") {
    const accepted = resolveStudioSelector(view.state, "take/{shotId}@accepted", { shotId: match[1]! });
    if ("unavailable" in accepted || accepted.entries.length !== 1 || accepted.entries[0]!.id !== base.artifactId || accepted.entries[0]!.digest !== base.digest) throw new Error("the take is not currently accepted");
  }
  const inputDigest = studioArtifactInputDigest(view.state, base.artifactId);
  if (!inputDigest.ok) throw new Error(`the take inputs are unavailable: ${inputDigest.reasons.join("; ")}`);
  return inputDigest.digest;
}

/** Selects again for this request; no person or agent chooses the implementation. */
export async function runTechnique(input: StudioRuntime, address: StudioAddress, job: StudioTechniqueRunJob): Promise<StudioTechniqueRunResult> {
  const rt: StudioRuntime = { ...input, db: (await fenceStudioWorkDatabase(input.db, address, job.expectedEpoch)).db };
  const ask = studioTechniqueAskSchema.safeParse(job.ask);
  if (!ask.success) throw new Error("invalid technique ask");
  const checkedJob = { ...job, ask: ask.data };
  let basePublication: StudioTechniqueBasePublication | null = null;
  if (ask.data.kind === "mechanical-change") {
    const base = ask.data.base;
    const startedFence = await studioCommitFence(rt.db, address);
    await assertMechanicalBase(rt, address, job.stage, base);
    if (!sameStudioCommitFence(startedFence, await studioCommitFence(rt.db, address))) throw new Error("the take binding changed during verification");
    basePublication = {
      prepare: async () => {
        const fence = await studioCommitFence(rt.db, address);
        if (!sameStudioCommitFence(startedFence, fence)) throw new Error("the take binding changed during the fix");
        const inputDigest = await assertMechanicalBase(rt, address, job.stage, base);
        if (!sameStudioCommitFence(fence, await studioCommitFence(rt.db, address))) throw new Error("the take binding changed during verification");
        return {
          inputDigest, guard: async (tx) => {
            const pointer = await tx.get<{ revision: number; digest: string }>(studioArtifactPointerPath(address.accountId, address.productionId, base.artifactId));
            if (pointer?.revision !== base.revision || pointer.digest !== base.digest ||
              !sameStudioCommitFence(await studioCommitFence(tx, address), fence)) throw new Error("the take binding changed during the fix");
          }
        };
      }
    };
  }
  const choice = await selectTechnique(checkedJob, job.registry, job.availability);
  if (choice.kind === "held") return { kind: "held", reason: choice.reason, missing: choice.missing, line: choice.line };
  const declared = choice.technique.implementation;
  const implementations = job.implementations ?? loadStudioPack().code.techniques;
  const implementation = implementations[choice.technique.id];
  if (!declared || !Object.hasOwn(implementations, choice.technique.id) || !implementation ||
    implementation.module !== declared.module || implementation.export !== declared.export || !digestSchema.safeParse(implementation.digest).success) {
    throw new Error(`technique implementation not registered: ${choice.technique.id}`);
  }
  const runId = `run_${randomBytes(16).toString("hex")}`;
  const clock = rt.clock ?? Date.now;
  const startedAt = new Date(clock()).toISOString();
  const result = await implementation.run(rt, address, { job: checkedJob, technique: choice.technique, requirements: choice.requirements, runId, basePublication, expectedEpoch: job.expectedEpoch });
  const measurements = result.measurements.map((measurement) => {
    const guarantee = choice.technique.guarantees.find((entry) => entry.id === measurement.guarantee);
    if (!guarantee) throw new Error(`measurement is not a technique guarantee: ${measurement.guarantee}`);
    if (guarantee.checkedBy.kind === "measurement") requireMeasurementEvidence(measurement, guarantee.checkedBy, job.registry, result.tools);
    return measurement.status !== "pending" && studioGuaranteeStatus(guarantee.id, guarantee.checkedBy, job.controls, job.registry.guarantees) === "pending" ? { ...measurement, status: "pending" as const } : measurement;
  });
  for (const guarantee of choice.technique.guarantees) {
    if (!measurements.some((measurement) => measurement.guarantee === guarantee.id)) throw new Error(`technique did not record guarantee ${guarantee.id}`);
  }
  const parsed = validateStudioTechniqueRun({
    schemaVersion: 1, runId, techniqueId: choice.technique.id, registryDigest: job.registry.digest, implementationDigest: implementation.digest,
    requirements: choice.requirements, tools: result.tools, models: result.models, measurements, outputs: result.outputs,
    startedAt, finishedAt: new Date(clock()).toISOString()
  });
  if (!parsed.valid) throw new Error(`invalid technique run: ${JSON.stringify(parsed.failures)}`);
  await rt.db.transaction(async (tx) => {
    await result.recheck?.(tx);
    tx.create(studioTechniqueRunPath(address, runId), { format: STUDIO_TECHNIQUE_RUN_FORMAT, ...parsed.value });
  });
  return { kind: "recorded", run: parsed.value, failed: parsed.value.measurements.some((measurement) => measurement.status === "failed") };
}
