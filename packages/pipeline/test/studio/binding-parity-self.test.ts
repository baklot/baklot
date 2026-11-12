import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { SHOT_CONTRACT_INHERITS, studioDigest } from "../../src/hosted/studio/contract.ts";
import { derivedShotContractInherits } from "./parity/oracle.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { FILM_GATES, ORACLE_GRAPH, runParity, type BindingFn, type DisagreementRow } from "./parity/harness.ts";
import { f1ParityFixture, planMutations } from "./parity/perturb.ts";

/**
 * Phase C1 slice S9: committed negative controls. Each wrapper breaks the engine in one named way, and the harness must
 * report exactly the rows that break produces. A harness that cannot fail would pass the wrappers too.
 */

const TIMEOUT_MS = 60_000;
const ORACLE_FILE = new URL("./parity/oracle.ts", import.meta.url);

/** Over-reach: the board gate also binds constraints:/timebase/envelope, so both envelope leaves move its input digest. */
export const overReachBoardEnvelope: BindingFn = (state, unit, gate) => {
  const result = studioGateBinding(state, unit, gate);
  if (gate !== "board" || !result.ok) return result;
  const timebase = (state.artifacts.get("constraints")?.content as { timebase?: { envelope?: unknown } } | null | undefined)?.timebase;
  const envelopeDigest = studioDigest(timebase?.envelope);
  return { ok: true, resolutions: result.resolutions, binding: { ...result.binding, inputDigest: studioDigest([result.binding.inputDigest, envelopeDigest]) } };
};

/** Under-reach: the animatic gate drops voice-direction from its input digest. */
export const underReachAnimaticVoiceDirection: BindingFn = (state, unit, gate) => {
  const result = studioGateBinding(state, unit, gate);
  if (gate !== "animatic" || !result.ok) return result;
  const resolutions = result.resolutions.filter((resolution) => resolution.selector !== "voice-direction");
  const inputDigest = studioDigest(
    resolutions.map((resolution) => ({ selector: resolution.selector, entries: resolution.entries.map((entry) => ({ id: entry.id, digest: entry.digest })) })),
  );
  return { ok: true, resolutions, binding: { ...result.binding, inputDigest } };
};

/** The non-human instruments a gate's evidence nodes name, read from the graph JSON: the test's own reading, not the engine's. */
function instrumentsOf(unitKind: string, gate: string): string[] {
  const names = ORACLE_GRAPH.evidence.filter((node) => node.unitKind === unitKind && node.gate === gate && node.authority !== "human").map((node) => node.instrument);
  return [...new Set(names)].sort();
}

/** The media a gate judges for one instrument, read from the graph JSON. */
function judgedMedia(unitKind: string, gate: string, instrument: string): Set<string> {
  const nodes = ORACLE_GRAPH.evidence.filter((node) => node.unitKind === unitKind && node.gate === gate && node.instrument === instrument && node.authority !== "human");
  return new Set(nodes.flatMap((node) => node.media));
}

/** Over-reach on controls: controlDigest covers every control medium of each gate's instruments, judged or not (C1 L4's shape). */
export const controlsOnEveryMedium: BindingFn = (state, unit, gate) => {
  const result = studioGateBinding(state, unit, gate);
  const release = state.release;
  if (!result.ok || release === null) return result;
  const controls = instrumentsOf(unit.kind, gate).map((instrument) => ({ instrument, controls: release.instruments[instrument]?.controls ?? {} }));
  return { ok: true, resolutions: result.resolutions, binding: { ...result.binding, controlDigest: studioDigest(controls) } };
};

/** Over-reach on implementations: implementationDigest covers the whole release, not only the gate's own instruments. */
export const implementationOnWholeRelease: BindingFn = (state, unit, gate) => {
  const result = studioGateBinding(state, unit, gate);
  const release = state.release;
  if (!result.ok || release === null) return result;
  const implementation = Object.keys(release.instruments)
    .sort()
    .map((instrument) => ({ instrument, implementationDigest: release.instruments[instrument]?.implementationDigest ?? null }));
  return { ok: true, resolutions: result.resolutions, binding: { ...result.binding, implementationDigest: studioDigest(implementation) } };
};

const keyed = (rows: readonly DisagreementRow[]): string[] => rows.map((row) => JSON.stringify(row)).sort();

describe("binding parity self-tests: the harness fails when the engine breaks", () => {
  test("over-reach: the board gate binds constraints:/timebase/envelope, and both envelope leaves are the rows", () => {
    const run = runParity(f1ParityFixture(), overReachBoardEnvelope);
    const expected: DisagreementRow[] = ["minFrames", "maxFrames"].map((leaf) => ({
      fixture: "F1",
      target: "intent/board",
      input: `constraints:/timebase/envelope/${leaf}`,
      declared: "no",
      moved: "yes",
      changed: "inputDigest",
    }));
    expect(keyed(run.rows)).toEqual(keyed(expected));
  }, TIMEOUT_MS);

  test("under-reach: the animatic gate drops voice-direction, and every voice-direction leaf is a row", () => {
    const fixture = f1ParityFixture();
    const run = runParity(fixture, underReachAnimaticVoiceDirection);
    const expected: DisagreementRow[] = planMutations(fixture, ["voice-direction"]).mutations.map((mutation) => ({
      fixture: "F1",
      target: "intent/animatic",
      input: `voice-direction:${mutation.pointer}`,
      declared: "yes",
      moved: "no",
      changed: "-",
    }));
    expect(expected.length).toBeGreaterThan(0);
    expect(keyed(run.rows)).toEqual(keyed(expected));
  }, TIMEOUT_MS);

  test("controlsOnEveryMedium: each non-judged control leaf of a gate's instruments is a row; judged leaves are not", () => {
    const fixture = f1ParityFixture();
    const run = runParity(fixture, controlsOnEveryMedium, undefined, { groups: ["release"] });
    const expected: DisagreementRow[] = [];
    for (const mutation of planMutations(fixture, ["release"]).mutations) {
      const leaf = /^\/instruments\/([^/]+)\/controls\/([^/]+)$/.exec(mutation.pointer);
      if (leaf === null) continue;
      const instrument = leaf[1] ?? "";
      const medium = leaf[2] ?? "";
      for (const gate of FILM_GATES) {
        if (!instrumentsOf("intent", gate).includes(instrument) || judgedMedia("intent", gate, instrument).has(medium)) continue;
        expected.push({ fixture: "F1", target: `intent/${gate}`, input: `release:${mutation.pointer}`, declared: "no", moved: "yes", changed: "controlDigest" });
      }
    }
    // The three non-judged media the dispatch names are among the rows.
    for (const [target, input] of [
      ["intent/plan", "release:/instruments/plan-preflight/controls/image"],
      ["intent/board", "release:/instruments/board-index/controls/cel_animation"],
      ["intent/animatic", "release:/instruments/narration-overlap/controls/document"],
    ]) {
      expect(expected.some((row) => row.target === target && row.input === input)).toBe(true);
    }
    expect(expected.length).toBeGreaterThan(0);
    expect(keyed(run.rows)).toEqual(keyed(expected));
  }, TIMEOUT_MS);

  test("implementationOnWholeRelease: each implementation leaf of an instrument a gate does not run is a row", () => {
    const fixture = f1ParityFixture();
    const run = runParity(fixture, implementationOnWholeRelease, undefined, { groups: ["release"] });
    const expected: DisagreementRow[] = [];
    for (const mutation of planMutations(fixture, ["release"]).mutations) {
      const leaf = /^\/instruments\/([^/]+)\/implementationDigest$/.exec(mutation.pointer);
      if (leaf === null) continue;
      const instrument = leaf[1] ?? "";
      for (const gate of FILM_GATES) {
        if (instrumentsOf("intent", gate).includes(instrument)) continue;
        expected.push({ fixture: "F1", target: `intent/${gate}`, input: `release:${mutation.pointer}`, declared: "no", moved: "yes", changed: "implementationDigest" });
      }
    }
    expect(expected.length).toBeGreaterThan(0);
    expect(keyed(run.rows)).toEqual(keyed(expected));
  }, TIMEOUT_MS);
});

describe("binding parity self-tests: the oracle's independence", () => {
  test("the oracle file imports nothing, so it cannot read graph.ts or any engine module", () => {
    const text = readFileSync(ORACLE_FILE, "utf8");
    expect(/^\s*import\b/m.test(text)).toBe(false);
    expect(/\bfrom\s+["']/.test(text)).toBe(false);
  });
});

describe("binding parity self-tests: the oracle's shot-contract inheritance (S9)", () => {
  test("the inheritance the oracle derives from the graph's shot-contract inputs equals the engine's SHOT_CONTRACT_INHERITS", () => {
    expect(derivedShotContractInherits(ORACLE_GRAPH)).toEqual(SHOT_CONTRACT_INHERITS);
  });
});
