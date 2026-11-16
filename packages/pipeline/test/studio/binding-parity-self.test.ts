import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { SHOT_CONTRACT_INHERITS, studioDigest, type StudioBindingState, type StudioQualifiedEntry, type StudioQualifier } from "../../src/hosted/studio/contract.ts";
import { studioCandidate } from "../../src/hosted/studio/evaluation.ts";
import { derivedShotContractInherits } from "./parity/oracle.ts";
import { buildStudioBindingState } from "../../src/hosted/studio/binding-state.ts";
import { studioArtifactInputDigest, studioGateBinding } from "../../src/hosted/studio/graph.ts";
import { FILM_GATES, ORACLE_GRAPH, runParity, type ArtifactFn, type BindingFn, type DisagreementRow, type ParityRun } from "./parity/harness.ts";
import { f1ParityFixture, planMutations } from "./parity/perturb.ts";
import { f3ProduceFixture, type ProduceFixture } from "./parity/produce-state.ts";
import { F3_SHOT_IDS } from "./fixtures/produce-production.ts";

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
const BASELINE_VOICE = f1ParityFixture().artifacts.find((artifact) => artifact.type === "voice-direction");

/** Under-reach: the animatic gate reads neither voice-direction nor its contribution through the production plan. */
export const underReachAnimaticVoiceDirection: BindingFn = (state, unit, gate) => {
  if (gate !== "animatic") return studioGateBinding(state, unit, gate);
  if (BASELINE_VOICE === undefined) throw new Error("the parity fixture has no voice direction");
  let input = state;
  if (state.artifacts.get(BASELINE_VOICE.artifactId)?.digest !== BASELINE_VOICE.digest) {
    const neutral = buildStudioBindingState({
      productionId: state.productionId,
      artifacts: [...state.artifacts.values()].map((artifact) => artifact.type === "voice-direction" ? BASELINE_VOICE : artifact),
      policy: state.policy,
      release: state.release,
    });
    input = neutral;
  }
  const result = studioGateBinding(input, unit, gate);
  if (!result.ok) return result;
  const resolutions = result.resolutions.filter((resolution) => resolution.selector !== "voice-direction");
  const inputDigest = studioDigest(
    resolutions.map((resolution) => ({ selector: resolution.selector, entries: resolution.entries.map((entry) => ({ id: entry.id, digest: entry.digest })) })),
  );
  return { ok: true, resolutions, binding: { ...result.binding, inputDigest } };
};

/** The non-human instruments a gate's evidence nodes name, read from the graph JSON: the test's own reading, not the engine's. */
function instrumentsOf(unitKind: string, gate: string): string[] {
  const names = ORACLE_GRAPH.evidence.filter((node) => (node.requiredForMedium === undefined || node.requiredForMedium.includes("picture")) && node.unitKind === unitKind && node.gate === gate && node.authority !== "human").map((node) => node.instrument);
  return [...new Set(names)].sort();
}

/** The media a gate judges for one instrument, read from the graph JSON. */
function judgedMedia(unitKind: string, gate: string, instrument: string): Set<string> {
  const nodes = ORACLE_GRAPH.evidence.filter((node) => (node.requiredForMedium === undefined || node.requiredForMedium.includes("picture")) && node.unitKind === unitKind && node.gate === gate && node.instrument === instrument && node.authority !== "human");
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

/**
 * The state with its `@approved` table replaced: each shot's candidate still, where `accept` says so, with no human
 * approval behind it. The rest of the qualified table is the evaluator's.
 */
function withApproved(state: StudioBindingState, accept: (candidate: { readonly current: boolean }) => boolean): StudioBindingState {
  const approved = new Map<string, StudioQualifiedEntry>();
  for (const shotId of F3_SHOT_IDS) {
    const candidate = studioCandidate(state, "shot-still", shotId);
    if (candidate.ok && accept(candidate)) approved.set(`shot/${shotId}`, { artifactId: candidate.artifactId, digest: candidate.digest });
  }
  const qualified = new Map<StudioQualifier, ReadonlyMap<string, StudioQualifiedEntry>>(state.qualified ?? []);
  qualified.set("approved", approved);
  return { ...state, qualified };
}

/** Under-reach: `@approved` resolves on the still's current candidate with no person's approval (instrument evidence alone). */
export const approvedOnInstrumentAlone: BindingFn = (state, unit, gate) => studioGateBinding(withApproved(state, (candidate) => candidate.current), unit, gate);

/** The artifact-side twin of approvedOnInstrumentAlone: the takes' input digests read the same table. */
export const approvedOnInstrumentAloneArtifact: ArtifactFn = (state, artifactId) => studioArtifactInputDigest(withApproved(state, (candidate) => candidate.current), artifactId);

/** Under-reach: `@approved` ignores candidate currency, so a stale still still resolves as approved. */
export const approvedIgnoringCurrency: BindingFn = (state, unit, gate) => studioGateBinding(withApproved(state, () => true), unit, gate);

/** Under-reach: the audio review gate binds nothing, so its input and artifact digests stay constant. */
export const audioReviewBoundToNothing: BindingFn = (state, unit, gate) => {
  const result = studioGateBinding(state, unit, gate);
  if (unit.kind !== "audio" || gate !== "review" || !result.ok) return result;
  const constant = studioDigest("bound to nothing");
  return { ok: true, resolutions: result.resolutions, binding: { ...result.binding, artifactDigest: constant, inputDigest: constant } };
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

  test("under-reach: the animatic gate drops voice-direction directly and through the plan", () => {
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

describe("binding parity self-tests: the produce layer (S9)", () => {
  let fixture: ProduceFixture | undefined;
  async function produce(): Promise<ProduceFixture> {
    fixture ??= await f3ProduceFixture();
    return fixture;
  }

  test("under-reach: @approved on instrument alone leaves the still record's authorities, minimumHumanApprovals and humanStage unread, on every target that reads @approved", async () => {
    const f3 = await produce();
    const stillIndex = f3.policy.gates.findIndex((record) => record.unitKind === "shot" && record.gate === "still");
    expect(stillIndex).toBeGreaterThanOrEqual(0);
    const run: ParityRun = runParity(f3, approvedOnInstrumentAlone, approvedOnInstrumentAloneArtifact, { groups: ["policy"] });
    const stillLeaf = new RegExp(`^/gates/${stillIndex}/(authorities|minimumHumanApprovals|humanStage)(/|$)`);
    const expected: DisagreementRow[] = [];
    for (const mutation of planMutations(f3, ["policy"]).mutations) {
      if (!stillLeaf.test(mutation.pointer)) continue;
      for (const shotId of F3_SHOT_IDS) {
        for (const target of [`shot/${shotId}/technical`, `shot/${shotId}/review`, `artifact take/${shotId}/1`]) {
          expected.push({ fixture: "F3", target, input: `policy:${mutation.pointer}`, declared: "yes", moved: "no", changed: "-" });
        }
      }
    }
    expect(expected.length).toBeGreaterThan(0);
    const actual = run.rows.filter((row) => stillLeaf.test(row.input.replace(/^policy:/, "")));
    expect(keyed(actual)).toEqual(keyed(expected));
  }, TIMEOUT_MS);

  test("under-reach: @approved ignoring candidate currency leaves the canon entries a shot's still reads unread, on that shot's review gate", async () => {
    const f3 = await produce();
    const run: ParityRun = runParity(f3, approvedIgnoringCurrency, undefined, { groups: ["constraints", "canon"] });
    const expected: DisagreementRow[] = [];
    const canon = f3.artifacts.find((artifact) => artifact.artifactId === "canon");
    const entries = (canon?.content as { entries?: { key: string }[] } | null | undefined)?.entries ?? [];
    for (const shotId of F3_SHOT_IDS) {
      const contract = f3.artifacts.find((artifact) => artifact.artifactId === `shot-contract/${shotId}`);
      const keys = ((contract?.content as { canonKeys?: string[] } | null | undefined)?.canonKeys ?? []) as string[];
      const target = `shot/${shotId}/review`;
      for (const mutation of planMutations(f3, ["constraints", "canon"]).mutations) {
        // The picture format reaches review through the compiled shot contract, which inherits constraints#picture, so only canon moves unread.
        const referenced = mutation.artifact === "canon" && keys.some((key) => mutation.pointer.startsWith(`/entries/${entries.findIndex((entry) => entry.key === key)}/`));
        if (referenced) expected.push({ fixture: "F3", target, input: `${mutation.artifact}:${mutation.pointer}`, declared: "yes", moved: "no", changed: "-" });
      }
    }
    expect(expected.length).toBeGreaterThan(0);
    const actual = run.rows.filter((row) => /^shot\/SH0\d\/review$/.test(row.target));
    expect(keyed(actual)).toEqual(keyed(expected));
  }, TIMEOUT_MS);

  test("under-reach: the audio review gate bound to nothing leaves the narration media digest unread", async () => {
    const f3 = await produce();
    const run: ParityRun = runParity(f3, audioReviewBoundToNothing, undefined, { groups: ["media"] });
    const media = new Set(["voice-take/l1/1"]);
    const expected: DisagreementRow[] = planMutations(f3, ["media"]).mutations
      .filter((mutation) => media.has(mutation.artifact))
      .map((mutation) => ({ fixture: "F3", target: "audio/review", input: `${mutation.artifact}:${mutation.pointer}`, declared: "yes", moved: "no", changed: "-" }));
    expect(expected.length).toBe(1);
    const actual = run.rows.filter((row) => row.target === "audio/review");
    expect(keyed(actual)).toEqual(keyed(expected));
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
    expect(derivedShotContractInherits(ORACLE_GRAPH)).toEqual(SHOT_CONTRACT_INHERITS as Record<string, string[]>);
  });
});

