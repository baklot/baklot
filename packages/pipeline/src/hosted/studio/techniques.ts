import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { studioAgentRolesSchema } from "../../../../core/src/studio/agent-roles.ts";
import { artifactRefSchema, creativeStationSchema, digestSchema, localIdSchema } from "../../../../core/src/studio/common.ts";
import { validateStudioGuarantees, type StudioGuaranteeCheckedBy, type StudioGuaranteeId, type StudioGuarantees } from "../../../../core/src/studio/guarantees.ts";
import { validateStudioTechnique, type StudioTechnique } from "../../../../core/src/studio/technique.ts";
import { studioTechniqueRunSchema, type StudioTechniqueRun } from "../../../../core/src/studio/technique-run.ts";
import type { OperationClass } from "../../../../core/src/operation-classes.ts";
import type { StateTransaction } from "../production-state.ts";
import { studioDigest, type StudioRuntime } from "./contract.ts";
import type { StudioAddress } from "./controller-core.ts";
import { loadStudioToolRegistry, type StudioToolRegistry } from "./tools.ts";

export interface StudioTechniqueRegistry {
  readonly techniques: readonly StudioTechnique[];
  readonly byId: Readonly<Record<string, StudioTechnique>>;
  readonly guarantees: StudioGuarantees;
  readonly roles: readonly string[];
  readonly tools: StudioToolRegistry;
  readonly digest: string;
}
export type TechniqueRequirement = StudioTechniqueRun["requirements"][number];
const seconds = z.number().finite().min(0).max(99999);
const dimension = z.number().int().min(1).max(8192);
const offset = z.number().int().min(0).max(8192);
const decimalSafe = (value: number) => Number.isFinite(value) && Number(value.toFixed(6)) === value;
export const studioMechanicalOperationSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("trim"), startSeconds: seconds, durationSeconds: seconds.positive() }).strict(),
  z.object({ kind: z.literal("speed"), factor: z.number().finite().min(0.5).max(2) }).strict(),
  z.object({ kind: z.literal("crop"), x: offset, y: offset, width: dimension, height: dimension }).strict(),
  z.object({ kind: z.literal("reframe"), x: offset, y: offset, width: dimension, height: dimension, outputWidth: dimension, outputHeight: dimension }).strict(),
  z.object({ kind: z.literal("colour"), brightness: z.number().finite().min(-1).max(1), contrast: z.number().finite().min(0).max(2), saturation: z.number().finite().min(0).max(3) }).strict(),
]).refine((operation) => Object.values(operation).every((value) => typeof value !== "number" || decimalSafe(value)), "at most six decimal places");
export const studioTechniqueMediaRefSchema = artifactRefSchema;
export const studioTechniqueAskSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("mechanical-change"), base: studioTechniqueMediaRefSchema, operation: studioMechanicalOperationSchema }).strict(),
  z.object({ kind: z.literal("turntable"), product: artifactRefSchema, assembly: z.union([z.literal("none"), digestSchema]) }).strict(),
  z.object({ kind: z.literal("mark-place"), surface: studioTechniqueMediaRefSchema, mark: artifactRefSchema, corners: z.tuple([z.tuple([offset, offset]), z.tuple([offset, offset]), z.tuple([offset, offset]), z.tuple([offset, offset])]), brand: z.object({ red: z.number().int().min(0).max(255), green: z.number().int().min(0).max(255), blue: z.number().int().min(0).max(255), tolerance: z.number().int().min(0).max(255) }).strict() }).strict(),
  /** A take the studio made from an approved still, to be checked against it. */
  z.object({ kind: z.literal("shot-from-still"), shotId: localIdSchema, take: artifactRefSchema }).strict(),
  /** A take to make into a seamless loop. */
  z.object({ kind: z.literal("loop"), shotId: localIdSchema, take: artifactRefSchema }).strict(),
  /** A take of a person speaking, and the line and the voice it should speak. */
  z.object({ kind: z.literal("speak-line"), shotId: localIdSchema, take: artifactRefSchema, lineId: localIdSchema, voice: artifactRefSchema }).strict(),
  z.object({ kind: z.literal("intro-compose"), ident: artifactRefSchema, brand: artifactRefSchema }).strict(),
  z.object({ kind: z.literal("time-cut-to-narration") }).strict(),
  z.object({ kind: z.literal("grade-with-a-filter") }).strict(),
  z.object({ kind: z.literal("fit-music-to-picture") }).strict(),
]);
export type StudioTechniqueAsk = z.infer<typeof studioTechniqueAskSchema>;
export type MechanicalFixOperation = z.infer<typeof studioMechanicalOperationSchema>;
export interface StudioTechniqueJob {
  readonly stage: StudioTechnique["stages"][number];
  readonly ask: StudioTechniqueAsk;
  readonly commercial: boolean;
  readonly productHasModel?: boolean;
  readonly showsClientMark?: boolean;
  readonly noteDriven?: boolean;
  readonly requirements?: readonly TechniqueRequirement[];
}
export interface StudioTechniqueBasePublication {
  readonly prepare: () => Promise<{ readonly inputDigest: string; readonly guard: (tx: Pick<StateTransaction, "get">) => Promise<void> }>;
}
export type StudioTechniqueResult = Pick<StudioTechniqueRun, "tools" | "models" | "measurements" | "outputs"> & {
  readonly recheck?: (tx: StateTransaction) => Promise<void>;
};
export interface StudioTechniqueImplementation {
  readonly module: string;
  readonly export: string;
  readonly digest: string;
  readonly run: (rt: StudioRuntime, address: StudioAddress, input: {
    readonly job: StudioTechniqueJob;
    readonly technique: StudioTechnique;
    readonly requirements: readonly TechniqueRequirement[];
    readonly runId: string;
    readonly basePublication: StudioTechniqueBasePublication | null;
    readonly expectedEpoch: string | null;
  }) => Promise<StudioTechniqueResult>;
}
/** The provider lane supplies eligibility and its normalized price, not provider ranking. */
export interface StudioTechniqueAvailability {
  readonly toolAvailable: (toolId: string) => boolean;
  readonly modelPrice: (operationClass: OperationClass, job: StudioTechniqueJob) => Promise<
    { readonly kind: "priced"; readonly totalMicros: number } | { readonly kind: "unavailable"; readonly missing: string }
  >;
}
export interface StudioTechniqueControls {
  readonly isRegistered: (instrument: string) => boolean;
  readonly isArmed: (instrument: string) => boolean;
}
export type StudioTechniqueSelection =
  | { readonly kind: "selected"; readonly technique: StudioTechnique; readonly requirements: readonly TechniqueRequirement[]; readonly priceMicros: number }
  | { readonly kind: "held"; readonly reason: "no_technique"; readonly missing: string; readonly line: string; readonly requirements: readonly TechniqueRequirement[] };

const CONTRACTS = fileURLToPath(new URL("../../../../../contracts/studio/", import.meta.url));
function json(path: string): unknown {
  try { return JSON.parse(readFileSync(path, "utf8")) as unknown; }
  catch (error) { throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`); }
}
function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}
/** A vocabulary binding, when present, is authoritative; only admission enforces still approval. */
function checkerMatches(id: StudioGuaranteeId, checkedBy: StudioGuaranteeCheckedBy, guarantees: StudioGuarantees): boolean {
  if ((checkedBy.kind === "admission") !== (id === "still-approved-first")) return false;
  const expected = guarantees.guarantees[id].checkedBy;
  if (!expected) return true;
  if (expected.kind !== checkedBy.kind) return false;
  switch (expected.kind) {
    case "admission": return true;
    case "instrument": return checkedBy.kind === "instrument" && checkedBy.id === expected.id;
    case "agent": return checkedBy.kind === "agent" && checkedBy.role === expected.role;
    case "measurement": return checkedBy.kind === "measurement" && checkedBy.tool === expected.tool && checkedBy.command === expected.command;
  }
}


/** Validates references even for techniques whose implementation has not shipped. */
export function buildStudioTechniqueRegistry(values: readonly unknown[], guaranteeValue: unknown, tools: StudioToolRegistry, roles: ReadonlySet<string>): StudioTechniqueRegistry {
  const parsedGuarantees = validateStudioGuarantees(guaranteeValue);
  if (!parsedGuarantees.valid) throw new Error(`guarantees: ${JSON.stringify(parsedGuarantees.failures)}`);
  const techniques: StudioTechnique[] = [];
  const byId: Record<string, StudioTechnique> = Object.create(null) as Record<string, StudioTechnique>;
  const checkReference = (checked: StudioGuaranteeCheckedBy, label: string) => {
    if (checked.kind === "measurement" && (!Object.hasOwn(tools.byId, checked.tool) || !Object.hasOwn(tools.commandsById, `${checked.tool}/${checked.command}`))) {
      throw new Error(`${label}: unknown measurement tool or command`);
    }
    if (checked.kind === "agent" && !roles.has(checked.role)) throw new Error(`${label}: unknown role ${checked.role}`);
    // An instrument may be added and armed by its owning lane after this registry.
  };
  for (const [id, guarantee] of Object.entries(parsedGuarantees.value.guarantees)) {
    if (guarantee.checkedBy) {
      checkReference(guarantee.checkedBy, `guarantee ${id}`);
      if (!checkerMatches(id as StudioGuaranteeId, guarantee.checkedBy, parsedGuarantees.value)) throw new Error(`guarantee ${id}: invalid admission checker`);
    }
  }
  for (const value of values) {
    const parsed = validateStudioTechnique(value);
    if (!parsed.valid) throw new Error(`technique: ${JSON.stringify(parsed.failures)}`);
    const technique = parsed.value;
    if (Object.hasOwn(byId, technique.id)) throw new Error(`duplicate technique ${technique.id}`);
    const seen = new Set<string>();
    for (const step of technique.steps) {
      if (step.tool !== null && !Object.hasOwn(tools.byId, step.tool)) throw new Error(`${technique.id}: unknown tool ${step.tool}`);
      if (step.command !== null && (step.tool === null || !Object.hasOwn(tools.commandsById, `${step.tool}/${step.command}`))) throw new Error(`${technique.id}: unknown command ${step.command}`);
      if (technique.implementation !== null && step.tool !== null && step.command === null) throw new Error(`${technique.id}: implemented tool step has no command`);
    }
    if (technique.implementation !== null && technique.kind === "with_model" && !technique.steps.some((step) => step.operationClass !== null)) throw new Error(`${technique.id}: implemented model technique has no model step`);
    for (const guarantee of technique.guarantees) {
      if (seen.has(guarantee.id)) throw new Error(`${technique.id}: duplicate guarantee ${guarantee.id}`);
      seen.add(guarantee.id);
      checkReference(guarantee.checkedBy, `${technique.id}: ${guarantee.id}`);
      if (!checkerMatches(guarantee.id, guarantee.checkedBy, parsedGuarantees.value)) throw new Error(`${technique.id}: ${guarantee.id} checker disagrees with the vocabulary`);
    }
    byId[technique.id] = technique;
    techniques.push(technique);
  }
  techniques.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const guarantees = parsedGuarantees.value;
  const roleIds = [...roles].sort();
  return freeze({ techniques, byId, guarantees, roles: roleIds, tools, digest: studioDigest({ techniques, guarantees, roles: roleIds, tools: tools.tools, commands: tools.commands }) });
}

export function readStudioTechniqueRegistry(directory: string, tools: StudioToolRegistry): StudioTechniqueRegistry {
  const roles = studioAgentRolesSchema.parse(json(join(directory, "agent-roles.json")));
  const techniqueDirectory = join(directory, "techniques");
  const values = readdirSync(techniqueDirectory).filter((name) => name.endsWith(".json")).sort().map((name) => {
    const value = json(join(techniqueDirectory, name));
    const parsed = validateStudioTechnique(value);
    if (!parsed.valid) throw new Error(`${name}: ${JSON.stringify(parsed.failures)}`);
    if (name !== `${parsed.value.id}.json`) throw new Error(`${name}: technique id does not match its file`);
    return value;
  });
  return buildStudioTechniqueRegistry(values, json(join(directory, "guarantees.json")), tools, new Set(Object.keys(roles.roles)));
}
let cached: StudioTechniqueRegistry | undefined;
export function loadStudioTechniqueRegistry(): StudioTechniqueRegistry {
  return (cached ??= readStudioTechniqueRegistry(CONTRACTS, loadStudioToolRegistry()));
}

/** Admission enforces its guarantee; every other guarantee needs its own armed check. */
export function studioGuaranteeStatus(id: StudioGuaranteeId, checkedBy: StudioGuaranteeCheckedBy, controls: StudioTechniqueControls, guarantees: StudioGuarantees): "guaranteed" | "pending" {
  if (!checkerMatches(id, checkedBy, guarantees)) return "pending";
  if (checkedBy.kind === "admission") return "guaranteed";
  const instrument = checkedBy.kind === "instrument" ? checkedBy.id : `technique-${id}`;
  return controls.isRegistered(instrument) && controls.isArmed(instrument) ? "guaranteed" : "pending";
}

/** Derives the binding requirements every time, including any agent additions. */
export function studioTechniqueRequirements(job: StudioTechniqueJob): readonly TechniqueRequirement[] {
  if ((job.stage !== "shared-library" && !creativeStationSchema.safeParse(job.stage).success) || typeof job.commercial !== "boolean" ||
    [job.productHasModel, job.noteDriven, job.showsClientMark].some((flag) => flag !== undefined && typeof flag !== "boolean")) throw new Error("invalid technique job");
  const ask = studioTechniqueAskSchema.safeParse(job.ask);
  if (!ask.success) throw new Error("invalid technique ask");
  const result: TechniqueRequirement[] = [];
  const changesTake = ask.data.kind === "mechanical-change" && /^take\/[A-Za-z0-9][A-Za-z0-9._~-]*\/[1-9][0-9]*$/.test(ask.data.base.artifactId);
  if (job.stage === "takes" && !changesTake) result.push({ guarantee: "still-approved-first", from: { kind: "stage" } });
  if (job.productHasModel) result.push({ guarantee: "product-shape-exact", from: { kind: "contract" } });
  if (job.noteDriven) result.push({ guarantee: "edit-stays-in-place", from: { kind: "note" } });
  if (job.showsClientMark) result.push({ guarantee: "mark-exact", from: { kind: "contract" } });
  const supplied = studioTechniqueRunSchema.shape.requirements.safeParse(job.requirements ?? []);
  if (!supplied.success) throw new Error("invalid technique requirements");
  result.push(...supplied.data);
  return result;
}

export async function selectTechnique(job: StudioTechniqueJob, registry: StudioTechniqueRegistry, availability: StudioTechniqueAvailability): Promise<StudioTechniqueSelection> {
  const requirements = studioTechniqueRequirements(job);
  for (const requirement of requirements) {
    if (requirement.from.kind === "agent" && !registry.roles.includes(requirement.from.role)) throw new Error("unknown agent role");
  }
  const candidates: { technique: StudioTechnique; priceMicros: number }[] = [];
  const covered = new Set<StudioGuaranteeId>();
  let firstMissing: string | null = null;
  let closest: readonly TechniqueRequirement[] | null = null;
  for (const technique of registry.techniques) {
    if (!technique.stages.includes(job.stage) || technique.implementation === null || !technique.implementation.asks.includes(job.ask.kind)) continue;
    const toolIds = new Set(technique.steps.flatMap((step) => step.tool === null ? [] : [step.tool]));
    let unavailable = false;
    for (const id of toolIds) {
      const tool = registry.tools.byId[id];
      if (!tool || !availability.toolAvailable(id) || (job.commercial && (tool.commercialUse.value === "prohibited" || (tool.commercialUse.value === "conditional" && !tool.commercialUse.met)))) {
        firstMissing ??= tool ? `${tool.name} is unavailable for this work.` : `The required tool is unavailable.`;
        unavailable = true;
        break;
      }
    }
    if (unavailable) continue;
    for (const guarantee of technique.guarantees) covered.add(guarantee.id);
    const missingRequirements = requirements.filter((requirement) => !technique.guarantees.some((guarantee) => guarantee.id === requirement.guarantee));
    if (missingRequirements.length > 0) {
      if (closest === null || missingRequirements.length < closest.length) closest = missingRequirements;
      continue;
    }
    let priceMicros = 0;
    for (const step of technique.steps) {
      if (step.operationClass === null) continue;
      const price = await availability.modelPrice(step.operationClass, job);
      if (price.kind === "unavailable") { firstMissing ??= price.missing; unavailable = true; break; }
      if (!Number.isSafeInteger(price.totalMicros) || price.totalMicros < 0 || !Number.isSafeInteger(priceMicros + price.totalMicros)) throw new Error("invalid technique price");
      priceMicros += price.totalMicros;
    }
    if (!unavailable) candidates.push({ technique, priceMicros });
  }
  candidates.sort((a, b) => (a.technique.kind === b.technique.kind ? 0 : a.technique.kind === "tools_only" ? -1 : 1) || a.priceMicros - b.priceMicros || (a.technique.id < b.technique.id ? -1 : a.technique.id > b.technique.id ? 1 : 0));
  const first = candidates[0];
  if (first) return { kind: "selected", ...first, requirements };
  const uncovered = requirements.find((requirement) => !covered.has(requirement.guarantee));
  const missingRequirement = uncovered ?? closest?.[0];
  const missing = missingRequirement ? registry.guarantees.guarantees[missingRequirement.guarantee].says : firstMissing ?? "No implemented technique is available for this work.";
  return { kind: "held", reason: "no_technique", missing, line: `Nothing the studio can use can do this yet: ${missing}`, requirements };
}
