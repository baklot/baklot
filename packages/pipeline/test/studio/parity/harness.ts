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
import { buildStudioBindingState } from "../../../src/hosted/studio/binding-state.ts";
import { AUDIO_UNIT, CUT_UNIT, INTENT_UNIT, STUDIO_UNIT_GATES, shotUnit, type StudioBindingState, type StudioUnitRef, type StudioGateBindingResult } from "../../../src/hosted/studio/contract.ts";
import { studioArtifactInputDigest, studioGateBinding } from "../../../src/hosted/studio/graph.ts";
import type { EngineGate } from "../../../../core/src/studio/common.ts";
import {
  declareArtifact,
  declareGate,
  selectorsDeclaring,
  type Declaration,
  type OracleCompileMap,
  type OracleGraph,
  type OracleInput,
} from "./oracle.ts";
import { applyMutation, planMutations, type ParityFixture, type Unperturbable } from "./perturb.ts";
import { PRODUCE_ARTIFACT_IDS, withQualified, type ProduceContext } from "./produce-state.ts";
import { F3_SHOT_IDS } from "../fixtures/produce-production.ts";

const GRAPH_FILE = new URL("../../../../../contracts/studio-dependency-graph.json", import.meta.url);
const COMPILE_MAP_FILE = new URL("../../../../../contracts/studio/plan-compile-map.json", import.meta.url);

export const ORACLE_GRAPH = JSON.parse(readFileSync(GRAPH_FILE, "utf8")) as OracleGraph;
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
};

type Slots = Readonly<Record<string, string>>;
type Outcome = { readonly ok: true; readonly slots: Slots } | { readonly ok: false; readonly reasons: readonly string[] };
type Target = { readonly label: string; readonly declaration: Declaration; readonly evaluate: (state: StudioBindingState) => Outcome };

const GATE_SLOTS = ["artifactDigest", "inputDigest", "rubricDigest", "configDigest", "controlDigest", "implementationDigest"] as const;

/** Runs the parity proof for one fixture against one binding function. */
export function runParity(fixture: ParityFixture, bindingFn: BindingFn = studioGateBinding, artifactFn: ArtifactFn = studioArtifactInputDigest, options: RunOptions = {}): ParityRun {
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

  const plan = planMutations(fixture, options.groups);
  const coverage = new Map<string, { target: string; selector: string; entries: number; movedBy: number }>();
  for (const target of targets) {
    for (const selector of target.declaration.selectors) {
      coverage.set(`${target.label}\u0000${selector.name}`, { target: target.label, selector: selector.name, entries: selector.entries.length, movedBy: 0 });
    }
  }

  const rows: DisagreementRow[] = [];
  for (const mutation of plan.mutations) {
    const next = applyMutation(fixture, mutation);
    const state = buildStudioBindingState({ productionId: fixture.productionId, artifacts: next.artifacts, policy: next.policy, release: next.release });
    for (const target of targets) {
      const before = baseline.get(target.label);
      if (before === undefined) throw new Error(`parity: no baseline for ${target.label}`);
      const { moved, changed } = compareOutcomes(before, target.evaluate(state));
      const names = selectorsDeclaring(target.declaration, mutation.artifact, mutation.pointer);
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
 * the qualified table of the state. `cut/assembly` is not a target: it binds a master, which the baseline does not hold.
 */
function produceTargetsFor(fixture: ParityFixture, oracleInput: OracleInput, bindingFn: BindingFn, artifactFn: ArtifactFn): Target[] {
  const produce: ProduceContext | undefined = fixture.produce;
  if (produce === undefined) return [];
  const units: { label: string; unit: StudioUnitRef; gates: readonly string[]; params: Readonly<Record<string, string>> }[] = [
    ...F3_SHOT_IDS.map((shotId) => ({ label: `shot/${shotId}`, unit: shotUnit(shotId), gates: STUDIO_UNIT_GATES.shot, params: { shotId } })),
    { label: "audio", unit: AUDIO_UNIT, gates: STUDIO_UNIT_GATES.audio, params: {} },
    { label: "cut", unit: CUT_UNIT, gates: ["cut_lock"], params: {} },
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
  const artifactTargets = PRODUCE_ARTIFACT_IDS.map((artifactId): Target => ({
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

