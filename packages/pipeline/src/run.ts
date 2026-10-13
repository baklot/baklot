import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { ORDERED_STATION_SLUGS, type PipelineSpec, type StationSlug } from "./schema.ts";

export type BeatKind = "make" | "challenge" | "resolve";
export type RunGateStatus = "pass" | "fail" | "env_blocked";
export type StationRunStatus = "pending" | "active" | "locked";

export interface UnitBeat {
  readonly kind: BeatKind;
  readonly worker: string;
  readonly note: string;
  readonly at: string;
}

export interface UnitRunState {
  readonly id: string;
  readonly outputs: readonly string[];
  readonly requiredGates: readonly string[];
  readonly beats: readonly UnitBeat[];
  readonly gates: Readonly<Record<string, { readonly status: RunGateStatus; readonly detail: string }>>;
}

export interface StationRunState {
  readonly slug: StationSlug;
  readonly status: StationRunStatus;
  readonly units: readonly UnitRunState[];
  readonly lockedAt: string | null;
}

export interface BacklotRunState {
  readonly schemaVersion: 1;
  readonly id: string;
  readonly pipelineId: string;
  readonly status: "active" | "completed";
  readonly activeStationIndex: number;
  readonly stations: readonly StationRunState[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

export class BacklotRunError extends Error {
  constructor(
    readonly file: string,
    readonly field: string,
    readonly reason: string,
  ) {
    super(`[${file}] field "${field}": ${reason}`);
    this.name = "BacklotRunError";
  }
}

export function createRun(runDir: string, id: string, pipeline: PipelineSpec): BacklotRunState {
  if (pipeline.stations.length !== ORDERED_STATION_SLUGS.length) {
    throw new BacklotRunError(runFile(runDir), "stations", `expected ${ORDERED_STATION_SLUGS.length} stations, found ${pipeline.stations.length}`);
  }
  fs.mkdirSync(runDir, { recursive: true });
  const now = new Date().toISOString();
  const state: BacklotRunState = {
    schemaVersion: 1,
    id,
    pipelineId: pipeline.id,
    status: "active",
    activeStationIndex: 0,
    stations: pipeline.stations.map((s, i) => ({ slug: s.slug, status: i === 0 ? "active" : "pending", units: [], lockedAt: null })),
    createdAt: now,
    updatedAt: now,
  };
  writeState(runDir, state);
  return state;
}

export function readRun(runDir: string): BacklotRunState {
  const file = runFile(runDir);
  if (!fs.existsSync(file)) throw new BacklotRunError(file, "file", "run state not found");
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file, "utf8")); }
  catch (error) { throw new BacklotRunError(file, "json", `invalid JSON: ${error instanceof Error ? error.message : String(error)}`); }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new BacklotRunError(file, "root", "expected object");
  const state = parsed as Partial<BacklotRunState>;
  if (state.schemaVersion !== 1) throw new BacklotRunError(file, "schemaVersion", `expected 1, found ${String(state.schemaVersion)}`);
  if (!Array.isArray(state.stations) || state.stations.length !== ORDERED_STATION_SLUGS.length) throw new BacklotRunError(file, "stations", `expected ${ORDERED_STATION_SLUGS.length} station states`);
  if (typeof state.activeStationIndex !== "number" || state.activeStationIndex < 0 || state.activeStationIndex >= ORDERED_STATION_SLUGS.length) throw new BacklotRunError(file, "activeStationIndex", `expected integer 0 through ${ORDERED_STATION_SLUGS.length - 1}`);
  return state as BacklotRunState;
}

export function currentStation(state: BacklotRunState): StationRunState {
  const station = state.stations[state.activeStationIndex];
  if (!station) throw new BacklotRunError("run.json", "activeStationIndex", "does not resolve a station");
  return station;
}

export function createUnit(runDir: string, id: string, outputs: readonly string[], requiredGates?: readonly string[]): BacklotRunState {
  const state = readRun(runDir);
  const station = currentStation(state);
  if (station.status !== "active") throw new BacklotRunError(runFile(runDir), "station.status", `${station.slug} is not active`);
  if (station.units.some((u) => u.id === id)) throw new BacklotRunError(runFile(runDir), "unit.id", `duplicate unit ${id}`);
  const next = replaceStation(state, state.activeStationIndex, { ...station, units: [...station.units, { id, outputs, requiredGates: requiredGates ?? [], beats: [], gates: {} }] });
  writeState(runDir, next);
  return next;
}

export function recordBeat(runDir: string, unitId: string, kind: BeatKind, worker: string, note: string): BacklotRunState {
  const state = readRun(runDir);
  const station = currentStation(state);
  const unitIndex = station.units.findIndex((u) => u.id === unitId);
  const unit = station.units[unitIndex];
  if (!unit) throw new BacklotRunError(runFile(runDir), "unit", `unknown unit ${unitId}`);
  const expected: BeatKind[] = ["make", "challenge", "resolve"];
  const nextKind = expected[unit.beats.length];
  if (!nextKind) throw new BacklotRunError(runFile(runDir), "beats", `unit ${unitId} pass is already resolved`);
  if (kind !== nextKind) throw new BacklotRunError(runFile(runDir), "beats", `unit ${unitId} expected ${nextKind}, received ${kind}`);
  const nextUnit: UnitRunState = { ...unit, beats: [...unit.beats, { kind, worker, note, at: new Date().toISOString() }] };
  const units = [...station.units]; units[unitIndex] = nextUnit;
  const next = replaceStation(state, state.activeStationIndex, { ...station, units });
  writeState(runDir, next);
  return next;
}

export function recordGate(runDir: string, unitId: string, name: string, status: RunGateStatus, detail: string): BacklotRunState {
  const state = readRun(runDir);
  const station = currentStation(state);
  const unitIndex = station.units.findIndex((u) => u.id === unitId);
  const unit = station.units[unitIndex];
  if (!unit) throw new BacklotRunError(runFile(runDir), "unit", `unknown unit ${unitId}`);
  if (!unit.requiredGates.includes(name)) throw new BacklotRunError(runFile(runDir), "gates", `unit ${unitId} did not declare gate ${name}`);
  const nextUnit: UnitRunState = { ...unit, gates: { ...unit.gates, [name]: { status, detail } } };
  const units = [...station.units]; units[unitIndex] = nextUnit;
  const next = replaceStation(state, state.activeStationIndex, { ...station, units });
  writeState(runDir, next);
  return next;
}

export function lockStation(runDir: string, pipeline: PipelineSpec): BacklotRunState {
  const state = readRun(runDir);
  const station = currentStation(state);
  const spec = pipeline.stations[state.activeStationIndex];
  if (!spec || spec.slug !== station.slug) throw new BacklotRunError(runFile(runDir), "pipeline", `station ${station.slug} does not match pipeline`);
  if (station.units.length === 0) throw new BacklotRunError(runFile(runDir), "units", `station ${station.slug} has no units`);
  const artifact = path.join(runDir, spec.lockedArtifact);
  if (!fs.existsSync(artifact) || fs.statSync(artifact).size === 0) throw new BacklotRunError(artifact, "lockedArtifact", `missing or empty locked artifact for ${station.slug}`);
  for (const unit of station.units) {
    if (unit.beats.map((b) => b.kind).join(",") !== "make,challenge,resolve") throw new BacklotRunError(runFile(runDir), "beats", `unit ${unit.id} has not completed make, challenge, resolve`);
    for (const output of unit.outputs) {
      const file = path.join(runDir, output);
      if (!fs.existsSync(file) || fs.statSync(file).size === 0) throw new BacklotRunError(file, "outputs", `unit ${unit.id} output missing or empty`);
    }
    for (const gate of unit.requiredGates) {
      const result = unit.gates[gate];
      if (!result) throw new BacklotRunError(runFile(runDir), "gates", `unit ${unit.id} gate ${gate} never ran`);
      if (result.status !== "pass") throw new BacklotRunError(runFile(runDir), "gates", `unit ${unit.id} gate ${gate} is ${result.status}: ${result.detail}`);
    }
  }
  const now = new Date().toISOString();
  const stations = state.stations.map((s, i) => i === state.activeStationIndex ? { ...s, status: "locked" as const, lockedAt: now } : i === state.activeStationIndex + 1 ? { ...s, status: "active" as const } : s);
  const completed = state.activeStationIndex === pipeline.stations.length - 1;
  const next: BacklotRunState = { ...state, stations, status: completed ? "completed" : "active", activeStationIndex: completed ? state.activeStationIndex : state.activeStationIndex + 1, updatedAt: now };
  writeState(runDir, next);
  return next;
}

function replaceStation(state: BacklotRunState, index: number, station: StationRunState): BacklotRunState {
  const stations = [...state.stations]; stations[index] = station;
  return { ...state, stations, updatedAt: new Date().toISOString() };
}

function runFile(runDir: string): string { return path.join(runDir, "run.json"); }

function writeState(runDir: string, state: BacklotRunState): void {
  const file = runFile(runDir);
  const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp, file);
}
