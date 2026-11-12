import { describe, expect, test } from "bun:test";
import { compiledDocumentTypes } from "./parity/oracle.ts";
import { FILM_GATES, ORACLE_COMPILE_MAP, ORACLE_GRAPH, coverageGaps, expectNoDisagreements, mergeRuns, runParity, type ParityRun } from "./parity/harness.ts";
import { f1ParityFixture, f2Groups, f2ParityFixture, type Unperturbable } from "./parity/perturb.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";

/**
 * Phase C1 slice S9: the dependency graph is the engine's truth. Every test stays under 60 s, except the aggregate
 * F2 coverage test, which reads the cached group runs; run cold, it computes all nine groups.
 */

const TEST_TIMEOUT_MS = 60_000;
const AGGREGATE_TIMEOUT_MS = 300_000;

/**
 * Leaves that no single-leaf mutation changes, and that no donor (a sibling or same-path value) makes valid: a
 * discriminated union's kind, a cross-field join, uniqueness. Each entry is artifact:pointer with shot ids, transition
 * and passage ids and array indexes generalised. The audit is exact: every entry must occur in F1 or F2, and every
 * unperturbable leaf must match an entry. A changed schema changes this list, and the test says so.
 */
const COUPLED_PATTERNS: readonly string[] = [
  "beats:/beats/*/order",
  "cast:/members/*/role",
  "constraints:/timebase/kind",
  "deliverables:/outputs/film~1mix/kind",
  "deliverables:/outputs/film~1picture/kind",
  "deliverables:/outputs/master~116x9/kind",
  "direction-book:/cameraLanguage/*",
  "passage/*:/construction",
  "policy:/createdBy/kind",
  "policy:/memberships/*/grantedBy/kind",
  "policy:/memberships/*/principal/kind",
  "series-state:/episodeNumber",
  "series-state:/inheritance/kind",
  "series-state:/scope",
  "shot-contract/*:/narration/end",
  "shot-contract/*:/narration/start/anchor",
  "shot-contract/*:/performance/audio/mode",
  "shot-contract/*:/performance/characters/kind",
  "shot-contract/*:/performance/source/kind",
  "shot-contract/*:/requirements/startFrame",
  "transition/*:/from",
  "transition/*:/id",
  "transition/*:/method",
  "transition/*:/to",
];

const F2_GROUPS: readonly (readonly string[])[] = f2Groups(f2ParityFixture());

let f1Cache: ParityRun | undefined;
const f2Cache = new Map<number, ParityRun>();

/** F1 runs once; every test reads the same run. Exhaustive: every leaf of every document, the policy, the release and the media. */
function f1Run(): ParityRun {
  if (f1Cache === undefined) f1Cache = runParity(f1ParityFixture(), studioGateBinding);
  return f1Cache;
}

function f2Run(index: number): ParityRun {
  const cached = f2Cache.get(index);
  if (cached !== undefined) return cached;
  const run = runParity(f2ParityFixture(), studioGateBinding, undefined, { groups: F2_GROUPS[index] ?? [] });
  f2Cache.set(index, run);
  return run;
}

function f2Merged(): ParityRun {
  return mergeRuns(F2_GROUPS.map((_, index) => f2Run(index)));
}

/** The generalised form of an unperturbable leaf, as COUPLED_PATTERNS spells it. */
function patternOf(leaf: Unperturbable): string {
  const artifact = leaf.artifact.startsWith("shot-contract/")
    ? "shot-contract/*"
    : leaf.artifact.startsWith("transition/")
      ? "transition/*"
      : leaf.artifact.startsWith("passage/")
        ? "passage/*"
        : leaf.artifact;
  return `${artifact}:${leaf.pointer.replace(/\/\d+(?=\/|$)/g, "/*")}`;
}

/** Every unperturbable leaf is a constant (its only legal value is schemaVersion) or matches the audited coupled list. */
function unexpectedUnperturbable(leaves: readonly Unperturbable[]): string[] {
  return leaves
    .filter((leaf) => (leaf.reason === "constant" ? !leaf.pointer.endsWith("/schemaVersion") : !COUPLED_PATTERNS.includes(patternOf(leaf))))
    .map((leaf) => `${leaf.artifact}:${leaf.pointer} (${leaf.reason})`);
}

describe("binding parity: F1 (exhaustive)", () => {
  test("zero disagreements on every leaf of every document, the policy, the release and the media", () => {
    expectNoDisagreements(f1Run());
  }, TEST_TIMEOUT_MS);

  test("every declared selector with entries is moved by at least one perturbation; series: is not exercised", () => {
    expect(coverageGaps(f1Run())).toEqual([]);
  }, TEST_TIMEOUT_MS);

  test("every unperturbable F1 leaf is a constant or on the audited coupled list", () => {
    expect(unexpectedUnperturbable(f1Run().unperturbable)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  test("every intent gate with a non-human node has its release:* selectors moved; greenlight declares none", () => {
    const run = f1Run();
    for (const gate of FILM_GATES) {
      const release = run.coverage.filter((row) => row.target === `intent/${gate}` && row.selector.startsWith("release:"));
      const judges = ORACLE_GRAPH.evidence.some((node) => node.unitKind === "intent" && node.gate === gate && node.authority !== "human");
      if (!judges) {
        expect(release).toEqual([]);
        continue;
      }
      expect(release.map((row) => row.selector).sort()).toEqual(["release:controls", "release:implementation"]);
      for (const row of release) expect(row.movedBy).toBeGreaterThan(0);
    }
  }, TEST_TIMEOUT_MS);
});

describe("binding parity: F2 (sampled; shot contracts in chunks of nine)", () => {
  F2_GROUPS.forEach((group, index) => {
    const label = group.length > 3 ? `shots ${group[0]} to ${group[group.length - 1]}` : group.join(", ");
    test(`zero disagreements for ${label}`, () => {
      expectNoDisagreements(f2Run(index));
    }, TEST_TIMEOUT_MS);
  });

  test("every declared selector with entries is moved across the F2 groups; series: is not exercised", () => {
    expect(coverageGaps(f2Merged())).toEqual([]);
  }, AGGREGATE_TIMEOUT_MS);

  test("every unperturbable F2 leaf is a constant or on the audited coupled list, and every listed pattern occurs", () => {
    const merged = f2Merged();
    expect(unexpectedUnperturbable(merged.unperturbable)).toEqual([]);
    const observed = new Set([...f1Run().unperturbable, ...merged.unperturbable].filter((leaf) => leaf.reason === "coupled").map(patternOf));
    expect(COUPLED_PATTERNS.filter((pattern) => !observed.has(pattern))).toEqual([]);
  }, AGGREGATE_TIMEOUT_MS);
});

describe("oracle inputs", () => {
  test("the graph's production-plan inputs name the same documents as the compile map", () => {
    const fromGraph = (ORACLE_GRAPH.artifactTypes["production-plan"]?.inputs ?? [])
      .map((input) => input.selector)
      .filter((selector) => !selector.startsWith("series:"))
      .map((selector) => selector.split("/")[0] ?? selector)
      .sort();
    const fromMap = [...compiledDocumentTypes(ORACLE_COMPILE_MAP)].sort();
    expect(fromGraph).toEqual(fromMap);
  });
});
