import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { studioDigest } from "../../src/hosted/studio/contract.ts";
import { studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { FILM_GATES, runParity, type BindingFn, type DisagreementRow } from "./parity/harness.ts";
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

/** Over-reach on controls: controlDigest covers every gate's controls, not the gate's own. */
export const controlDigestOnEveryGate: BindingFn = (state, unit, gate) => {
  const result = studioGateBinding(state, unit, gate);
  if (!result.ok) return result;
  const controlDigest = studioDigest(state.policy.gates.map((record) => record.controls));
  return { ok: true, resolutions: result.resolutions, binding: { ...result.binding, controlDigest } };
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

  test("controlDigest keyed on every gate's controls: each other gate's control leaves are rows", () => {
    const fixture = f1ParityFixture();
    const run = runParity(fixture, controlDigestOnEveryGate, undefined, { groups: ["policy"] });
    const recordIndex = (gate: string): number => fixture.policy.gates.findIndex((record) => record.unitKind === "intent" && record.gate === gate);
    const expected: DisagreementRow[] = [];
    for (const mutation of planMutations(fixture, ["policy"]).mutations) {
      const owner = /^\/gates\/(\d+)\/controls\//.exec(mutation.pointer);
      if (owner === null) continue;
      for (const gate of FILM_GATES) {
        if (recordIndex(gate) === Number(owner[1])) continue;
        expected.push({
          fixture: "F1",
          target: `intent/${gate}`,
          input: `policy:${mutation.pointer}`,
          declared: "no",
          moved: "yes",
          changed: "controlDigest",
        });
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
