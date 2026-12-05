/**
 * The binding parity harness (Phase C1, slice S9). For every perturbation and every covered target it compares what the
 * engine's binding moved with what the oracle declares the target reads. A row is a disagreement: declared but not
 * moved (under-reach), or moved but not declared (over-reach). Coverage: every declared selector with entries must be
 * moved by at least one perturbation, except `series:` selectors, which are listed as not exercised in C1.
 *
 * The binding function is a parameter so the self-test can wrap the engine. The harness reads the two JSON contracts
 * itself and passes them to the oracle, which imports nothing.
 */
import { readFileSync } from "node:fs";
import { composedHouseGraph } from "../../../../core/test/house-pack.ts";
import { buildStudioBindingState } from "../../../src/hosted/studio/binding-state.ts";
import { AUDIO_UNIT, CUT_UNIT, INTENT_UNIT, STUDIO_UNIT_GATES, shotUnit, type StudioBindingState, type StudioUnitRef, type StudioGateBindingResult } from "../../../src/hosted/studio/contract.ts";
import { studioArtifactInputDigest, studioGateBinding } from "../../../src/hosted/studio/graph.ts";
import type { EngineGate } from "../../../../core/src/studio/common.ts";
import {
  declareArtifact,
  declareGate,
  indexDeclaration,
  type DeclarationIndex,
  type Declaration,
  type OracleCompileMap,
  type OracleGraph,
  type OracleInput,
} from "./oracle.ts";
import { applyMutation, planMutations, type MutationPlan, type ParityFixture, type Unperturbable } from "./perturb.ts";
import { withQualified, type ProduceContext } from "./produce-state.ts";

const COMPILE_MAP_FILE = new URL("../../../../../contracts/studio/plan-compile-map.json", import.meta.url);

/** The base graph file joined to the house pack's instrument evidence: the graph the engine runs under the house pack. */
export const ORACLE_GRAPH = composedHouseGraph() as OracleGraph;
export const ORACLE_COMPILE_MAP = JSON.parse(readFileSync(COMPILE_MAP_FILE, "utf8")) as OracleCompileMap;

/** The five film intent gates (DISPATCH section 8, S9). */
export const FILM_GATES: readonly EngineGate[] = ["plan", "board", "greenlight", "animatic", "screening"];

/** The media artifacts C1 reports, besides the production plan. */
const REPORTED_MEDIA = ["board-study", "board", "animatic"];

export type BindingFn = (state: StudioBindingState, unit: StudioUnitRef, gate: EngineGate) => StudioGateBindingResult;

export type ArtifactFn = (
  state: StudioBindingState,
  artifactId: string,
) => { readonly ok: true; readonly digest: string } | { readonly ok: false; readonly reasons: readonly string[] };

export type DisagreementRow = {
  readonly fixture: string;
  readonly target: string;
  readonly input: string;
  readonly declared: "yes" | "no";
  readonly moved: "yes" | "no";
  readonly changed: string;
};

export type CoverageRow = {
  readonly target: string;
  readonly selector: string;
  readonly entries: number;
  readonly movedBy: number;
};

export type ParityRun = {
  readonly fixture: string;
  readonly rows: readonly DisagreementRow[];
  readonly perturbations: number;
  readonly unperturbable: readonly Unperturbable[];
  readonly coverage: readonly CoverageRow[];
};

export type RunOptions = {
  /** Restricts the perturbed leaves to these artifact types or artifact ids, plus "policy", "release" and "media". Undefined perturbs all. */
  readonly groups?: readonly string[];
  /**
   * Takes one of `count` contiguous slices of the plan of `groups`, in plan order. Slices of one plan partition it, so the
   * slices of a group together perturb exactly what the group does. Undefined takes the whole plan.
   */
  readonly slice?: { readonly index: number; readonly count: number };
};

type PlanEntry = { readonly policy: ParityFixture["policy"]; readonly release: ParityFixture["release"]; readonly plans: Map<string, MutationPlan> };
/** The planned mutations per fixture artifact list and group selection: slices of one group plan it once, not once per slice. */
const plansByArtifacts = new WeakMap<ParityFixture["artifacts"], PlanEntry>();

function groupPlanOf(fixture: ParityFixture, groups: readonly string[] | undefined): MutationPlan {
  let entry = plansByArtifacts.get(fixture.artifacts);
  if (entry === undefined || entry.policy !== fixture.policy || entry.release !== fixture.release) {
    entry = { policy: fixture.policy, release: fixture.release, plans: new Map() };
    plansByArtifacts.set(fixture.artifacts, entry);
  }
  const key = `${fixture.sampled ? "sampled" : "full"}|${groups === undefined ? "*" : groups.join(",")}`;
  const held = entry.plans.get(key);
  if (held !== undefined) return held;
  const plan = planMutations(fixture, groups === undefined ? undefined : [...groups]);
  entry.plans.set(key, plan);
  return plan;
}

/**
 * The mutations one run perturbs (see RunOptions). The unperturbable leaves of the groups are reported by slice 0 only, so
 * merging the slices of a group does not repeat them.
 */
export function planForRun(fixture: ParityFixture, options: RunOptions = {}): MutationPlan {
  const plan = groupPlanOf(fixture, options.groups);
  if (options.slice === undefined) return plan;
  const { index, count } = options.slice;
  if (!Number.isInteger(index) || !Number.isInteger(count) || count < 1 || index < 0 || index >= count) throw new Error(`parity: slice ${index} of ${count} is not a slice`);
  const total = plan.mutations.length;
  return {
    mutations: plan.mutations.slice(Math.floor((index * total) / count), Math.floor(((index + 1) * total) / count)),
    unperturbable: index === 0 ? plan.unperturbable : [],
  };
}

type Slots = Readonly<Record<string, string>>;
type Outcome = { readonly ok: true; readonly slots: Slots } | { readonly ok: false; readonly reasons: readonly string[] };
type Target = { readonly label: string; readonly declaration: Declaration; readonly evaluate: (state: StudioBindingState) => Outcome };

const GATE_SLOTS = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const;

type Prepared = {
  readonly checks: readonly { readonly target: Target; readonly index: DeclarationIndex }[];
  readonly baseline: ReadonlyMap<string, Outcome>;
};
type PreparedEntry = {
  readonly productionId: string;
  readonly policy: ParityFixture["policy"];
  readonly release: ParityFixture["release"];
  readonly produce: ParityFixture["produce"];
  readonly bindingFn: BindingFn;
  readonly artifactFn: ArtifactFn;
  readonly prepared: Prepared;
};

/**
 * The per-fixture work every run of one fixture shares: the oracle's declarations, the engine's baseline, and each target's
 * declaration index. A split parity suite runs the same fixture in many tests, so this is built once per fixture and binding
 * function, and reused by every run of it. Keyed by the artifact list, then checked against the other inputs it was built from.
 */
const preparedByArtifacts = new WeakMap<ParityFixture["artifacts"], PreparedEntry>();

function preparedFor(fixture: ParityFixture, bindingFn: BindingFn, artifactFn: ArtifactFn): Prepared {
  const held = preparedByArtifacts.get(fixture.artifacts);
  if (held !== undefined && held.productionId === fixture.productionId && held.policy === fixture.policy && held.release === fixture.release && held.produce === fixture.produce && held.bindingFn === bindingFn && held.artifactFn === artifactFn) {
    return held.prepared;
  }
  const oracleInput: OracleInput = {
    graph: ORACLE_GRAPH,
    compileMap: ORACLE_COMPILE_MAP,
    artifacts: fixture.artifacts.map((artifact) => ({ artifactId: artifact.artifactId, type: artifact.type, content: artifact.content })),
    policy: fixture.policy,
    release: fixture.release,
  };
  const baseState = buildStudioBindingState({ productionId: fixture.productionId, artifacts: fixture.artifacts, policy: fixture.policy, release: fixture.release });
  const targets = targetsFor(fixture, oracleInput, bindingFn, artifactFn);
  const baseline = new Map<string, Outcome>();
  for (const target of targets) {
    const outcome = target.evaluate(baseState);
    if (!outcome.ok) throw new Error(`parity baseline does not bind ${target.label}: ${outcome.reasons.join("; ")}`);
    baseline.set(target.label, outcome);
  }
  const prepared: Prepared = { checks: targets.map((target) => ({ target, index: indexDeclaration(target.declaration) })), baseline };
  preparedByArtifacts.set(fixture.artifacts, { productionId: fixture.productionId, policy: fixture.policy, release: fixture.release, produce: fixture.produce, bindingFn, artifactFn, prepared });
  return prepared;
}

/** Runs the parity proof for one fixture against one binding function. */
export function runParity(fixture: ParityFixture, bindingFn: BindingFn = studioGateBinding, artifactFn: ArtifactFn = studioArtifactInputDigest, options: RunOptions = {}): ParityRun {
  const { checks, baseline } = preparedFor(fixture, bindingFn, artifactFn);
  const plan = planForRun(fixture, options);
  const coverage = new Map<string, { target: string; selector: string; entries: number; movedBy: number }>();
  for (const { target } of checks) {
    for (const selector of target.declaration.selectors) {
      coverage.set(`${target.label}\u0000${selector.name}`, { target: target.label, selector: selector.name, entries: selector.entries.length, movedBy: 0 });
    }
  }

  const rows: DisagreementRow[] = [];
  for (const mutation of plan.mutations) {
    const next = applyMutation(fixture, mutation);
    const state = buildStudioBindingState({ productionId: fixture.productionId, artifacts: next.artifacts, policy: next.policy, release: next.release });
    const replacement = mutation.kind === "document" ? next.artifacts.find((artifact) => artifact.artifactId === mutation.artifact) : undefined;
    for (const { target, index } of checks) {
      const before = baseline.get(target.label);
      if (before === undefined) throw new Error(`parity: no baseline for ${target.label}`);
      const { moved, changed } = compareOutcomes(before, target.evaluate(state));
      const names = index.namesFor(mutation.artifact, mutation.pointer, replacement);
      if (moved) {
        for (const name of names) {
          const entry = coverage.get(`${target.label}\u0000${name}`);
          if (entry !== undefined) coverage.set(`${target.label}\u0000${name}`, { ...entry, movedBy: entry.movedBy + 1 });
        }
      }
      if ((names.length > 0) !== moved) {
        rows.push({
          fixture: fixture.name,
          target: target.label,
          input: `${mutation.artifact}:${mutation.pointer}`,
          declared: names.length > 0 ? "yes" : "no",
          moved: moved ? "yes" : "no",
          changed: moved ? changed : "-",
        });
      }
    }
  }
  return { fixture: fixture.name, rows, perturbations: plan.mutations.length, unperturbable: plan.unperturbable, coverage: [...coverage.values()] };
}

/** Joins runs of one fixture (the same fixture split by document type): rows concatenate, coverage counts add. */
export function mergeRuns(runs: readonly ParityRun[]): ParityRun {
  const merged = new Map<string, CoverageRow>();
  for (const run of runs) {
    for (const row of run.coverage) {
      const key = `${row.target}\u0000${row.selector}`;
      const prior = merged.get(key);
      merged.set(key, { target: row.target, selector: row.selector, entries: row.entries, movedBy: (prior?.movedBy ?? 0) + row.movedBy });
    }
  }
  return {
    fixture: runs[0]?.fixture ?? "",
    rows: runs.flatMap((run) => run.rows),
    perturbations: runs.reduce((sum, run) => sum + run.perturbations, 0),
    unperturbable: runs.flatMap((run) => run.unperturbable),
    coverage: [...merged.values()],
  };
}

/** Declared selectors with entries that no perturbation moved. A `series:` selector is not exercised in C1 and is not a gap. */
export function coverageGaps(run: ParityRun): CoverageRow[] {
  return run.coverage.filter((row) => row.entries > 0 && row.movedBy === 0 && !row.selector.startsWith("series:"));
}

/** Throws with the full list of disagreements: one row per disagreement, then the same rows as JSON. */
export function expectNoDisagreements(run: ParityRun): void {
  if (run.rows.length === 0) return;
  throw new Error(formatDisagreements(run.rows));
}

export function formatDisagreements(rows: readonly DisagreementRow[]): string {
  const header = ["fixture", "target", "input", "declared", "moved", "changed"];
  const table = [header, ...rows.map((row) => [row.fixture, row.target, row.input, row.declared, row.moved, row.changed])];
  const widths = header.map((_, column) => Math.max(...table.map((line) => (line[column] ?? "").length)));
  const lines = table.map((line) => line.map((cell, column) => cell.padEnd(widths[column] ?? 0)).join("  ").trimEnd());
  return [`binding parity: ${rows.length} disagreements`, ...lines, JSON.stringify(rows, null, 2)].join("\n");
}

function targetsFor(fixture: ParityFixture, oracleInput: OracleInput, bindingFn: BindingFn, artifactFn: ArtifactFn): Target[] {
  const gates: Target[] = FILM_GATES.map((gate) => ({
    label: `intent/${gate}`,
    declaration: declareGate(oracleInput, "intent", gate),
    evaluate: (state) => {
      const result = bindingFn(state, INTENT_UNIT, gate);
      if (!result.ok) return { ok: false, reasons: result.reasons };
      const slots: Record<string, string> = {};
      for (const slot of GATE_SLOTS) slots[slot] = result.binding[slot];
      return { ok: true, slots };
    },
  }));
  const artifactIds = ["production-plan", ...fixture.artifacts.filter((artifact) => REPORTED_MEDIA.includes(artifact.type)).map((artifact) => artifact.artifactId)];
  const artifacts: Target[] = artifactIds.map((artifactId) => ({
    label: `artifact ${artifactId}`,
    declaration: declareArtifact(oracleInput, artifactId),
    evaluate: (state) => {
      const result = artifactFn(state, artifactId);
      return result.ok ? { ok: true, slots: { inputDigest: result.digest } } : { ok: false, reasons: result.reasons };
    },
  }));
  return [...gates, ...artifacts, ...produceTargetsFor(fixture, oracleInput, bindingFn, artifactFn)];
}

/**
 * The produce targets of a fixture with a produce context (S9): each produce gate, and each produce artifact, read under
 * the qualified table of the state. `cut/assembly` binds the masters the baseline writes after the cut lock.
 */
function produceTargetsFor(fixture: ParityFixture, oracleInput: OracleInput, bindingFn: BindingFn, artifactFn: ArtifactFn): Target[] {
  const produce: ProduceContext | undefined = fixture.produce;
  if (produce === undefined) return [];
  const units: { label: string; unit: StudioUnitRef; gates: readonly string[]; params: Readonly<Record<string, string>> }[] = [
    ...produce.shots.map((shotId) => ({ label: `shot/${shotId}`, unit: shotUnit(shotId), gates: STUDIO_UNIT_GATES.shot, params: { shotId } })),
    { label: "audio", unit: AUDIO_UNIT, gates: STUDIO_UNIT_GATES.audio, params: {} },
    { label: "cut", unit: CUT_UNIT, gates: STUDIO_UNIT_GATES.cut, params: {} },
  ];
  const gateTargets = units.flatMap((item) =>
    item.gates.map((gate): Target => ({
      label: `${item.label}/${gate}`,
      declaration: declareGate(oracleInput, item.unit.kind, gate, item.params),
      evaluate: (state) => {
        const result = bindingFn(withQualified(state, produce), item.unit, gate as EngineGate);
        if (!result.ok) return { ok: false, reasons: result.reasons };
        const slots: Record<string, string> = {};
        for (const slot of GATE_SLOTS) slots[slot] = result.binding[slot];
        return { ok: true, slots };
      },
    })),
  );
  const artifactTargets = produce.artifactIds.map((artifactId): Target => ({
    label: `artifact ${artifactId}`,
    declaration: declareArtifact(oracleInput, artifactId),
    evaluate: (state) => {
      const result = artifactFn(withQualified(state, produce), artifactId);
      return result.ok ? { ok: true, slots: { inputDigest: result.digest } } : { ok: false, reasons: result.reasons };
    },
  }));
  return [...gateTargets, ...artifactTargets];
}

function compareOutcomes(before: Outcome, after: Outcome): { moved: boolean; changed: string } {
  if (!before.ok) return { moved: false, changed: "-" };
  if (!after.ok) return { moved: true, changed: "unavailable" };
  const changed = Object.keys(before.slots).filter((slot) => before.slots[slot] !== after.slots[slot]);
  return { moved: changed.length > 0, changed: changed.join(",") || "-" };
}

