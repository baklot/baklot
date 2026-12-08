import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { loadPipeline } from "../src/load.ts";
import { createSyntheticFactory } from "../../core/test/synthetic-factory.ts";
import { createRun, createUnit, currentStation, lockStation, readRun, recordBeat, recordGate } from "../src/run.ts";
import type { PipelineSpec } from "../src/schema.ts";

let dir: string;
let pipeline: PipelineSpec;
let cleanupFactory: () => void;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlot-run-test-"));
  const factory = createSyntheticFactory();
  cleanupFactory = factory.cleanup;
  const loaded = loadPipeline(factory.path);
  if (!loaded.ok) throw new Error(JSON.stringify(loaded.problems));
  pipeline = loaded.spec;
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); cleanupFactory(); });

function finishActiveStation(): void {
  const state = readRun(dir);
  const spec = pipeline.stations[state.activeStationIndex]!;
  fs.writeFileSync(path.join(dir, spec.lockedArtifact), JSON.stringify({ station: spec.slug }));
  createUnit(dir, `${spec.slug}-unit`, [spec.lockedArtifact], spec.gates);
  recordBeat(dir, `${spec.slug}-unit`, "make", spec.workers[0]!, "made against spec");
  recordBeat(dir, `${spec.slug}-unit`, "challenge", spec.workers[1]!, "challenged against criteria");
  recordBeat(dir, `${spec.slug}-unit`, "resolve", spec.workers[2]!, "resolved every finding");
  for (const gate of spec.gates) recordGate(dir, `${spec.slug}-unit`, gate, "pass", "observed pass");
  lockStation(dir, pipeline);
}

describe("three-station production traversal", () => {
  test("locks all three stations in order and completes the run", () => {
    createRun(dir, "commercial-01", pipeline);
    for (const expected of ["intent", "produce", "deliver"] as const) {
      expect(currentStation(readRun(dir)).slug).toBe(expected);
      finishActiveStation();
    }
    const final = readRun(dir);
    expect(final.status).toBe("completed");
    expect(final.stations.map((s) => s.status)).toEqual(["locked", "locked", "locked"]);
  });
});

describe("station guards", () => {
  test("challenge cannot precede make", () => {
    createRun(dir, "x", pipeline); createUnit(dir, "u", ["intent.json"]);
    expect(() => recordBeat(dir, "u", "challenge", "critic", "too early")).toThrow("expected make, received challenge");
  });

  test("missing locked artifact names the path and field", () => {
    createRun(dir, "x", pipeline); createUnit(dir, "u", ["intent.json"]);
    recordBeat(dir, "u", "make", "a", "m"); recordBeat(dir, "u", "challenge", "b", "c"); recordBeat(dir, "u", "resolve", "c", "r");
    expect(() => lockStation(dir, pipeline)).toThrow('field "lockedArtifact": missing or empty');
  });

  test("a declared gate that never ran blocks and names unit plus gate", () => {
    createRun(dir, "x", pipeline); const spec = pipeline.stations[0]!; fs.writeFileSync(path.join(dir, spec.lockedArtifact), "x");
    createUnit(dir, "u", [spec.lockedArtifact], ["review"]); recordBeat(dir, "u", "make", "a", "m"); recordBeat(dir, "u", "challenge", "b", "c"); recordBeat(dir, "u", "resolve", "c", "r");
    expect(() => lockStation(dir, pipeline)).toThrow("unit u gate review never ran");
  });

  for (const status of ["fail", "env_blocked"] as const) {
    test(`${status} gate blocks station close`, () => {
      createRun(dir, "x", pipeline); const spec = pipeline.stations[0]!; fs.writeFileSync(path.join(dir, spec.lockedArtifact), "x");
      createUnit(dir, "u", [spec.lockedArtifact], ["review"]); recordBeat(dir, "u", "make", "a", "m"); recordBeat(dir, "u", "challenge", "b", "c"); recordBeat(dir, "u", "resolve", "c", "r"); recordGate(dir, "u", "review", status, "no approval");
      expect(() => lockStation(dir, pipeline)).toThrow(`gate review is ${status}`);
    });
  }

  test("malformed state reports invalid JSON, not not-found", () => {
    fs.writeFileSync(path.join(dir, "run.json"), "{broken");
    expect(() => readRun(dir)).toThrow('field "json": invalid JSON');
  });
});
